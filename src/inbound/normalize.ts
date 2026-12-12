/** Read a MAX message without resolving a route or touching its media. */
import type { ResolvedMaxAccount } from '../accounts.js';
import type { MaxAttachment, MaxLinkedMessage, MaxMessage } from '../api.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import type { MaxMarkupElement } from '../types.js';
import { formatSenderName, type MaxForwardedContent, readForwardedMessage } from './linked.js';

/** Characters of message text in debug logs with logMessagePreview on. */
const LOG_PREVIEW_CHARS = 50;

/**
 * Message text as logs may show it: its length only, unless the account
 * enables logMessagePreview (a short preview for debugging).
 */
export function describeMaxLogText(
  account: ResolvedMaxAccount,
  text: string | null | undefined,
): string {
  const length = text?.length ?? 0;
  if (account.config.logMessagePreview !== true || !text) return `textLength=${length}`;
  return `text="${text.slice(0, LOG_PREVIEW_CHARS)}" textLength=${length}`;
}

export interface MaxInboundEvent {
  senderId?: number;
  /** A forward can have a hidden original (no link.message). Never attest to its sender. */
  contactSenderId?: number;
  senderName: string;
  senderUsername?: string;
  chatId?: number;
  /** Delivery address: chat_id when present, otherwise the sender. */
  chatIdStr: string;
  isGroup: boolean;
  timestamp: number;
  messageId: string;
  /** Only a real message body can be the target of an outgoing reply link. */
  bodyMid?: string;
  commentPostId?: string;
  isCallbackCommand: boolean;
  isCommandMenuPress: boolean;
  rawText: string;
  slashCommand?: string;
  markup?: MaxMarkupElement[] | null;
  attachments: MaxAttachment[];
  reply?: MaxLinkedMessage;
  forward?: MaxForwardedContent;
}

function hasAgentAttachments(attachments: MaxAttachment[]): boolean {
  return attachments.some((att) => att.type !== 'inline_keyboard');
}

/** A keyboard alone yields neither agent text nor media. Also used for DM recovery. */
export function hasMaxMessageContent(
  message: MaxMessage,
  forward = readForwardedMessage(message.link),
): boolean {
  return (
    Boolean(message.body?.text?.trim()) ||
    hasAgentAttachments(message.body?.attachments ?? []) ||
    Boolean(forward && (forward.text.trim() || hasAgentAttachments(forward.attachments)))
  );
}

export function normalizeMaxInbound(
  message: MaxMessage & { __maxCallback?: boolean; __maxCommandMenu?: boolean },
  { account, log }: MaxMonitorOptions,
  commentPostId?: string,
): MaxInboundEvent | undefined {
  const senderId = message.sender?.user_id;
  const { chat_id: chatId, chat_type: chatType } = message.recipient;
  const chatIdStr = String(chatId ?? senderId);
  const isGroup = chatType === 'chat' || chatType === 'channel';

  // body is null when the message is only a forward; the content then lives
  // in link.message. Such a message has no mid of its own: a stable synthetic
  // id keeps redelivery dedup working, and replies go out without a link.
  const messageBody = message.body ?? undefined;
  const rawText = messageBody?.text ?? '';
  const messageId =
    messageBody?.mid ??
    `link_${chatIdStr}_${message.timestamp}_${message.link?.message?.mid ?? ''}`;
  const isCallbackCommand = !commentPostId && message.__maxCallback === true;
  const isCommandMenuPress = isCallbackCommand && message.__maxCommandMenu === true;
  const attachments = messageBody?.attachments ?? [];
  const forward = readForwardedMessage(message.link);

  log?.debug?.(
    `[${account.accountId}] Processing message: mid=${messageId} chatId=${chatId} chatType=${chatType} senderId=${senderId} ${describeMaxLogText(account, rawText)} attachments=${attachments.length}`,
  );

  if (!hasMaxMessageContent(message, forward)) {
    // A message with no text and no attachments at all is what some clients
    // reportedly get in long polling for a voice message, and the webhook for
    // a forwarded large file: leave a trace.
    if (!attachments.length && !isCallbackCommand) {
      log?.info?.(
        `[${account.accountId}] Skipping empty message ${messageId}: no text, attachments or ${forward ? 'forwarded content' : 'forward'}`,
      );
    }
    return;
  }

  const trimmed = rawText.trim();
  return {
    senderId,
    contactSenderId:
      message.link?.type === 'forward' || message.sender?.is_bot ? undefined : senderId,
    senderName: formatSenderName(message.sender),
    senderUsername: message.sender?.username ?? undefined,
    chatId,
    chatIdStr,
    isGroup,
    timestamp: message.timestamp,
    messageId,
    bodyMid: messageBody?.mid,
    commentPostId,
    isCallbackCommand,
    isCommandMenuPress,
    rawText,
    // Never recognize commands in a quote, a forward or a transcript.
    slashCommand: trimmed.startsWith('/') ? trimmed : undefined,
    markup: messageBody?.markup,
    attachments,
    reply: message.link?.type === 'reply' ? message.link : undefined,
    forward,
  };
}
