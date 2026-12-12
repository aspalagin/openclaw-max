import {
  createReplyPrefixOptions,
  resolveChannelPreviewStreamMode,
} from 'openclaw/plugin-sdk/channel-outbound';
import type { PluginRuntime, ReplyPayload } from 'openclaw/plugin-sdk/core';
import { getAgentScopedMediaLocalRoots } from 'openclaw/plugin-sdk/media-local-roots';

import { deliverMaxCommentReply, deliverMaxReply } from '../deliver.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import { materializeMaxPresentation } from '../presentation.js';
import { createMaxProgressDraft } from '../progress-draft.js';
import { createMaxDraftStream } from '../stream-draft.js';
import { maxTurnAdoptionReplyOptions } from '../turn-adoption.js';
import { createMaxTypingCallbacks } from '../typing.js';
import type { MaxInboundTurn } from './context.js';
import type { MaxReplyTarget } from './routing.js';

type ReplyInfo = { kind: 'tool' | 'block' | 'final' };

/** A draft belongs to one chat turn. Cleanup depends on dispatch success, not on text length. */
function createChatPreview(
  { chatId, replyToId }: Extract<MaxReplyTarget, { kind: 'chat' }>,
  { account, log, statusSink }: MaxMonitorOptions,
) {
  // Streaming modes: "partial" = edit single message, "block" = each block as
  // separate message, "progress" = one turn-status message (progress-draft.ts).
  // Core's streaming.mode wins over the older streamMode; default off.
  const streamMode = resolveChannelPreviewStreamMode(
    account.config as Parameters<typeof resolveChannelPreviewStreamMode>[0],
    account.config.streamMode ?? 'off',
  );
  const draftOptions = { account, chatId, replyToId, log, statusSink };
  const draft = streamMode === 'partial' ? createMaxDraftStream(draftOptions) : undefined;
  const progress = streamMode === 'progress' ? createMaxProgressDraft(draftOptions) : undefined;
  return {
    draft,
    progress,
    replyOptions: {
      ...(draft
        ? {
            onPartialReply: (payload: { text?: string }) => {
              if (payload.text) draft.update(payload.text);
            },
          }
        : {}),
      ...(streamMode === 'block' ? { disableBlockStreaming: false } : {}),
      ...(progress ? progress.replyOptions : {}),
    },
    close: async (dispatchFailed: boolean) => {
      await progress?.close({ failed: dispatchFailed });
      // A partial draft no final answer replaced (NO_REPLY, an aborted turn, an
      // answer sent by the message tool) is not the answer: remove it. After a
      // failed dispatch it stays as the record of the turn.
      if (!dispatchFailed && draft?.messageId && !draft.finalized) await draft.discard();
      else await draft?.clear();
    },
  };
}

/** Comments must never fall back to a chat send, even on a failed delivery.
 * Do not enable chat typing, drafts or adoption (a resumed turn loses this deliverer). */
function createTurnDelivery(target: MaxReplyTarget, agentId: string, opts: MaxMonitorOptions) {
  const { config, account, log, statusSink } = opts;
  if (target.kind === 'comment') {
    return {
      typingCallbacks: undefined,
      deliver: (payload: ReplyPayload, { kind }: ReplyInfo) =>
        deliverMaxCommentReply({
          api: opts.api,
          postId: target.postId,
          replyToId: target.replyToId,
          payload,
          kind,
          account,
          config,
          statusSink,
        }),
      replyOptions: { disableBlockStreaming: true, suppressToolProgressMessages: true },
      close: undefined,
    };
  }
  const { chatId, typingChatId, replyToId, callbackId } = target;
  // Typing indicator for the whole turn: core starts it per typingMode and
  // stops the keepalive when the run completes, fails or is aborted.
  const typingCallbacks =
    typingChatId != null
      ? createMaxTypingCallbacks({
          api: opts.api,
          chatId: typingChatId,
          onError: (err) => {
            log?.debug?.(`[${account.accountId}] typing_on failed: ${String(err)}`);
          },
        })
      : undefined;

  // Local reply media is read only under the agent's scoped media roots: core
  // persists reply files into its media store, and the agent's own workspace
  // is covered too.
  const replyLocalMedia = {
    mediaLocalRoots: getAgentScopedMediaLocalRoots(config, agentId),
  };
  const { draft, progress, replyOptions, close } = createChatPreview(target, opts);
  // One press, one answer: later payloads of the turn go to the chat.
  const callbackState = { answered: false };
  return {
    typingCallbacks,
    deliver: async (rawPayload: ReplyPayload, info: ReplyInfo) => {
      // This funnel consumes ReplyPayload directly, so it must apply the same
      // presentation fallback/render policy as core's outbound path.
      const payload = await materializeMaxPresentation(rawPayload);
      // With a live stream draft the first text chunk replaces it; longer
      // answers continue as new messages, the keyboard on the last chunk.
      const send = () =>
        deliverMaxReply({
          payload,
          account,
          chatId,
          replyToId,
          callbackId,
          callbackState,
          config,
          log,
          statusSink,
          // Tool/block payloads mid-turn go as their own messages; the
          // draft keeps streaming until the final answer replaces it.
          draft: info.kind === 'final' ? draft : undefined,
          localMedia: replyLocalMedia,
          kind: info.kind,
        });
      if (progress && info.kind === 'final') {
        let receipt: Awaited<ReturnType<typeof send>> | undefined;
        await progress.deliverFinal({
          isError: payload.isError === true,
          send: async () => {
            receipt = await send();
          },
        });
        return receipt;
      }
      return send();
    },
    replyOptions: { ...replyOptions, ...maxTurnAdoptionReplyOptions() },
    close,
  };
}

/** Only a real agent turn updates the session and starts the SDK reply lifecycle. */
export async function dispatchMaxInboundTurn(
  turn: MaxInboundTurn,
  opts: MaxMonitorOptions,
  core: PluginRuntime,
): Promise<void> {
  const { config, account, log } = opts;
  const { ctx, sessionKey, storePath, agentId, accountId, skills, target } = turn;
  void core.channel.session
    .recordSessionMetaFromInbound({ storePath, sessionKey, ctx })
    .catch((err) => {
      log?.error(`[${account.accountId}] Failed updating session meta: ${String(err)}`);
    });

  const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
    cfg: config,
    agentId,
    channel: 'max',
    accountId,
  });
  const delivery = createTurnDelivery(target, agentId, opts);
  let dispatchFailed = false;
  try {
    await core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx,
      cfg: config,
      dispatcherOptions: {
        ...prefixOptions,
        typingCallbacks: delivery.typingCallbacks,
        deliver: delivery.deliver,
        onError: (err, info) => {
          log?.error(`[${account.accountId}] MAX ${info.kind} reply failed: ${String(err)}`);
        },
      },
      replyOptions: {
        onModelSelected,
        ...(skills ? { skillFilter: skills } : {}),
        ...delivery.replyOptions,
      },
    });
  } catch (err) {
    dispatchFailed = true;
    throw err;
  } finally {
    await delivery.close?.(dispatchFailed);
  }
}
