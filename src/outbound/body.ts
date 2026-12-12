import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';

import type { MaxDispatch, MaxNewMessageBody } from '../api.js';
import { toMaxMarkdown } from '../format.js';
import { buildInlineKeyboard, type MaxSendButton } from './buttons.js';

export interface MaxSendOptions {
  dispatch?: MaxDispatch;
  token?: string;
  accountId?: string;
  cfg?: OpenClawConfig;
  replyToMessageId?: string;
  format?: 'markdown' | 'html';
  disableLinkPreview?: boolean;
  notify?: boolean;
  buttons?: MaxSendButton[][];
}

/** Extra per-message options passed via channelData.max (notify, link preview). */
export function readMaxChannelSendOptions(channelData: unknown): {
  notify?: boolean;
  disableLinkPreview?: boolean;
} {
  if (!channelData || typeof channelData !== 'object' || Array.isArray(channelData)) return {};
  const maxData = (channelData as Record<string, unknown>).max;
  if (!maxData || typeof maxData !== 'object' || Array.isArray(maxData)) return {};
  const data = maxData as Record<string, unknown>;
  const result: { notify?: boolean; disableLinkPreview?: boolean } = {};
  if (typeof data.notify === 'boolean') result.notify = data.notify;
  if (data.silent === true) result.notify = false;
  if (typeof data.disableLinkPreview === 'boolean')
    result.disableLinkPreview = data.disableLinkPreview;
  return result;
}

/** Account defaults for notifications and link previews (config `notify`, `disableLinkPreview`). */
export interface MaxSendDefaults {
  notify?: boolean;
  disableLinkPreview?: boolean;
}

/**
 * Notification and link-preview options of one send. An explicit value of the
 * call beats the account default: core's `silent` flag first, then
 * channelData.max (`notify`, `silent`, `disableLinkPreview`). Unset fields stay
 * unset, so MAX applies its own defaults (notify on, previews on).
 */
export function resolveMaxSendFlags(
  defaults: MaxSendDefaults,
  explicit: { silent?: boolean; channelData?: unknown } = {},
): { notify?: boolean; disableLinkPreview?: boolean } {
  const fromData = readMaxChannelSendOptions(explicit.channelData);
  const notify =
    typeof explicit.silent === 'boolean' ? !explicit.silent : (fromData.notify ?? defaults.notify);
  const disableLinkPreview = fromData.disableLinkPreview ?? defaults.disableLinkPreview;
  return {
    ...(notify !== undefined ? { notify } : {}),
    ...(disableLinkPreview !== undefined ? { disableLinkPreview } : {}),
  };
}

/** Apply MAX markdown dialect conversion when sending formatted text. */
export function formatOutboundText(text: string, format?: 'markdown' | 'html'): string {
  if (format === 'markdown' && text) return toMaxMarkdown(text);
  return text;
}

type MaxBodyAttachments = NonNullable<MaxNewMessageBody['attachments']>;

/**
 * NewMessageBody: text (MAX markdown dialect) with its format when `text` is
 * given (attachment-only bodies carry neither), notify, attachments and the
 * reply link.
 */
export function buildMaxBody(
  opts: MaxSendOptions,
  text: string | undefined,
  attachments?: MaxBodyAttachments,
): MaxNewMessageBody {
  const body: MaxNewMessageBody =
    text === undefined
      ? { notify: opts.notify }
      : {
          text: formatOutboundText(text, opts.format) || undefined,
          format: opts.format ?? undefined,
          notify: opts.notify,
        };
  if (attachments?.length) body.attachments = attachments;
  if (opts.replyToMessageId) {
    body.link = { type: 'reply', mid: opts.replyToMessageId };
  }
  return body;
}

/** Text body with the inline keyboard from `opts.buttons`. */
export function buildMaxTextBody(text: string, opts: MaxSendOptions = {}): MaxNewMessageBody {
  return buildMaxBody(
    opts,
    text,
    opts.buttons?.length ? [buildInlineKeyboard(opts.buttons)] : undefined,
  );
}
