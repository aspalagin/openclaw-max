import { createChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { LocalMediaAccessError } from 'openclaw/plugin-sdk/web-media';

import { MaxApiError, MaxApiResultError } from './api.js';

/** A timeout (including an intermediary HTTP 408) never proves non-delivery. */
export function isMaxDeliveryRefusal(
  err: unknown,
): err is MaxApiError | MaxApiResultError | LocalMediaAccessError {
  return (
    (err instanceof MaxApiError && err.status >= 400 && err.status < 500 && err.status !== 408) ||
    err instanceof MaxApiResultError ||
    err instanceof LocalMediaAccessError
  );
}

/** What already reached the chat when a later send failed. */
export interface MaxVisibleDelivery {
  messageIds: string[];
  /** Text chunks the recipient can see, in order. */
  texts: string[];
  /** A button press was answered (POST /answers: visible, but no message id). */
  callbackAnswered?: boolean;
}

/**
 * Delivery failure per the SDK contract: once anything became visible (a
 * chunk, an album, the stream draft) the error keeps that subset
 * (createChannelPartialDeliveryError); a send MAX refused outright (4xx)
 * proves nothing was dispatched (PlatformMessageNotDispatchedError, retryable
 * only for 429), as does a local file refused by the media access policy;
 * anything else (5xx, timeout, network) may have been applied and is
 * rethrown as is.
 * @internal exported for testing.
 */
export function toMaxDeliveryError(err: unknown, visible: MaxVisibleDelivery): unknown {
  if (visible.messageIds.length > 0 || visible.callbackAnswered) {
    const content = visible.texts.join('\n\n');
    return createChannelPartialDeliveryError(err, {
      visibleReplySent: true,
      messageIds: [...visible.messageIds],
      ...(content ? { content } : {}),
    });
  }
  if (isMaxDeliveryRefusal(err)) {
    return new PlatformMessageNotDispatchedError(err.message, {
      cause: err,
      retryable: err instanceof MaxApiError && err.status === 429,
    });
  }
  return err;
}
