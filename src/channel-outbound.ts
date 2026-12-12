/**
 * Outbound adapter of the MAX channel: sendText / sendPayload / sendMedia,
 * presentation rendering and delivery pins for core's outbound path.
 */

import type { ChannelPlugin } from 'openclaw/plugin-sdk/channel-core';

import { type ResolvedMaxAccount, resolveMaxAccount } from './accounts.js';
import { MaxApi } from './api.js';
import { assertCommentFields, assertCommentPost, commentMid, sendTextComment } from './comments.js';
import { toMaxDeliveryError } from './delivery-outcome.js';
import { assertMaxActionEnabled } from './outbound/action-policy.js';
import {
  formatMaxText,
  prepareMaxContent,
  prepareMaxPayload,
  sendMaxTextParts,
} from './outbound/content.js';
import { maxMediaBytes, maxMediaUrls, resolveMaxLocalMedia } from './outbound/media-policy.js';
import {
  isMaxPinEnabled,
  MAX_PIN_DISABLED,
  MAX_PRESENTATION_CAPABILITIES,
  MAX_TEXT_LIMIT,
  renderMaxPresentation,
} from './presentation.js';
import { getMaxRuntime, loadMaxConfig } from './runtime.js';
import { pinMaxMessage, sendMaxMediaGroup, sendMaxMediaMessage } from './send.js';

type MaxChannelPlugin = ChannelPlugin<ResolvedMaxAccount>;

type Outbound = NonNullable<MaxChannelPlugin['outbound']>;
type TextContext = Parameters<NonNullable<Outbound['sendText']>>[0];

/** A direct send can span multiple platform messages. Tell the host about
 * each receipt before any later I/O (including the next custody check).
 * Keep the first mid as the primary result for delivery.pin. */
async function withReceipts(
  ctx: TextContext,
  send: (confirmed: (messageId: string) => Promise<void>) => Promise<void>,
) {
  const messageIds: string[] = [];
  try {
    ctx.signal?.throwIfAborted();
    await send(async (messageId) => {
      messageIds.push(messageId);
      await ctx.onDeliveryResult?.({ channel: 'max', messageId });
    });
  } catch (err) {
    throw toMaxDeliveryError(err, { messageIds, texts: [] });
  }
  if (!messageIds.length) throw new Error('MAX send produced no receipt');
  return {
    channel: 'max' as const,
    messageId: messageIds[0],
    ...(messageIds.length > 1 ? { meta: { messageIds } } : {}),
  };
}

async function deliverComment(ctx: TextContext, payload?: Record<string, unknown>) {
  const postId = commentMid(ctx.threadId);
  if (ctx.silent || ctx.mediaUrl || ctx.audioAsVoice || ctx.forceDocument || ctx.gifPlayback) {
    throw new Error('MAX comments support text only, without silent delivery');
  }
  if (payload) assertCommentFields(payload, ['text', 'replyToId']);
  const account = resolveMaxAccount({ cfg: ctx.cfg, accountId: ctx.accountId });
  if (!account.token) throw new Error('MAX bot token not configured');
  assertMaxActionEnabled(account, 'send');
  const api = new MaxApi({ token: account.token, dispatch: ctx });
  await assertCommentPost(api, ctx.to, postId);
  const replyTo =
    ctx.replyToId ?? (payload?.replyToId == null ? undefined : commentMid(payload.replyToId));
  return withReceipts(ctx, async (confirmed) => {
    await confirmed(await sendTextComment(api, account, postId, ctx.text, replyTo));
  });
}

/** Direct delivery with markdown chunks of at most 4000 characters. */
export const maxOutboundAdapter: NonNullable<MaxChannelPlugin['outbound']> = {
  deliveryMode: 'direct',
  // Core passes channels.max.textChunkLimit here; MAX rejects anything longer than 4000.
  chunker: (text, limit) =>
    getMaxRuntime().channel.text.chunkMarkdownText(text, Math.min(limit, MAX_TEXT_LIMIT)),
  chunkerMode: 'markdown',
  textChunkLimit: 4000,
  // Before core chunks the text: tables become bullets or one code block, so
  // the chunker measures the text as sent and never splits a raw table.
  normalizePayload: ({ payload, cfg, accountId }) =>
    payload.text
      ? { ...payload, text: formatMaxText(payload.text, resolveMaxAccount({ cfg, accountId })) }
      : payload,

  // Presentation (docs/plugins/message-presentation.md): core adapts to these
  // capabilities, renders through renderPresentation and pins through
  // pinDeliveredMessage after the first delivered message.
  presentationCapabilities: MAX_PRESENTATION_CAPABILITIES,
  deliveryCapabilities: { pin: true },
  renderPresentation: ({ payload, presentation, ctx }) => {
    if (ctx?.threadId != null) throw new Error('MAX comments do not support presentation');
    return renderMaxPresentation(payload, presentation);
  },
  pinDeliveredMessage: async ({ cfg, target, messageId, pin, assertDirectAdapterHandoff }) => {
    if (target.threadId != null) throw new Error('MAX comments do not support pin');
    const account = resolveMaxAccount({ cfg, accountId: target.accountId });
    if (!account.token) throw new Error('MAX bot token not configured');
    // channels.max.actions.pin gates this pin too: core keeps the delivered
    // message and logs the refusal (a required pin fails the delivery).
    if (!isMaxPinEnabled(account.config.actions)) throw new Error(MAX_PIN_DISABLED);
    assertDirectAdapterHandoff?.();
    // Dialogs cannot pin: pinMaxMessage resolves { pinned: false } without an
    // API call or error, so core logs no failed pin for a DM delivery.
    await pinMaxMessage(target.to, messageId, {
      token: account.token,
      pinNotify: pin.notify === true,
      dispatch: { assertDirectAdapterHandoff },
    });
  },

  sendPayload: async (ctx) => {
    if (ctx.threadId != null) return deliverComment(ctx, ctx.payload);
    const { to, text, payload: rawPayload, mediaUrl, accountId, replyToId } = ctx;
    const cfg = await loadMaxConfig();
    const account = resolveMaxAccount({ cfg, accountId });
    if (!account.token) throw new Error('MAX bot token not configured');

    const {
      payload,
      text: effectiveText,
      buttons,
      flags: sendFlags,
    } = await prepareMaxPayload(account, rawPayload, text, ctx.silent);
    const mediaUrls = maxMediaUrls(payload, mediaUrl);

    if (mediaUrls.length) {
      // Albums: up to 12 images/videos per message, caption on the first,
      // buttons on the last; report the first message (delivery.pin).
      return withReceipts(ctx, async (confirmed) => {
        await sendMaxMediaGroup(to, effectiveText, mediaUrls, {
          dispatch: ctx,
          onConfirmed: confirmed,
          token: account.token,
          replyToMessageId: replyToId ?? undefined,
          format: 'markdown',
          buttons,
          ...sendFlags,
          mediaMaxBytes: maxMediaBytes(account),
          localMedia: resolveMaxLocalMedia(cfg, ctx),
          asVoice: ctx.audioAsVoice === true || payload.audioAsVoice === true,
        });
      });
    }

    return withReceipts(ctx, (confirmed) =>
      sendMaxTextParts(
        cfg,
        account,
        to,
        effectiveText,
        {
          dispatch: ctx,
          replyToMessageId: replyToId ?? undefined,
          buttons,
          ...sendFlags,
        },
        (sent) => confirmed(sent.messageId),
      ),
    );
  },

  sendText: (ctx) => deliverSingle(ctx),
  sendMedia: (ctx) => deliverSingle(ctx, ctx.mediaUrl),
};

async function deliverSingle(ctx: TextContext, mediaUrl?: string) {
  if (ctx.threadId != null) return deliverComment(ctx);
  const { to, accountId, replyToId } = ctx;
  const cfg = await loadMaxConfig();
  const account = resolveMaxAccount({ cfg, accountId });
  if (!account.token) throw new Error('MAX bot token not configured');
  const { text, flags } = prepareMaxContent(account, { text: ctx.text }, ctx.silent);
  const opts = {
    dispatch: ctx,
    token: account.token,
    replyToMessageId: replyToId ?? undefined,
    format: 'markdown' as const,
    ...flags,
  };
  return withReceipts(ctx, async (confirmed) => {
    if (!mediaUrl) {
      await sendMaxTextParts(cfg, account, to, text, opts, (sent) => confirmed(sent.messageId));
      return;
    }
    const result = await sendMaxMediaMessage(to, text, mediaUrl, {
      ...opts,
      mediaMaxBytes: maxMediaBytes(account),
      localMedia: resolveMaxLocalMedia(cfg, ctx),
      asVoice: ctx.audioAsVoice === true,
    });
    await confirmed(result.messageId);
  });
}
