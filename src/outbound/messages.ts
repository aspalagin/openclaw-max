import {
  MaxApi,
  MaxApiError,
  type MaxAttachment,
  type MaxNewMessageBody,
  type MaxStickerAttachment,
} from '../api.js';
import {
  assertMaxCallbackConfirmed,
  MaxUnconfirmedDeliveryError,
} from '../delivery-confirmation.js';
import { getMaxLogger } from '../runtime.js';
import { buildMaxBody, buildMaxTextBody, formatOutboundText, type MaxSendOptions } from './body.js';
import { buildInlineKeyboard } from './buttons.js';
import { isMaxFormatRejection, isPinUnavailableForDialog } from './refusals.js';
import { type MaxSendOutcome, resolveToken, sendWithBody } from './request.js';
import { resolveMaxTarget } from './target.js';

/**
 * Only Markdown may degrade: when MAX refuses the markup, repeat it once
 * without `format` (the text goes as written). The second failure propagates.
 */
async function withPlainTextFallback<T>(
  text: string,
  opts: MaxSendOptions,
  attempt: (opts: MaxSendOptions) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(opts);
  } catch (err) {
    if (opts.format !== 'markdown' || !text.trim() || !isMaxFormatRejection(err)) throw err;
    const code = err instanceof MaxApiError ? (err.code ?? err.status) : '';
    getMaxLogger().warn(`[MAX] ${opts.format} refused (${code}); resending as plain text`);
    return attempt({ ...opts, format: undefined });
  }
}

/**
 * Send text to a MAX chat or user. An explicit HTML request stays HTML.
 */
export async function sendMaxMessage(
  to: string,
  text: string,
  opts: MaxSendOptions = {},
): Promise<MaxSendOutcome> {
  const api = new MaxApi({ token: resolveToken(opts), dispatch: opts.dispatch });
  return withPlainTextFallback(text, opts, (sendOpts) =>
    sendWithBody({
      api,
      to,
      opts: sendOpts,
      body: buildMaxTextBody(text, sendOpts),
    }),
  );
}

/**
 * Answer a MAX callback. Unlike /messages, /answers is scoped by callback_id
 * and works even when the callback update does not expose a sendable chat_id.
 */
export async function answerMaxCallback(
  callbackId: string,
  text: string,
  opts: MaxSendOptions & { notification?: string } = {},
): Promise<void> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });
  await withPlainTextFallback(text, opts, async (answerOpts) => {
    const result = await api.answerCallback(callbackId, {
      ...(text || opts.buttons?.length ? { message: buildMaxTextBody(text, answerOpts) } : {}),
      ...(opts.notification ? { notification: opts.notification } : {}),
    });
    assertMaxCallbackConfirmed(result);
  });
}

/**
 * PUT /messages replaces the whole attachment set; [] clears it. Only legacy
 * text/draft edits may fall back to plain text, never an explicit replacement.
 */
export async function editMaxMessage(
  messageId: string,
  text: string | undefined,
  opts: MaxSendOptions & { attachments?: MaxNewMessageBody['attachments'] } = {},
): Promise<void> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });

  const attachments =
    opts.attachments ?? (opts.buttons?.length ? [buildInlineKeyboard(opts.buttons)] : undefined);
  const edit = async (editOpts: MaxSendOptions) => {
    const result = await api.editMessage(messageId, {
      ...(text !== undefined
        ? { text: formatOutboundText(text, editOpts.format), format: editOpts.format }
        : {}),
      ...(attachments ? { attachments } : {}),
    });
    if (result?.success !== true)
      throw new MaxUnconfirmedDeliveryError('edit missing success=true');
  };
  if (opts.attachments != null) return edit(opts);
  return withPlainTextFallback(text ?? '', opts, edit);
}

/**
 * Delete a MAX message.
 */
export async function deleteMaxMessage(
  messageId: string,
  opts: MaxSendOptions = {},
): Promise<void> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });

  await api.deleteMessage(messageId);
}

/** Pin result: MAX has no pinned messages in dialogs (1:1 chats). */
export type MaxPinOutcome = { pinned: true } | { pinned: false; reason: string };

export const MAX_PIN_DIALOG_REASON = 'MAX does not support pinned messages in dialogs';

/**
 * Pin a message in a MAX chat. Dialogs cannot have pinned messages (MAX
 * answers 400 "Method is not available for dialogs"), so a dialog target is
 * reported as `{ pinned: false }` without calling the pin API: `user:<id>`
 * targets are always dialogs, negative ids are groups/channels, and a
 * positive chat id is checked through `chatType` (the recipient of the sent
 * message) or GET /chats/{id}.
 */
export async function pinMaxMessage(
  to: string,
  messageId: string,
  opts: MaxSendOptions & {
    pinNotify?: boolean;
    /** recipient.chat_type of the sent message, when the caller has it. */
    chatType?: string;
    /** Checked synchronously right before each MAX request (delivery-owner guard). */
    beforeRequest?: () => void;
  } = {},
): Promise<MaxPinOutcome> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });
  const target = await resolveMaxTarget(api, to);
  if (!('chat_id' in target) || opts.chatType === 'dialog') {
    return { pinned: false, reason: MAX_PIN_DIALOG_REASON };
  }
  const chatId = target.chat_id;
  if (chatId > 0 && !opts.chatType) {
    opts.beforeRequest?.();
    const chatType = await api.getChat(chatId).then(
      (chat) => chat.type,
      () => undefined, // unknown: let the pin call decide
    );
    if (chatType === 'dialog') return { pinned: false, reason: MAX_PIN_DIALOG_REASON };
  }
  opts.beforeRequest?.();
  try {
    await api.pinMessage(chatId, messageId, opts.pinNotify);
  } catch (err) {
    if (isPinUnavailableForDialog(err)) return { pinned: false, reason: MAX_PIN_DIALOG_REASON };
    throw err;
  }
  return { pinned: true };
}

export async function unpinMaxMessage(to: string, opts: MaxSendOptions = {}): Promise<void> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });
  const target = await resolveMaxTarget(api, to);
  if (!('chat_id' in target)) throw new Error('MAX unpin requires a chat id target');
  await api.unpinMessage(target.chat_id);
}

/**
 * Send a contact attachment to MAX.
 */
export async function sendMaxContact(
  to: string,
  contact: { name: string; contactId?: number; vcfPhone?: string; vcfInfo?: string },
  opts: MaxSendOptions = {},
): Promise<MaxSendOutcome> {
  const api = new MaxApi({ token: resolveToken(opts), dispatch: opts.dispatch });

  // MAX API requires either contact_id (MAX user_id) or vcf_info (VCard string)
  // Without either, returns 400 "Missing info for contact attachment".
  // Field names follow ContactAttachmentRequestPayload (snake_case).
  const payload: Record<string, unknown> = { name: contact.name };
  if (contact.contactId != null) {
    payload.contact_id = contact.contactId;
    if (contact.vcfPhone) payload.vcf_phone = contact.vcfPhone;
  } else if (contact.vcfInfo) {
    payload.vcf_info = contact.vcfInfo;
  } else {
    // Generate VCard from name + phone
    // Use literal \n escape sequence for JSON serialization
    const vcfParts = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${contact.name}`];
    if (contact.vcfPhone) vcfParts.push(`TEL:${contact.vcfPhone}`);
    vcfParts.push('END:VCARD');
    payload.vcf_info = vcfParts.join('\n');
  }

  return sendWithBody({
    api,
    to,
    opts,
    body: buildMaxBody(opts, undefined, [{ type: 'contact', payload }]),
  });
}

/** Native preview, not a file upload or a text-only URL fallback. */
export async function sendMaxShare(
  to: string,
  share: MaxAttachment,
  text: string,
  opts: MaxSendOptions,
): Promise<MaxSendOutcome> {
  const api = new MaxApi({ token: resolveToken(opts), dispatch: opts.dispatch });
  return sendWithBody({
    api,
    to,
    opts,
    body: buildMaxBody(opts, text || undefined, [
      share,
      ...(opts.buttons?.length ? [buildInlineKeyboard(opts.buttons)] : []),
    ]),
  });
}

/**
 * Send a location attachment to MAX.
 */
export async function sendMaxLocation(
  to: string,
  location: { latitude: number; longitude: number },
  text?: string,
  opts: MaxSendOptions = {},
): Promise<MaxSendOutcome> {
  const api = new MaxApi({ token: resolveToken(opts), dispatch: opts.dispatch });
  const attachment: MaxAttachment = {
    type: 'location',
    latitude: location.latitude,
    longitude: location.longitude,
  };
  return sendWithBody({
    api,
    to,
    opts,
    body: buildMaxBody(opts, text ?? '', [attachment]),
  });
}

/**
 * Send a sticker to MAX by sticker code.
 * Sticker codes come from incoming sticker attachments (payload.code).
 */
export async function sendMaxSticker(
  to: string,
  stickerCode: string,
  opts: MaxSendOptions = {},
): Promise<MaxSendOutcome> {
  const api = new MaxApi({ token: resolveToken(opts), dispatch: opts.dispatch });
  const stickerAttachment: MaxStickerAttachment = {
    type: 'sticker',
    payload: { code: stickerCode },
  };
  return sendWithBody({
    api,
    to,
    opts,
    body: buildMaxBody(opts, undefined, [stickerAttachment]),
  });
}
