/**
 * Turn status (streaming.mode "progress"): one MAX message that core's
 * progress compositor keeps up to date while the agent works — status
 * headline, plan, approvals and, with streaming.progress.toolProgress, a
 * rolling tool log — and that is deleted once the final answer landed.
 *
 * Core owns what the status says (createChannelProgressDraftCompositor, the
 * channels.max.streaming.progress settings) and when the preview may go away
 * (createLivePreviewLifecycle: deleted after a delivered final, kept after
 * an error final or a failed delivery). This module is the MAX transport:
 * send once, then edit in place, at most one call per second
 * (createDraftStreamLoop) — half of MAX's two edits per second per chat.
 * It only reshapes tool rows (shapeMaxToolRow).
 */

import type { ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';
import {
  buildChannelProgressDraftLine,
  compactChannelProgressDraftLine,
  createChannelProgressDraftCompositor,
  createDraftStreamLoop,
  createLivePreviewLifecycle,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelStreamingPreviewCommandText,
} from 'openclaw/plugin-sdk/channel-outbound';

import type { ResolvedMaxAccount } from './accounts.js';
import { createMaxVerboseVisibility } from './sdk-compat.js';
import { deleteMaxMessage, editMaxMessage, resolveMaxSendFlags, sendMaxMessage } from './send.js';

/** One send or edit per second for the status message. */
export const MAX_PROGRESS_THROTTLE_MS = 1000;
/** MAX text limit; the compositor stays far below it (8 lines × 120 chars). */
const MAX_PROGRESS_MAX_CHARS = 4000;

type Compositor = ReturnType<typeof createChannelProgressDraftCompositor>;
type CompositorParams = Parameters<typeof createChannelProgressDraftCompositor>[0];
type ProgressEntry = CompositorParams['entry'];
type ProgressEventLineBuilder = NonNullable<CompositorParams['buildProgressEventLine']>;
type ProgressDraftLine = NonNullable<ReturnType<typeof buildChannelProgressDraftLine>>;
/**
 * `toolIcons` reached the SDK with OpenClaw 2026.10.5, where the tool glyph
 * became opt-in. The plugin still supports 2026.9.6, whose type does not know
 * the option and whose core adds the glyph on its own; the widened type keeps
 * the call valid there.
 */
type MaxCompositorParams = CompositorParams & { toolIcons?: boolean };

/** Progress callbacks of the reply dispatch (GetReplyOptions subset). */
export type MaxProgressReplyOptions = ReturnType<typeof createMaxVerboseVisibility>['callbacks'] & {
  suppressDefaultToolProgressMessages: true;
  preserveProgressCallbackStartOrder: true;
  onToolStart: (payload: Parameters<Compositor['pushToolEvent']>[0]) => Promise<boolean>;
  onItemEvent: (payload: Parameters<Compositor['pushItemEvent']>[0]) => Promise<boolean>;
  onPlanUpdate: (payload: {
    phase?: string;
    explanation?: string;
    explanationFormat?: 'plain';
    steps?: Parameters<Compositor['pushPlanProgress']>[0];
  }) => Promise<boolean>;
  onApprovalEvent: (payload: Parameters<Compositor['pushApprovalEvent']>[0]) => Promise<boolean>;
  onAssistantMessageStart: () => Promise<boolean>;
};

export interface MaxProgressDraft {
  readonly replyOptions: MaxProgressReplyOptions;
  /** Mid of the status message while it is shown. */
  readonly messageId: string | undefined;
  /**
   * Deliver a final answer: status updates stop, `send` delivers it, and the
   * status message is deleted once a non-error final landed. Errors of `send`
   * propagate (the status then stays as the record of the failed turn).
   */
  deliverFinal(params: { isError: boolean; send: () => Promise<void> }): Promise<void>;
  /**
   * End of the turn: stop timers and updates; an unused status message (no
   * final, e.g. NO_REPLY or an answer sent by the message tool) is deleted
   * unless the turn failed.
   */
  close(params?: { failed?: boolean }): Promise<void>;
}

/**
 * A tool row close to the one Telegram shows: "<icon> <label> · <detail>",
 * with the status after a colon where core puts it ("<icon> <label>:
 * <status>"). Core's own line drops the label of a shell tool (the detail
 * takes its place) and puts a failed status in front of the detail ("failed;
 * show routes"). `status` stays on the row, so core goes on treating a
 * failed, errored or blocked tool row as it does now. Exported for tests.
 */
export function shapeMaxToolRow(
  line: ProgressDraftLine,
  maxLineChars = resolveChannelProgressDraftMaxLineChars(undefined),
): ProgressDraftLine {
  const parts = [line.icon, line.label].filter(Boolean);
  // A detail that repeats the label or already is the status adds nothing.
  if (line.detail && line.detail !== line.label && line.detail !== line.status) {
    parts.push(`· ${line.detail}`);
  }
  // Core appends the status after the label. Reserve its space before a
  // long detail can push it past the end of the compact row.
  const label = parts.join(' ');
  const text =
    line.status && line.status !== 'completed'
      ? compactChannelProgressDraftLine(label, maxLineChars - Array.from(line.status).length - 2)
      : label;
  // toolName stays, so core still treats the row as a command row when it
  // compacts a long line. No bullet: the glyph leads the row.
  return {
    id: line.id,
    kind: line.kind,
    label: text,
    text,
    ...(line.status === undefined ? {} : { status: line.status }),
    toolName: line.toolName,
    prefix: false,
  };
}

/** Tool rows of the turn status, shaped close to the rows of Telegram. */
function createMaxProgressEventLine(entry: ProgressEntry): ProgressEventLineBuilder {
  const maxLineChars = resolveChannelProgressDraftMaxLineChars(entry);
  const commandText = resolveChannelStreamingPreviewCommandText(entry);
  return (input, options) => {
    // The entry builder can shorten the tool title to “…” before MAX has
    // shaped the detail. Let core filter commands, then compact the MAX row.
    const line = buildChannelProgressDraftLine(input, {
      ...options,
      commandText: options?.commandText ?? commandText,
    });
    if (input.event !== 'item' || !line || !line.toolName) return line;
    return shapeMaxToolRow(line, maxLineChars);
  };
}

export function createMaxProgressDraft(params: {
  account: ResolvedMaxAccount;
  chatId: string;
  replyToId?: string;
  log?: ChannelLogSink;
  statusSink?: (patch: { lastOutboundAt?: number }) => void;
}): MaxProgressDraft {
  const { account, chatId, log, statusSink } = params;
  let messageId: string | undefined;
  let stopped = false;
  const verbose = createMaxVerboseVisibility();

  const sendOrEdit = async (text: string): Promise<boolean> => {
    const body =
      text.length > MAX_PROGRESS_MAX_CHARS ? text.slice(0, MAX_PROGRESS_MAX_CHARS) : text;
    if (!messageId) {
      // No status appears once the final answer is on its way.
      if (lifecycle.finalStarted) return false;
      // Plain text (tool names and paths carry markdown characters); no push
      // notification for a temporary message — the final answer notifies.
      const res = await sendMaxMessage(chatId, body, {
        token: account.token,
        replyToMessageId: params.replyToId,
        ...resolveMaxSendFlags(account.config, { silent: true }),
      });
      messageId = res.messageId || undefined;
      statusSink?.({ lastOutboundAt: Date.now() });
      return Boolean(messageId);
    }
    await editMaxMessage(messageId, body, { token: account.token });
    return true;
  };

  const stopOnError = (err: unknown) => {
    // A failed status never fails the turn: stop updating and keep going.
    stopped = true;
    log?.debug?.(`[${account.accountId}] MAX progress status failed: ${String(err)}`);
  };

  const loop = createDraftStreamLoop<string>({
    throttleMs: MAX_PROGRESS_THROTTLE_MS,
    coalesceInFlight: true,
    isStopped: () => stopped,
    sendOrEditStreamMessage: sendOrEdit,
    onBackgroundFlushError: stopOnError,
  });

  const stopUpdates = async () => {
    stopped = true;
    loop.stop();
    await loop.waitForInFlight().catch(() => undefined);
  };

  const lifecycle = createLivePreviewLifecycle<void, string>({
    draft: {
      flush: () => loop.flush().catch(stopOnError),
      id: () => messageId,
      discardPending: stopUpdates,
      clear: async () => {
        if (!messageId) return true;
        await deleteMaxMessage(messageId, { token: account.token });
        messageId = undefined;
        return true;
      },
    },
    // Like Discord: an error final keeps the status as the record of the turn.
    retainOnError: true,
    cleanupUndelivered: true,
    onFinalStarted: () => {
      compositor.markFinalReplyStarted();
      loop.resetPending();
    },
    onFinalDelivered: () => compositor.markFinalReplyDelivered(),
    onCleanupFailure: (err) => {
      log?.warn(`[${account.accountId}] MAX progress status delete failed: ${String(err)}`);
    },
  });

  const compositorParams: MaxCompositorParams = {
    preparedItems: true,
    entry: account.config as ProgressEntry,
    mode: 'progress',
    active: true,
    seed: `${account.accountId}:${chatId}`,
    // The glyph of each tool. Core added it unconditionally until 2026.10.4
    // and, from 2026.10.5, only to channels that ask for it.
    toolIcons: true,
    buildProgressEventLine: createMaxProgressEventLine(account.config as ProgressEntry),
    update: async (text, options) => {
      if (stopped) return false;
      loop.update(text);
      if (options.flush) await loop.flush().catch(stopOnError);
      return !stopped;
    },
    // Every line was retracted: remove the message; new progress sends a new one.
    deleteCurrent: async () => {
      loop.resetPending();
      await loop.waitForInFlight().catch(() => undefined);
      const current = messageId;
      if (!current) return;
      messageId = undefined;
      await deleteMaxMessage(current, { token: account.token }).catch((err: unknown) => {
        log?.warn(`[${account.accountId}] MAX progress status delete failed: ${String(err)}`);
      });
    },
  };
  const compositor = createChannelProgressDraftCompositor(compositorParams);

  // Core preserves callback *start* order, not the order of awaited visibility
  // reads. Keep compositor mutations in source order and let finals bypass
  // slow reads. A pending read must not restart progress after final or close.
  const ended = () => stopped || lifecycle.finalStarted;
  let pending = Promise.resolve(false);
  const enqueue = (event: () => boolean | Promise<boolean>): Promise<boolean> => {
    if (ended()) return Promise.resolve(false);
    pending = pending.then(async () => {
      if (ended()) return false;
      try {
        return await event();
      } catch (err) {
        stopOnError(err);
        return false;
      }
    });
    return pending;
  };
  const push = (event: () => Promise<boolean>) =>
    enqueue(async () => {
      if ((await verbose.isActive()) || ended()) return false;
      return event();
    });

  return {
    get messageId() {
      return messageId;
    },
    replyOptions: {
      suppressDefaultToolProgressMessages: true,
      preserveProgressCallbackStartOrder: true,
      ...verbose.callbacks,
      onToolStart: (payload) => push(() => compositor.pushToolEvent(payload)),
      onItemEvent: (payload) => push(() => compositor.pushItemEvent(payload)),
      onPlanUpdate: (payload) =>
        payload.phase === 'update'
          ? push(() =>
              compositor.pushPlanProgress(payload.steps, {
                explanation: payload.explanation,
                explanationFormat: payload.explanationFormat,
              }),
            )
          : Promise.resolve(false),
      onApprovalEvent: (payload) => push(() => compositor.pushApprovalEvent(payload)),
      onAssistantMessageStart: () =>
        enqueue(() => {
          compositor.beginAssistantMessage();
          return false;
        }),
    },
    deliverFinal: async ({ isError, send }) => {
      await lifecycle.deliver({
        kind: 'final',
        payload: undefined,
        isError,
        deliverNormally: async () => {
          await send();
          return { visibleReplySent: true };
        },
      });
    },
    close: async (options) => {
      stopped = true;
      compositor.cancel();
      await lifecycle.cleanup({ failed: options?.failed === true });
      await stopUpdates();
    },
  };
}
