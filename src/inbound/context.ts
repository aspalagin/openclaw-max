import { toInboundMediaFacts } from 'openclaw/plugin-sdk/channel-inbound';
import type { PluginRuntime } from 'openclaw/plugin-sdk/core';

import type { MaxMonitorOptions } from '../monitor-types.js';
import { readMaxSessionUpdatedAt } from '../sdk-compat.js';
import type { AdmittedMaxInbound } from './access.js';
import type { MaxInboundContent } from './attachments.js';
import { buildSupplementalContext } from './linked.js';
import type { MaxInboundRoute } from './routing.js';

function formatAgentBody(
  rawText: string,
  { attachmentText, forwardBlock }: MaxInboundContent,
): string {
  // Combine text and attachment descriptions for the agent; a forward follows
  // the sender's own text as a marked block.
  const ownBody = attachmentText
    ? [rawText.trim(), attachmentText].filter(Boolean).join('\n')
    : rawText;
  return forwardBlock ? [ownBody.trim(), forwardBlock].filter(Boolean).join('\n\n') : ownBody;
}

export type MaxInboundTurn = Awaited<ReturnType<typeof buildMaxInboundTurn>>;

/** Finalize once: command authorization, session metadata and dispatch share this context. */
export async function buildMaxInboundTurn(
  { event, wasMentioned, groupEntry }: AdmittedMaxInbound,
  content: MaxInboundContent,
  route: MaxInboundRoute,
  { config }: MaxMonitorOptions,
  core: PluginRuntime,
) {
  const {
    senderId,
    senderName,
    senderUsername,
    chatIdStr,
    isGroup,
    messageId,
    rawText,
    slashCommand,
    forward,
    reply,
    commentPostId,
  } = event;
  const { attachmentText, mediaInputs } = content;
  const { sessionKey } = route;
  const replyToId = reply?.message?.mid ?? undefined;
  const fromLabel = isGroup ? `chat:${chatIdStr}` : senderName || `user:${senderId}`;

  const storePath = core.channel.session.resolveStorePath(config.session?.store, {
    agentId: route.agentId,
  });
  const envelopeOptions = core.channel.reply.resolveEnvelopeFormatOptions(config);
  const previousTimestamp = await readMaxSessionUpdatedAt(core.channel.session, {
    storePath,
    sessionKey,
  });

  const bodyForAgent = formatAgentBody(rawText, content);
  const body = core.channel.reply.formatAgentEnvelope({
    channel: 'MAX',
    from: fromLabel,
    timestamp: event.timestamp,
    previousTimestamp,
    envelope: envelopeOptions,
    body: bodyForAgent,
  });

  const ctxPayload = core.channel.reply.finalizeInboundContext({
    Body: body,
    BodyForAgent: bodyForAgent,
    RawBody: rawText,
    // Forwarded text is someone else's words: never parse it as a command or
    // an inline directive, only the sender's own text.
    CommandBody: rawText || (forward ? '' : attachmentText),
    From: `max:${senderId}`,
    To: `max:${chatIdStr}`,
    SessionKey: sessionKey,
    ...(commentPostId ? { MessageThreadId: commentPostId, ChatId: chatIdStr } : {}),
    AccountId: route.accountId,
    ChatType: isGroup ? 'group' : 'direct',
    ConversationLabel: fromLabel,
    SenderName: senderName || undefined,
    SenderId: senderId != null ? String(senderId) : undefined,
    SenderUsername: senderUsername,
    WasMentioned: isGroup ? wasMentioned : undefined,
    GroupSystemPrompt: groupEntry?.systemPrompt?.trim() || undefined,
    Provider: 'max',
    Surface: 'max',
    MessageSid: messageId,
    MessageSidFull: messageId,
    ReplyToId: replyToId,
    ReplyToIdFull: replyToId,
    SupplementalContext: buildSupplementalContext(reply, replyToId, forward),
    OriginatingChannel: 'max',
    OriginatingTo: `max:${chatIdStr}`,
    // Media attachments (downloaded to local paths) as ordered media facts
    media: mediaInputs.length ? toInboundMediaFacts(mediaInputs) : undefined,
    // Text-slash command detection: treat /status, /models etc. as text commands
    // so OpenClaw routes them through handleCommands instead of silently dropping
    ...(slashCommand
      ? {
          CommandSource: 'text' as const,
          CommandTurn: {
            kind: 'text-slash' as const,
            source: 'text' as const,
            authorized: undefined, // let allowFrom resolve authorization
            body: slashCommand,
          },
        }
      : {}),
  });
  return {
    ctx: ctxPayload,
    storePath,
    sessionKey: ctxPayload.SessionKey ?? sessionKey,
    agentId: route.agentId,
    accountId: route.accountId,
    target: route.target,
    skills: groupEntry?.skills,
    slashCommand,
  };
}
