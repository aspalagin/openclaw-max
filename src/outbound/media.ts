import { retryAsync } from 'openclaw/plugin-sdk/runtime-env';

import { MaxApi, MaxApiError, type MaxAttachment, type MaxNewMessageBody } from '../api.js';
import { isMaxDeliveryRefusal, toMaxDeliveryError } from '../delivery-outcome.js';
import type { MaxLoadedMedia } from '../media-temp.js';
import { getMaxLogger } from '../runtime.js';
import { buildMaxBody } from './body.js';
import { buildInlineKeyboard } from './buttons.js';
import {
  MAX_VISUAL_MEDIA_PER_MESSAGE,
  groupMaxMedia,
  isPublicImageLink,
  loadMaxMediaSource,
  type MaxMediaSendOptions,
  type MaxMediaSource,
  maxUploadType,
} from './media-source.js';
import { isAttachmentNotReady, isMaxAttachmentRefusal } from './refusals.js';
import { type MaxSendOutcome, resolveToken, sendWithBody } from './request.js';
import { parseMaxTarget } from './target.js';

/** MAX processes video/file uploads asynchronously: retry the send (not the upload) while attachment.not.ready. */
export function retryWhileAttachmentNotReady<T>(send: () => Promise<T>): Promise<T> {
  return retryAsync(send, {
    attempts: 6,
    minDelayMs: 1_500,
    maxDelayMs: 4_000,
    label: 'MAX send media (attachment.not.ready)',
    shouldRetry: (err) => isAttachmentNotReady(err),
  });
}

/**
 * Upload loaded media. MAX may refuse an audio upload (a format it does not
 * take as audio): nothing was sent yet, so the same bytes go as a file.
 */
async function uploadMaxAttachment(
  api: MaxApi,
  media: MaxLoadedMedia,
  type: ReturnType<typeof maxUploadType>,
): Promise<MaxAttachment> {
  try {
    const uploaded = await api.uploadMedia(type, media.buffer, media.contentType, media.fileName);
    return { type, payload: { token: uploaded.token } };
  } catch (err) {
    if (type !== 'audio' || !(err instanceof MaxApiError) || err.status !== 400) throw err;
    getMaxLogger().warn(
      `[MAX] audio upload of ${media.fileName} refused (${err.code ?? err.status}); sending as a file`,
    );
    return uploadMaxAttachment(api, media, 'file');
  }
}

/**
 * One message with the given media. Image links to public https hosts go as
 * image.payload.url (no download/upload round trip); if MAX refuses the
 * message, those links are uploaded and the message is sent once more. MAX
 * processes video/file uploads asynchronously — sendMessage may answer
 * attachment.not.ready for a few seconds; retry the send (not the upload).
 * Audio goes as MAX's audio attachment (shown as a voice message); if MAX
 * refuses it, the audio is sent once more as a file, so the reply is not lost.
 */
async function sendMaxAttachmentsMessage(
  api: MaxApi,
  to: string,
  caption: string,
  sources: MaxMediaSource[],
  opts: MaxMediaSendOptions,
): Promise<MaxSendOutcome> {
  opts.dispatch?.signal?.throwIfAborted();
  const links = await Promise.all(sources.map(isPublicImageLink));
  // Loaded once per message: a resend reuses the bytes instead of a new read.
  const loaded = new Map<number, Promise<MaxLoadedMedia>>();
  const asVoice = opts.asVoice === true && sources.length === 1;
  let audioAsFile = false;
  let hasAudio = false;
  let announced = false;
  const build = async (allowLinks: boolean): Promise<MaxNewMessageBody> => {
    const attachments: MaxAttachment[] = [];
    hasAudio = false;
    for (const [index, source] of sources.entries()) {
      opts.dispatch?.signal?.throwIfAborted();
      if (allowLinks && links[index]) {
        attachments.push({ type: 'image', payload: { url: source as string } });
        continue;
      }
      let media = loaded.get(index);
      if (!media) {
        media = loadMaxMediaSource(api, source, opts);
        loaded.set(index, media);
      }
      const loadedMedia = await media;
      const type = maxUploadType(loadedMedia, asVoice);
      // Once per message, after the source passes the host's read policy.
      // No refresh loop or retry: a stale indicator must not follow the file.
      if (opts.showUploadAction && !announced) {
        announced = true;
        const target = parseMaxTarget(to);
        if ('chat_id' in target) {
          const action = type === 'image' ? 'sending_photo' : (`sending_${type}` as const);
          await api
            .sendAction(target.chat_id, action, { retryAttempts: 0, timeoutMs: 1500 })
            .catch(() => {});
          opts.dispatch?.signal?.throwIfAborted();
        }
      }
      const attachment = await uploadMaxAttachment(
        api,
        loadedMedia,
        type === 'audio' && audioAsFile ? 'file' : type,
      );
      if (attachment.type === 'audio') hasAudio = true;
      attachments.push(attachment);
    }
    if (opts.buttons?.length) {
      attachments.push(buildInlineKeyboard(opts.buttons) as unknown as MaxAttachment);
    }
    return buildMaxBody(opts, caption, attachments);
  };
  const send = (allowLinks: boolean) =>
    sendWithBody({
      api,
      to,
      opts,
      body: () => build(allowLinks),
      retry: retryWhileAttachmentNotReady,
    });

  if (!links.some(Boolean)) {
    try {
      return await send(false);
    } catch (err) {
      if (opts.format === 'html' || !hasAudio || !isMaxAttachmentRefusal(err)) throw err;
      getMaxLogger().warn(
        `[MAX] message with audio refused (${err.code ?? 400}); sending the audio as a file`,
      );
      audioAsFile = true;
      return send(false);
    }
  }
  try {
    return await send(true);
  } catch (err) {
    if (opts.format === 'html' || !isMaxAttachmentRefusal(err)) throw err;
    getMaxLogger().warn(
      `[MAX] image by URL refused (${err.code ?? err.status}); uploading instead`,
    );
    return send(false);
  }
}

/**
 * Send a media message to MAX (with upload).
 * @param to Chat ID or user ID
 * @param caption Text caption
 * @param mediaPath Local file path (under the allowed roots), URL (public https image links are sent by URL) or inline content
 * @param opts Send options
 */
export async function sendMaxMediaMessage(
  to: string,
  caption: string,
  mediaPath: MaxMediaSource,
  opts: MaxMediaSendOptions = {},
): Promise<MaxSendOutcome> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });
  return sendMaxAttachmentsMessage(api, to, caption, [mediaPath], opts);
}

/**
 * Send several media as few messages as MAX allows (albums of up to 12
 * images/videos). Caption and reply link go on the first message, buttons on
 * the last. Without `onError` the first failure throws; with it, a failed
 * message is reported and independent groups may follow an explicit refusal.
 * Never carry on after a cancellation or an ambiguous write.
 */
export async function sendMaxMediaGroup(
  to: string,
  caption: string,
  sources: MaxMediaSource[],
  opts: MaxMediaSendOptions & {
    onError?: (err: unknown, sources: MaxMediaSource[]) => void;
    onConfirmed?: (messageId: string) => Promise<void>;
  } = {},
): Promise<{ messageIds: string[] }> {
  const token = resolveToken(opts);
  const api = new MaxApi({ token, dispatch: opts.dispatch });
  const { onError, onConfirmed, ...sendOpts } = opts;
  const groups = groupMaxMedia(sources);
  // MAX counts the keyboard as one of the last album's 12 attachments.
  const tail = groups.at(-1);
  if (sendOpts.buttons?.length && tail?.length === MAX_VISUAL_MEDIA_PER_MESSAGE)
    groups.push(tail.splice(-1));
  const messageIds: string[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const first = index === 0;
    const last = index === groups.length - 1;
    try {
      opts.dispatch?.signal?.throwIfAborted();
      const sent = await sendMaxAttachmentsMessage(api, to, first ? caption : '', groups[index], {
        ...sendOpts,
        replyToMessageId: first ? sendOpts.replyToMessageId : undefined,
        buttons: last ? sendOpts.buttons : undefined,
      });
      messageIds.push(sent.messageId);
    } catch (err) {
      if (!onError) {
        // A receipt observer owns the outer SDK envelope, including any
        // previous text or callback. Standalone callers still get the IDs.
        if (!onConfirmed && messageIds.length)
          throw toMaxDeliveryError(err, { messageIds, texts: [] });
        throw err;
      }
      onError(err, groups[index]);
      if (!isMaxDeliveryRefusal(err)) break;
      continue;
    }
    await onConfirmed?.(messageIds[messageIds.length - 1]);
  }
  return { messageIds };
}
