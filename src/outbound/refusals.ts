import { MaxApiError } from '../api.js';

/** MAX answer for a chat_id that names no chat of the bot (e.g. a user id). */
export function isChatNotFound(err: unknown): boolean {
  if (!(err instanceof MaxApiError) || (err.status !== 400 && err.status !== 404)) return false;
  if (err.code === 'dialog.not.found' || err.code === 'chat.not.found') return true;
  return /\b(dialog|chat)\.not\.found\b/.test(err.message);
}

/** 400 proto.payload "Method is not available for dialogs" from /chats/{id}/pin. */
export function isPinUnavailableForDialog(err: unknown): boolean {
  if (!(err instanceof MaxApiError)) return false;
  const message =
    typeof (err.body as { message?: unknown })?.message === 'string'
      ? String((err.body as { message?: unknown }).message)
      : err.message;
  return /not available for dialogs/i.test(message);
}

export function isAttachmentNotReady(err: unknown): boolean {
  if (!(err instanceof MaxApiError) || err.status !== 400) return false;
  if (err.code === 'attachment.not.ready') return true;
  const message =
    typeof (err.body as { message?: unknown })?.message === 'string'
      ? String((err.body as { message?: unknown }).message)
      : '';
  return /not\s*\.?\s*ready|not processed/i.test(message);
}

/**
 * MAX refused a formatted text request as a whole (400) for a reason other
 * than the target, an unready attachment or a dialog-only restriction, so the
 * likely cause is the markup. MAX documents no dedicated code for bad markup:
 * the known unrelated refusals are excluded instead. A 400 means nothing was
 * created, so one plain-text resend cannot duplicate the message.
 */
export function isMaxFormatRejection(err: unknown): boolean {
  if (!(err instanceof MaxApiError) || err.status !== 400) return false;
  return (
    !err.code?.startsWith('callback.') &&
    !isChatNotFound(err) &&
    !isAttachmentNotReady(err) &&
    !isPinUnavailableForDialog(err)
  );
}

/**
 * An explicit attachment rejection can fall back to another representation.
 * Do not turn an exhausted attachment.not.ready into a second upload.
 */
export function isMaxAttachmentRefusal(err: unknown): err is MaxApiError {
  return (
    err instanceof MaxApiError &&
    err.status === 400 &&
    !isChatNotFound(err) &&
    !isAttachmentNotReady(err)
  );
}
