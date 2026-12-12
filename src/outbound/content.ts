import type { OpenClawConfig, ReplyPayload } from 'openclaw/plugin-sdk/core';

import type { ResolvedMaxAccount } from '../accounts.js';
import { resolveMaxTableMode, toMaxMarkdown } from '../format.js';
import { materializeMaxPresentation, resolveMaxTextChunkLimit } from '../presentation.js';
import { getMaxRuntime } from '../runtime.js';
import {
  type MaxSendButton,
  type MaxSendOptions,
  type MaxSendOutcome,
  readMaxChannelButtons,
  resolveMaxSendFlags,
  sendMaxMessage,
} from '../send.js';

/** Measure the MAX dialect, not the original tables or presentation. */
export function formatMaxText(
  text: string,
  account: ResolvedMaxAccount,
  format?: MaxSendOptions['format'],
): string {
  if (format === 'html') return text;
  return toMaxMarkdown(text, { tableMode: resolveMaxTableMode(account.config) });
}

/** Reply dispatch already materializes presentations before draft handling. */
export function prepareMaxContent(
  account: ResolvedMaxAccount,
  content: { text?: string; channelData?: unknown; format?: MaxSendOptions['format'] },
  silent?: boolean,
) {
  return {
    text: formatMaxText(content.text ?? '', account, content.format),
    buttons: readMaxChannelButtons(content.channelData),
    flags: resolveMaxSendFlags(account.config, { silent, channelData: content.channelData }),
  };
}

/** A direct tool call and a payload not yet rendered by core share its render policy.
 * When core already chunked the text, preserve the current chunk, not payload.text. */
export async function prepareMaxPayload(
  account: ResolvedMaxAccount,
  payload: ReplyPayload,
  text: string,
  silent?: boolean,
) {
  const rendered = payload.presentation ? await materializeMaxPresentation(payload) : payload;
  return {
    payload: rendered,
    ...prepareMaxContent(
      account,
      { text: rendered === payload ? text : rendered.text, channelData: rendered.channelData },
      silent,
    ),
  };
}

export function chunkMaxReply(cfg: OpenClawConfig, account: ResolvedMaxAccount, text: string) {
  const runtime = getMaxRuntime().channel.text;
  return runtime.chunkMarkdownTextWithMode(
    text,
    resolveMaxTextChunkLimit(cfg, account.accountId),
    runtime.resolveChunkMode(cfg, 'max', account.accountId),
  );
}

/** Replies respect the host's newline mode and allow a draft in the first slot.
 * Direct sends chunk only when necessary. Only the last slot gets a keyboard. */
export function maxTextParts(
  cfg: OpenClawConfig,
  account: ResolvedMaxAccount,
  text: string,
  buttons: MaxSendButton[][] | undefined,
  mode: 'direct' | 'reply',
) {
  let chunks: string[];
  if (mode === 'reply' && text) {
    chunks = chunkMaxReply(cfg, account, text);
  } else {
    const limit = resolveMaxTextChunkLimit(cfg, account.accountId);
    chunks =
      text.length > limit ? getMaxRuntime().channel.text.chunkMarkdownText(text, limit) : [text];
  }
  return chunks.map((chunk, index) => ({
    text: chunk,
    first: index === 0,
    buttons: index === chunks.length - 1 ? buttons : undefined,
  }));
}

/** Let the adapter record each receipt before any later I/O. It owns partial failures. */
export async function sendMaxTextParts(
  cfg: OpenClawConfig,
  account: ResolvedMaxAccount,
  to: string,
  text: string,
  opts: MaxSendOptions,
  confirmed: (sent: MaxSendOutcome) => Promise<void> | void,
) {
  for (const part of maxTextParts(cfg, account, text, opts.buttons, 'direct')) {
    const sent = await sendMaxMessage(to, part.text, {
      ...opts,
      token: account.token,
      format: opts.format ?? 'markdown',
      replyToMessageId: part.first ? opts.replyToMessageId : undefined,
      buttons: part.buttons,
    });
    await confirmed(sent);
  }
}
