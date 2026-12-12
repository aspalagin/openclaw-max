import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { readStringParam } from 'openclaw/plugin-sdk/param-readers';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { assertMaxActionInScope } from '../action-scope.js';
import { MaxApi, type MaxAttachment, type MaxNewMessageBody } from '../api.js';
import { MAX_TEXT_LIMIT } from '../presentation.js';
import { editMaxMessage } from '../send.js';
import { maxShareAttachment, readMaxFormat, readMaxToolButtons } from './action-options.js';
import { mediaSourceParams, readAsVoiceParam, readMediaSources } from './action-params.js';
import { buildInlineKeyboard } from './buttons.js';
import { formatMaxText } from './content.js';
import { retryWhileAttachmentNotReady } from './media.js';
import { maxMediaBytes, resolveMaxLocalMedia } from './media-policy.js';
import {
  groupMaxMedia,
  isPublicImageLink,
  loadMaxMediaSource,
  MAX_VISUAL_MEDIA_PER_MESSAGE,
  maxUploadType,
} from './media-source.js';

const MEDIA_FIELDS = [
  ...mediaSourceParams,
  'buffer',
  'filename',
  'fileName',
  'contentType',
  'mimeType',
];
const EDIT_FIELDS = new Set([
  'action',
  'channel',
  'accountId',
  'to',
  'target',
  'chatId',
  'channelId',
  'threadId',
  'topLevel',
  'dryRun',
  'bestEffort',
  'idempotencyKey',
  '__agentId',
  '__sessionKey',
  'messageId',
  'message_id',
  'message',
  'maxFormat',
  'format',
  'maxButtons',
  'buttons',
  'maxShareUrl',
  'attachments',
  'asVoice',
  'audioAsVoice',
  ...MEDIA_FIELDS,
]);

/** Never silently omit a malformed attachment: PUT replaces the entire list. */
function validateEditFields(params: Record<string, unknown>) {
  for (const [key, value] of Object.entries(params)) {
    if (
      value == null ||
      EDIT_FIELDS.has(key) ||
      (key === 'mediaUrls' && Array.isArray(value) && !value.length) ||
      (value === false &&
        ['pin', 'silent', 'asVideoNote', 'videoAsNote', 'replyToCurrent', 'replyToTag'].includes(
          key,
        ))
    )
      continue;
    throw new Error(`Unsupported MAX edit option: ${key}`);
  }
  if (params.attachments == null) return;
  if (!Array.isArray(params.attachments)) throw new Error('Invalid MAX edit attachments');
  for (const item of params.attachments) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some(
        (key) => !MEDIA_FIELDS.includes(key) && key !== 'type' && key !== 'name',
      ) ||
      (item.type != null && !['image', 'video', 'audio', 'file'].includes(item.type)) ||
      ![...mediaSourceParams, 'buffer'].some(
        (key) => typeof item[key] === 'string' && item[key].trim(),
      )
    ) {
      throw new Error('Invalid MAX edit attachment; supply media or a buffer for every item');
    }
  }
}

/** Keyboard-only edits retain media by token. Never replay inbound metadata,
 * download the old files, or drop attachments we cannot safely reconstruct. */
async function existingMedia(api: MaxApi, messageId: string): Promise<MaxAttachment[]> {
  const { body } = await api.getMessageById(messageId);
  if (!body || body.mid !== messageId) throw new Error('Cannot verify current MAX attachments');
  return (body.attachments ?? [])
    .filter((item) => item.type !== 'inline_keyboard')
    .map(({ type, payload }) => {
      if (
        !['image', 'video', 'audio', 'file', 'share'].includes(type) ||
        typeof payload?.token !== 'string' ||
        !payload.token
      ) {
        throw new Error(
          'Cannot keep this MAX attachment; explicitly specify the entire replacement set',
        );
      }
      return { type, payload: { token: payload.token } };
    });
}

export async function handleEditAction(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
) {
  const { params } = ctx;
  const messageId = readStringParam(params, 'messageId', { required: true });
  await assertMaxActionInScope(ctx, account, { messageId });
  validateEditFields(params);
  const format = readMaxFormat(params);
  const message = readStringParam(params, 'message', { allowEmpty: true, trim: format !== 'html' });
  const text = message !== undefined ? formatMaxText(message, account, format) : undefined;
  if (text === undefined && (params.message != null || format))
    throw new Error('MAX edit requires message text for formatting');
  if (text && text.length > MAX_TEXT_LIMIT) throw new Error('MAX edit exceeds 4000 characters');
  const buttons = readMaxToolButtons(params, 'edit');
  const share = await maxShareAttachment(params);
  const mediaMaxBytes = maxMediaBytes(account);
  const sources = readMediaSources(params, mediaMaxBytes);
  const asVoice = readAsVoiceParam(params);
  if (
    (MEDIA_FIELDS.some((key) => params[key] != null) && !sources.length) ||
    (asVoice && sources.length !== 1)
  ) {
    throw new Error('Invalid MAX edit media');
  }
  const replace = params.attachments != null || sources.length > 0 || share != null;
  if (text === undefined && !replace && !buttons)
    throw new Error('MAX edit requires message or attachments');
  const opts = { token: account.token, dispatch: ctx, format: format ?? ('markdown' as const) };
  let attachments: MaxNewMessageBody['attachments'];
  if (replace || buttons) {
    const api = new MaxApi(opts);
    attachments = replace ? (share ? [share] : []) : await existingMedia(api, messageId);
    if (
      groupMaxMedia(sources).length > 1 ||
      attachments.length + sources.length + (buttons?.length ? 1 : 0) > MAX_VISUAL_MEDIA_PER_MESSAGE
    ) {
      throw new Error('MAX edit must fit in one message, including the keyboard');
    }
    const localMedia = resolveMaxLocalMedia(ctx.cfg, ctx, ctx.agentId);
    for (const source of sources) {
      if (typeof source === 'string' && (await isPublicImageLink(source))) {
        attachments.push({ type: 'image', payload: { url: source } });
        continue;
      }
      const media = await loadMaxMediaSource(api, source, { mediaMaxBytes, localMedia });
      const type = maxUploadType(media, asVoice);
      const { token } = await api.uploadMedia(
        type,
        media.buffer,
        media.contentType,
        media.fileName,
      );
      attachments.push({ type, payload: { token } });
    }
    if (buttons?.length) attachments.push(buildInlineKeyboard(buttons));
  }
  const edit = () => editMaxMessage(messageId, text, { ...opts, attachments });
  if (sources.length) await retryWhileAttachmentNotReady(edit);
  else await edit();
  return jsonResult({ ok: true, messageId });
}
