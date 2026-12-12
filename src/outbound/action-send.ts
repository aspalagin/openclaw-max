import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { normalizeMessagePresentation } from 'openclaw/plugin-sdk/interactive-runtime';
import { readStringParam } from 'openclaw/plugin-sdk/param-readers';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { assertMaxActionInScope, currentMaxChatForAccount } from '../action-scope.js';
import { resolveMaxTextChunkLimit } from '../presentation.js';
import { sendMaxContact, sendMaxLocation, sendMaxShare, sendMaxSticker } from '../send.js';
import { getLastStickerCode } from '../sticker-cache.js';
import {
  assertMaxPresentationOptions,
  maxShareAttachment,
  readMaxFormat,
  readMaxToolButtons,
} from './action-options.js';
import {
  readAsVoiceParam,
  readContactParams,
  readLocationParams,
  readMediaSources,
} from './action-params.js';
import { assertMaxActionEnabled, checkedDeliveryPin } from './action-policy.js';
import { actionResult, mediaResultExtra, sendMaxMediaSources } from './action-result.js';
import { prepareMaxContent, prepareMaxPayload, sendMaxTextParts } from './content.js';
import { maxMediaBytes, resolveMaxLocalMedia } from './media-policy.js';

function stickerForAction(params: Record<string, unknown>, to: string) {
  // stickerId may come as string or string[] from message tool schema
  const rawStickerId = params.stickerId;
  let stickerCode: string | undefined = Array.isArray(rawStickerId)
    ? (rawStickerId[0] as string)?.trim()
    : (readStringParam(params, 'stickerId') ?? readStringParam(params, 'fileId'));
  // Auto-fill from last received sticker if not provided
  if (!stickerCode) {
    stickerCode = getLastStickerCode(to) ?? getLastStickerCode() ?? undefined;
  }
  if (!stickerCode) {
    throw new Error('stickerId is required. Send a sticker first, then ask to send it back.');
  }
  return stickerCode;
}

/** All tool sends, including file-only and sticker actions, check the exact
 * recipient and reply link before rendering, loading media or writing. */
export async function handleSendAction(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  to: string,
) {
  const { params, cfg, action } = ctx;
  const replyTo = readStringParam(params, 'replyTo');
  await assertMaxActionInScope(ctx, account, { to, replyTo });
  const silent = typeof params.silent === 'boolean' ? params.silent : undefined;
  const pin =
    action === 'send' ? checkedDeliveryPin(account, params.delivery, params.pin) : undefined;
  const finish = actionResult(ctx, account, to, pin);
  const presentation =
    action === 'send' ? normalizeMessagePresentation(params.presentation) : undefined;
  if (params.presentation != null) assertMaxPresentationOptions(params);
  const format = readMaxFormat(params);
  const nativeButtons = readMaxToolButtons(params, 'send');
  const share = await maxShareAttachment(params);
  const message =
    action === 'send'
      ? (readStringParam(params, 'message', {
          required: !presentation && !share,
          allowEmpty: true,
          trim: format !== 'html',
        }) ?? '')
      : action === 'sendAttachment'
        ? (readStringParam(params, 'message', { trim: format !== 'html' }) ??
          readStringParam(params, 'caption', { trim: format !== 'html' }) ??
          '')
        : '';
  const {
    text,
    buttons: presentationButtons,
    flags,
  } = presentation
    ? await prepareMaxPayload(account, { text: message, presentation }, message, silent)
    : prepareMaxContent(account, { text: message, format }, silent);
  const buttons = presentationButtons ?? nativeButtons;
  if (format === 'html' && text.length > resolveMaxTextChunkLimit(cfg, account.accountId)) {
    throw new Error('MAX HTML must fit in a single message; send smaller complete fragments');
  }
  const opts = {
    token: account.token,
    dispatch: ctx,
    replyToMessageId: replyTo,
    ...flags,
    format: format ?? ('markdown' as const),
  };
  if (share) {
    if (action === 'sendAttachment' && (params.pin === true || params.delivery != null))
      throw new Error('Use MAX send to pin a share');
    if (action === 'sticker' || readAsVoiceParam(params))
      throw new Error('MAX share is not a sticker or voice message');
    const sent = await sendMaxShare(to, share, text, { ...opts, buttons });
    return finish(sent.messageId, sent.raw.message?.recipient?.chat_type);
  }

  // A presentation is complete: the same render path as core, not a second attachment action.
  if (!presentation) {
    const sticker =
      action === 'sticker'
        ? stickerForAction(params, to)
        : action === 'send'
          ? readStringParam(params, 'stickerId')
          : undefined;
    if (sticker) {
      if (format || nativeButtons) throw new Error('MAX stickers do not support format or buttons');
      if (action !== 'sticker') assertMaxActionEnabled(account, 'sticker');
      const sent = await sendMaxSticker(to, sticker, opts);
      return finish(sent.messageId, sent.raw.message?.recipient?.chat_type);
    }

    // send prefers a structured card; sendAttachment prefers an explicit file.
    const sendCard = async () => {
      const type =
        action === 'sendAttachment'
          ? (readStringParam(params, 'type') ?? readStringParam(params, 'attachmentType'))
          : undefined;
      const location = readLocationParams(params);
      if (location) {
        if (nativeButtons) throw new Error('MAX location does not support buttons');
        return sendMaxLocation(
          to,
          location,
          text || undefined,
          action === 'send' ? opts : { ...opts, format },
        );
      }
      if (
        action === 'sendAttachment' &&
        (type === 'location' ||
          params.latitude != null ||
          params.longitude != null ||
          readStringParam(params, 'location'))
      ) {
        throw new Error("Invalid location: provide latitude/longitude or location='LAT,LNG'");
      }
      const name =
        readStringParam(params, 'contactName') ??
        (type === 'contact' ? (readStringParam(params, 'name') ?? 'Unknown') : undefined);
      if (name) {
        if (format || nativeButtons)
          throw new Error('MAX contact does not support format or buttons here');
        return sendMaxContact(to, readContactParams(params, name), opts);
      }
      return undefined;
    };
    if (action === 'send') {
      const card = await sendCard();
      if (card) return finish(card.messageId, card.raw.message?.recipient?.chat_type);
    }
    const mediaMaxBytes = maxMediaBytes(account);
    const sources = readMediaSources(params, mediaMaxBytes);
    if (sources.length) {
      const chatType = ctx.toolContext?.currentChatType;
      const result = await sendMaxMediaSources(to, text, sources, {
        ...opts,
        showUploadAction:
          currentMaxChatForAccount(ctx, account) === to &&
          (chatType === 'direct' || chatType === 'group'),
        buttons,
        mediaMaxBytes,
        localMedia: resolveMaxLocalMedia(cfg, ctx, ctx.agentId),
        asVoice: readAsVoiceParam(params),
      });
      return finish(result.messageId, result.chatType, mediaResultExtra(result));
    }
    if (action === 'sendAttachment') {
      const card = await sendCard();
      if (card) return finish(card.messageId, card.raw.message?.recipient?.chat_type);
      throw new Error(
        "sendAttachment: unknown type. Use media/filePath (or base64 buffer with filename) for files, or type='location' / type='contact'",
      );
    }
  }

  const messageIds: string[] = [];
  let firstChatType: string | undefined;
  try {
    await sendMaxTextParts(cfg, account, to, text, { ...opts, buttons }, (sent) => {
      messageIds.push(sent.messageId);
      if (messageIds.length === 1) firstChatType = sent.raw.message?.recipient?.chat_type;
    });
  } catch (error) {
    if (!messageIds.length) throw error;
    return jsonResult({
      ok: false,
      outcome: 'partial',
      to,
      messageId: messageIds[0],
      messageIds,
      error: String(error),
    });
  }
  if (!messageIds.length) throw new Error('MAX text send produced no receipt');
  return finish(messageIds[0], firstChatType, messageIds.length > 1 ? { messageIds } : {});
}
