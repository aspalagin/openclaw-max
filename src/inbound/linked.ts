/** MAX link content stays distinct from the sender's own words and attachments. */
import type { MaxAttachment, MaxLinkedMessage, MaxUser } from '../api.js';

/** Longest quote of a replied-to message handed to the agent. */
const MAX_REPLY_QUOTE_CHARS = 1000;

export interface MaxForwardedContent {
  text: string;
  attachments: MaxAttachment[];
  /** Original author; null/undefined for channel posts or hidden senders. */
  sender?: MaxUser | null;
  /** Chat where the message was originally posted. */
  chatId?: number;
}

/** Content of a forwarded message (link.type 'forward'), if any. */
export function readForwardedMessage(
  link: MaxLinkedMessage | null | undefined,
): MaxForwardedContent | undefined {
  if (link?.type !== 'forward' || !link.message) return undefined;
  return {
    text: link.message.text ?? '',
    attachments: link.message.attachments ?? [],
    sender: link.sender,
    chatId: link.chat_id,
  };
}

export function formatSenderName(user?: MaxUser | null): string {
  if (!user) return 'Unknown';
  const parts = [user.first_name];
  if (user.last_name) parts.push(user.last_name);
  return parts.join(' ') || user.username || `user_${user.user_id}`;
}

/** Author label of a linked message: sender name, or the origin chat for channel posts. */
function formatLinkedAuthor(
  sender: MaxUser | null | undefined,
  chatId: number | undefined,
): string | undefined {
  if (sender) return formatSenderName(sender);
  return chatId != null ? `chat:${chatId}` : undefined;
}

/**
 * The forwarded message as a marked block for the agent: header with the
 * author, then its text and attachment descriptions. Empty when nothing
 * usable is left (no text, descriptions or downloaded media).
 */
export function formatForwardBlock(
  forward: MaxForwardedContent,
  descriptions: string[],
  hasMedia: boolean,
): string {
  const text = forward.text.trim();
  const attachmentText = descriptions.join(' ');
  if (!text && !attachmentText && !hasMedia) return '';
  const author = formatLinkedAuthor(forward.sender, forward.chatId);
  const header = author ? `[Forwarded message from ${author}]` : '[Forwarded message]';
  return [header, text, attachmentText].filter(Boolean).join('\n');
}

/**
 * Reply quote and forward origin as SDK supplemental facts; core renders
 * them as untrusted "Reply target" / "Forwarded message context" blocks.
 * @internal exported for testing.
 */
export function buildSupplementalContext(
  reply: MaxLinkedMessage | undefined,
  replyToId: string | undefined,
  forward: MaxForwardedContent | undefined,
): { quote?: Record<string, string>; forwarded?: Record<string, string> } | undefined {
  const quote = reply ? buildReplyQuote(reply, replyToId) : undefined;
  const from = forward ? formatLinkedAuthor(forward.sender, forward.chatId) : undefined;
  const forwarded =
    forward && from
      ? {
          from,
          fromType: forward.sender ? 'user' : 'channel',
          ...(forward.sender
            ? { fromId: String(forward.sender.user_id) }
            : forward.chatId != null
              ? { fromId: String(forward.chatId) }
              : {}),
        }
      : undefined;
  if (!quote && !forwarded) return undefined;
  return { ...(quote ? { quote } : {}), ...(forwarded ? { forwarded } : {}) };
}

/** Bounded quote of the replied-to message: its text, else its attachment types. */
function buildReplyQuote(
  reply: MaxLinkedMessage,
  replyToId: string | undefined,
): Record<string, string> | undefined {
  const text = (reply.message?.text ?? '').trim();
  const attachmentTypes = (reply.message?.attachments ?? [])
    .filter((att) => att.type !== 'inline_keyboard')
    .map((att) => `[${att.type ?? 'attachment'}]`)
    .join(' ');
  // Clip by code points so an emoji is never cut in half.
  const quoted = Array.from(text || attachmentTypes);
  const body =
    quoted.length > MAX_REPLY_QUOTE_CHARS
      ? `${quoted.slice(0, MAX_REPLY_QUOTE_CHARS - 1).join('')}…`
      : quoted.join('');
  const sender = formatLinkedAuthor(reply.sender, reply.chat_id);
  if (!body && !sender && !replyToId) return undefined;
  return {
    ...(replyToId ? { id: replyToId, fullId: replyToId } : {}),
    ...(body ? { body } : {}),
    ...(sender ? { sender } : {}),
  };
}
