import { ToolAuthorizationError } from 'openclaw/plugin-sdk/channel-actions';
import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { MaxApi, MaxApiError, MaxApiResultError } from '../api.js';
import { confirmedMaxMessageId } from '../delivery-confirmation.js';
import type { MaxChatMember, MaxMessage } from '../types.js';
import { assertReadScope, forward, maxChatId, memberIds, views } from './access-params.js';
import { mediaSourceParams } from './action-params.js';
import { assertMaxActionEnabled } from './action-policy.js';
import { resolveMaxSendFlags } from './body.js';

function numberParam(value: unknown, name: string) {
  if (value == null) return undefined;
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    !/^\d+$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error(`MAX ${name} requires a non-negative integer`);
  }
  return Number(value);
}

function count(value: unknown) {
  const n = numberParam(value, 'limit') ?? 20;
  if (n < 1 || n > 100) throw new Error('MAX limit must be 1–100');
  return n;
}

function member({ user_id, is_bot, is_owner, is_admin, permissions }: MaxChatMember) {
  return { user_id, is_bot, is_owner, is_admin, permissions };
}

/** Never include linked messages, sender profiles, markup, attachment tokens
 * or signed media URLs in tool output. */
function messageSummary(message: MaxMessage) {
  const { body, timestamp, stat, url } = message;
  return {
    messageId: body?.mid,
    timestamp,
    senderId: message.sender?.user_id,
    text: body?.text,
    attachments: body?.attachments?.map((a) => a.type),
    ...(stat?.views != null && { stat: { views: stat.views } }),
    ...(url && /^https:\/\/(?:[\w-]+\.)?max\.ru\/[^?#\s]+$/i.test(url) && { url }),
  };
}

function checkMessage(message: MaxMessage, chatId: number, mid?: string) {
  if (
    message?.recipient?.chat_id !== chatId ||
    message.recipient.post_id != null ||
    (mid && message.body?.mid !== mid)
  ) {
    throw new ToolAuthorizationError('MAX message unavailable in this chat');
  }
}

async function getSource(api: MaxApi, chatId: number, mid: unknown) {
  if (typeof mid !== 'string' || !/^(?:mid\.)?[A-Za-z0-9_-]+$/.test(mid))
    throw new Error('MAX requires a valid messageId');
  // Inaccessible, missing and foreign mids give the same answer.
  const message = await api.getMessageById(mid).catch((err) => {
    if (
      !(err instanceof MaxApiError || err instanceof MaxApiResultError) ||
      err.status === 429 ||
      err.status >= 500
    )
      throw err;
    throw new ToolAuthorizationError('MAX message unavailable in this chat');
  });
  checkMessage(message, chatId, mid);
  return message;
}

export async function handleReadAction(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  to: string,
) {
  const { params } = ctx;
  const chatId = maxChatId(to);
  assertMaxActionEnabled(account, 'read');
  assertReadScope(ctx, account, chatId);
  let action = ctx.action;
  if (params.maxView != null) {
    if (
      action !== 'read' ||
      typeof params.maxView !== 'string' ||
      !Object.hasOwn(views, params.maxView)
    )
      throw new Error('Invalid MAX read view');
    action = views[params.maxView as keyof typeof views];
    assertMaxActionEnabled(account, action);
  }
  const api = new MaxApi({ token: account.token, dispatch: ctx });
  const mid = params.messageId ?? params.message_id;
  if (
    action !== 'member-info' &&
    (params.userId != null || params.maxUserIds != null || params.pageToken != null)
  )
    throw new Error('MAX user IDs and pageToken require a members lookup');
  if (action !== 'read' && (params.before != null || params.after != null))
    throw new Error('MAX before/after require message history');
  if (
    params.messageId != null &&
    params.message_id != null &&
    params.messageId !== params.message_id
  )
    throw new Error('Conflicting MAX message IDs');
  if (action !== 'read' && mid != null)
    throw new Error('MAX messageId requires read without a view');
  if (action === 'read') {
    if (mid != null) {
      if (params.limit != null || params.before != null || params.after != null)
        throw new Error('MAX messageId cannot be paginated');
      return jsonResult({ message: messageSummary(await getSource(api, chatId, mid)) });
    }
    const before = numberParam(params.before, 'before');
    const after = numberParam(params.after, 'after');
    if (after != null && before != null && after >= before)
      throw new Error('MAX after must be earlier than before');
    const limit = count(params.limit);
    const { messages } = await api.getMessages(chatId, { before, after, count: limit });
    for (const msg of messages) checkMessage(msg, chatId);
    return jsonResult({
      messages: messages.map(messageSummary),
      nextBefore: messages.length === limit ? String(messages.at(-1)!.timestamp) : null,
    });
  }
  if (action === 'list-pins') {
    const { message } = await api.getPinnedMessage(chatId);
    if (message) checkMessage(message, chatId);
    return jsonResult({ message: message ? messageSummary(message) : null });
  }
  if (action === 'channel-info') {
    const chat = await api.getChat(chatId);
    if (chat?.chat_id !== chatId) throw new Error('MAX chat mismatch');
    const {
      chat_id,
      type,
      status,
      title,
      description,
      participants_count,
      messages_count,
      is_public,
    } = chat;
    return jsonResult({
      chat_id,
      type,
      status,
      title,
      description,
      participants_count,
      messages_count,
      is_public,
    });
  }
  if (action === 'permissions')
    return jsonResult({ membership: member(await api.getMembership(chatId)) });
  if (ctx.senderIsOwner !== true || chatId >= 0)
    throw new ToolAuthorizationError('MAX member lists require the owner and a group/channel');
  const ids =
    params.userId != null || params.maxUserIds != null ? memberIds(params, true) : undefined;
  if ((ids || action === 'role-info') && (params.limit != null || params.pageToken != null)) {
    throw new Error('MAX member IDs, pagination and admin listing are mutually exclusive');
  }
  const page =
    action === 'role-info'
      ? await api.getAdmins(chatId)
      : await api.getMembers(
          chatId,
          ids
            ? { user_ids: ids }
            : { count: count(params.limit), marker: numberParam(params.pageToken, 'pageToken') },
        );
  if (ids && page.members.some((item) => !ids.includes(item.user_id)))
    throw new Error('MAX member ID mismatch');
  if (page.marker != null && !Number.isSafeInteger(page.marker))
    throw new Error('Unsafe MAX page marker');
  return jsonResult({
    members: page.members.map(member),
    nextPageToken: page.marker == null ? null : String(page.marker),
  });
}

/** Use the native link, not a quoted copy. Never fall back from chat_id to
 * user_id: those address different dialogs. */
export async function handleForward(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  to: string,
) {
  for (const name of ['read', 'send', 'sendAttachment', 'forward'])
    assertMaxActionEnabled(account, name);
  const { params } = ctx;
  const parsed = forward.safeParse(params.maxForward);
  if (ctx.action !== 'sendAttachment' || !parsed.success)
    throw new Error('MAX sendAttachment requires maxForward {fromChatId, messageId}');
  for (const key of [
    'replyTo',
    'message',
    'caption',
    ...mediaSourceParams,
    'mediaUrl',
    'buffer',
    'attachments',
    'stickerId',
    'buttons',
    'maxButtons',
    'maxShareUrl',
    'maxFormat',
    'location',
    'latitude',
    'longitude',
    'contactName',
    'presentation',
    'delivery',
    'pin',
    'type',
    'messageId',
  ]) {
    const value = params[key];
    if (value != null && value !== false && !(Array.isArray(value) && !value.length))
      throw new Error(`MAX forward does not support ${key}`);
  }
  const source = maxChatId(parsed.data.fromChatId);
  const dest = maxChatId(to);
  assertReadScope(ctx, account, source);
  if (source !== dest && ctx.senderIsOwner !== true)
    throw new ToolAuthorizationError('MAX cross-chat forwards require the owner');
  if (ctx.dryRun || params.dryRun === true) return jsonResult({ dryRun: true });
  const api = new MaxApi({ token: account.token, dispatch: ctx });
  const mid = parsed.data.messageId;
  const message = await getSource(api, source, mid);
  if (message.body?.attachments?.some((item) => item.type === 'sticker'))
    assertMaxActionEnabled(account, 'sticker');
  const { notify } = resolveMaxSendFlags(account.config, {
    silent: typeof params.silent === 'boolean' ? params.silent : undefined,
  });
  const channel = notify === false && (await api.getChat(dest)).type === 'channel';
  const result = await api.sendMessage(
    { link: { type: 'forward', mid }, notify: channel ? undefined : notify },
    { chat_id: dest },
  );
  return jsonResult({ ok: true, to, messageId: confirmedMaxMessageId(result) });
}
