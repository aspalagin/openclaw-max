import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { isMaxDeliveryRefusal } from '../delivery-outcome.js';
import type { MaxDeliveryPin } from '../presentation.js';
import {
  describeMaxMediaSource,
  type MaxMediaSendOptions,
  type MaxMediaSource,
  pinMaxMessage,
  sendMaxMediaGroup,
  sendMaxMediaMessage,
} from '../send.js';

/**
 * Send one or more media sources: one goes as a single message, several as
 * albums (up to 12 images/videos per message, audio/files one by one, order
 * kept). Returns every sent message id; the first one carries the caption.
 */
export async function sendMaxMediaSources(
  to: string,
  caption: string,
  sources: MaxMediaSource[],
  opts: MaxMediaSendOptions,
): Promise<{
  messageId: string;
  messageIds: string[];
  chatType?: string;
  mediaErrors?: string[];
}> {
  if (sources.length === 1) {
    const result = await sendMaxMediaMessage(to, caption, sources[0], opts);
    return {
      messageId: result.messageId,
      messageIds: [result.messageId],
      chatType: result.raw.message?.recipient?.chat_type,
    };
  }
  // A failed group must not hide the ones already sent (a retry by the agent
  // would duplicate them): report partial failures, throw only when none went.
  const errors: string[] = [];
  let firstError: unknown;
  const { messageIds } = await sendMaxMediaGroup(to, caption, sources, {
    ...opts,
    onError: (err, failed) => {
      if (!firstError || !isMaxDeliveryRefusal(err)) firstError = err;
      errors.push(`${failed.map(describeMaxMediaSource).join(', ')}: ${String(err)}`);
    },
  });
  if (!messageIds.length) throw firstError ?? new Error('MAX media send produced no receipt');
  return {
    messageId: messageIds[0],
    messageIds,
    ...(errors.length ? { mediaErrors: errors } : {}),
  };
}

/** messageIds / mediaErrors for a multi-message media send. */
export function mediaResultExtra(result: {
  messageIds: string[];
  mediaErrors?: string[];
}): Record<string, unknown> {
  return {
    ...(result.messageIds.length > 1 ? { messageIds: result.messageIds } : {}),
    ...(result.mediaErrors
      ? { outcome: 'partial', messageIds: result.messageIds, mediaErrors: result.mediaErrors }
      : {}),
  };
}

// Pin the sent message when delivery.pin (or pin=true) was requested.
// Optional pin failures degrade; a required one fails the action.
// Dialogs cannot pin: that is reported as pinned:false with pinSkipped.
export function actionResult(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  to: string,
  pin?: MaxDeliveryPin,
) {
  return async (messageId: string, chatType?: string, extra: Record<string, unknown> = {}) => {
    if (extra.outcome === 'partial') return jsonResult({ ok: false, to, messageId, ...extra });
    if (!pin) return jsonResult({ ok: true, to, messageId, ...extra });
    try {
      const pinned = await pinMaxMessage(to, messageId, {
        token: account.token,
        dispatch: ctx,
        pinNotify: pin.notify === true,
        chatType,
      });
      if (!pinned.pinned) {
        return jsonResult({
          ok: true,
          to,
          messageId,
          ...extra,
          pinned: false,
          pinSkipped: pinned.reason,
        });
      }
      return jsonResult({ ok: true, to, messageId, ...extra, pinned: true });
    } catch (err) {
      return jsonResult({
        ok: !pin.required,
        ...(pin.required ? { outcome: 'partial' } : {}),
        to,
        messageId,
        ...extra,
        pinned: false,
        pinError: String(err),
      });
    }
  };
}
