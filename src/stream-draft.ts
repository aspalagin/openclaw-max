/**
 * Edit streaming (streamMode "partial"): the first partial reply is sent as a
 * message, later partials edit it (throttled), and the final answer replaces
 * the draft together with its inline keyboard. The draft holds one MAX
 * message: a longer final answer is split by the reply delivery, which puts
 * the first chunk into the draft and sends the rest as new messages.
 */

import type { ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';

import type { ResolvedMaxAccount } from './accounts.js';
import { isMaxDeliveryRefusal, toMaxDeliveryError } from './delivery-outcome.js';
import { resolveMaxTableMode, toMaxMarkdown } from './format.js';
import {
  deleteMaxMessage,
  editMaxMessage,
  type MaxSendButton,
  resolveMaxSendFlags,
  sendMaxMessage,
} from './send.js';

const DRAFT_THROTTLE_MS = 1200;
const DRAFT_MAX_CHARS = 4000;
const DRAFT_MIN_CHARS = 30; // Don't send until we have enough text

export interface MaxDraftStream {
  /** Mid of the draft message once the first partial was sent. */
  readonly messageId: string | null;
  /** The draft carries a final text (finalize succeeded). */
  readonly finalized: boolean;
  /** Show a partial reply (throttled; stops on errors or past 4000 chars). */
  update(text: string): Promise<void>;
  /**
   * Replace the draft with the final text (at most one MAX message); buttons
   * go onto the same edit. Resolves false when MAX refused the edit.
   */
  finalize(text: string, buttons: MaxSendButton[][] | undefined): Promise<boolean>;
  /**
   * Delete the draft and stop streaming (its final edit was refused, or the
   * reply went as voice only); resolves false when that fails too.
   */
  discard(): Promise<boolean>;
  /** Cancel a pending update and stop streaming. */
  clear(): Promise<void>;
  /**
   * The final answer is coming: stop streaming and wait for a send or edit in
   * flight, so `messageId` is settled (a draft still being sent is not left
   * behind as a second message).
   */
  settle(): Promise<void>;
}

/** Draft stream for edit-streaming (like Telegram's partial reply approach). */
export function createMaxDraftStream(params: {
  account: ResolvedMaxAccount;
  chatId: string;
  replyToId?: string;
  log?: ChannelLogSink;
  statusSink?: (patch: { lastOutboundAt?: number }) => void;
}): MaxDraftStream {
  const { account, chatId, log, statusSink } = params;
  let draftMid: string | null = null;
  let draftLastText = '';
  let draftLastEditAt = 0;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let draftStopped = false;
  let draftFinalized = false;
  let uncertainWrite: { error: unknown } | undefined;
  // Sends and edits run one at a time: a deferred update or the final never
  // races the first send (which would leave a second, orphaned draft).
  let inflight: Promise<void> = Promise.resolve();

  const stop = async (): Promise<void> => {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    draftStopped = true;
    await inflight;
  };

  const draftUpdate = async (text: string) => {
    if (draftStopped || !text) return;
    // Formatted like the final answer (deliver.ts), so the final edit compares
    // and replaces like with like.
    const trimmed = toMaxMarkdown(text, {
      tableMode: resolveMaxTableMode(account.config),
    }).trimEnd();
    if (!trimmed || trimmed === draftLastText) return;
    if (trimmed.length > DRAFT_MAX_CHARS) {
      draftStopped = true;
      return;
    }
    if (!draftMid && trimmed.length < DRAFT_MIN_CHARS) return; // wait for more text

    // Clear pending timer
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }

    const now = Date.now();
    const elapsed = now - draftLastEditAt;
    if (elapsed < DRAFT_THROTTLE_MS) {
      // Schedule a deferred update
      draftTimer = setTimeout(() => {
        draftUpdate(text);
      }, DRAFT_THROTTLE_MS - elapsed);
      return;
    }

    draftLastEditAt = now;

    const run = inflight.then(async () => {
      // Stopped meanwhile (the final answer took over).
      if (draftStopped) return;
      try {
        if (!draftMid) {
          // First chunk — send new message
          // The draft is the message the user is notified about: account defaults apply.
          const res = await sendMaxMessage(chatId, trimmed, {
            token: account.token,
            replyToMessageId: params.replyToId,
            format: 'markdown',
            ...resolveMaxSendFlags(account.config),
          });
          draftMid = res.messageId;
          statusSink?.({ lastOutboundAt: Date.now() });
        } else {
          // Edit existing message
          await editMaxMessage(draftMid, trimmed, {
            token: account.token,
            format: 'markdown',
          });
        }
        draftLastText = trimmed;
      } catch (err) {
        // A missing receipt is not a reason to create a second message when
        // the final arrives. A known mid can still be edited in place.
        if (!draftMid && !isMaxDeliveryRefusal(err)) uncertainWrite = { error: err };
        draftStopped = true;
        log?.debug?.(`[${account.accountId}] MAX draft stream failed: ${String(err)}`);
      }
    });
    inflight = run;
    await run;
  };

  return {
    get messageId() {
      return draftMid;
    },
    get finalized() {
      return draftFinalized;
    },
    update: draftUpdate,
    finalize: async (finalText, buttons) => {
      // Final delivery replaces the draft message with final text. The
      // keyboard (presentation buttons) goes onto the same edit, otherwise
      // the final answer would lose its buttons.
      await stop();
      if (!draftMid) return false;
      if (finalText === draftLastText && !buttons?.length) {
        draftFinalized = true;
        return true;
      }
      try {
        await editMaxMessage(draftMid, finalText, {
          token: account.token,
          format: 'markdown',
          buttons,
        });
        draftLastText = finalText;
        draftFinalized = true;
        return true;
      } catch (err) {
        log?.warn(`[${account.accountId}] MAX draft final edit failed: ${String(err)}`);
        if (isMaxDeliveryRefusal(err)) return false;
        // The edit may already contain the final. Do not delete it or POST
        // another copy, even if the SDK subsequently runs draft cleanup.
        uncertainWrite = { error: toMaxDeliveryError(err, { messageIds: [draftMid], texts: [] }) };
        throw uncertainWrite.error;
      }
    },
    discard: async () => {
      await stop();
      if (uncertainWrite) return false;
      if (!draftMid) return true;
      try {
        await deleteMaxMessage(draftMid, { token: account.token });
        draftMid = null;
        return true;
      } catch (err) {
        log?.warn(`[${account.accountId}] MAX draft delete failed: ${String(err)}`);
        return false;
      }
    },
    clear: stop,
    settle: async () => {
      await stop();
      if (uncertainWrite) throw uncertainWrite.error;
    },
  };
}
