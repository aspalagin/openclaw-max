import type { PluginRuntime } from 'openclaw/plugin-sdk/core';

import type { MaxMonitorOptions } from '../monitor-types.js';
import type { MaxInboundEvent } from './normalize.js';

/** A post-only reply has no chat address, keyboard or typing destination. */
export type MaxReplyTarget =
  | { kind: 'comment'; postId: string; replyToId?: string }
  | {
      kind: 'chat';
      chatId: string;
      typingChatId?: number;
      replyToId?: string;
      callbackId?: string;
      menuPress: boolean;
    };

export interface MaxInboundRoute {
  agentId: string;
  accountId: string;
  sessionKey: string;
  target: MaxReplyTarget;
}

function replyTarget(event: MaxInboundEvent): MaxReplyTarget {
  if (event.commentPostId) {
    return { kind: 'comment', postId: event.commentPostId, replyToId: event.bodyMid };
  }
  // Neither a synthetic forward id nor a callback id is a valid reply link.
  return {
    kind: 'chat',
    chatId: event.chatIdStr,
    typingChatId: event.chatId,
    replyToId: event.isCallbackCommand ? undefined : event.bodyMid?.replace(/_edited_\d+$/, ''),
    callbackId: event.isCallbackCommand ? event.messageId : undefined,
    menuPress: event.isCommandMenuPress,
  };
}

/** Resolve before the mention gate: configured patterns may be agent-specific. */
export function resolveMaxInboundRoute(
  event: MaxInboundEvent,
  { account, config }: MaxMonitorOptions,
  core: PluginRuntime,
): MaxInboundRoute {
  const { senderId, chatId, chatIdStr, isGroup, commentPostId } = event;
  // DM routing keys off the sender's user_id, not the dialog's chat_id: in MAX
  // the two differ, and bindings/allowFrom are expressed in user_id terms, so a
  // chat_id peer never matches. Groups keep chat_id — it is the group's own id.
  const routePeerId = isGroup ? chatIdStr : String(senderId ?? chatId);
  const route = core.channel.routing.resolveAgentRoute({
    cfg: config,
    channel: 'max',
    accountId: account.accountId,
    peer: {
      kind: isGroup ? 'group' : 'direct',
      id: routePeerId,
    },
  });

  // Core case-folds MAX session keys; post ids are opaque and case-sensitive.
  // The session discriminator is not an address: delivery always uses the
  // original MessageThreadId and the unchanged channel To/OriginatingTo.
  const sessionKey = commentPostId
    ? `${route.sessionKey}:post:${Buffer.from(commentPostId).toString('hex')}`
    : route.sessionKey;
  return {
    agentId: route.agentId,
    accountId: route.accountId,
    sessionKey,
    target: replyTarget(event),
  };
}
