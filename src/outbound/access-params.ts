import { ToolAuthorizationError } from 'openclaw/plugin-sdk/channel-actions';
import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { normalizeAccountId } from 'openclaw/plugin-sdk/core';
import { z } from 'zod';

import { listMaxAccountIds, type ResolvedMaxAccount } from '../accounts.js';
import { currentMaxChatForAccount } from '../action-scope.js';
import { stripMaxPrefix } from './target.js';

export const adminActions = [
  'channel-edit',
  'addParticipant',
  'removeParticipant',
  'role-add',
  'role-remove',
  'leaveGroup',
] as const;
export const readActions = [
  'read',
  'list-pins',
  'permissions',
  'channel-info',
  'member-info',
  'role-info',
] as const;

const userId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .refine((id) => Number.isSafeInteger(Number(id)));
const userIds = z
  .array(userId)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);
export const permissions = z
  .array(
    z.enum([
      'read_all_messages',
      'add_remove_members',
      'add_admins',
      'change_chat_info',
      'pin_message',
      'edit_link',
      'write',
      'edit',
      'delete',
      'can_call',
      'view_stats',
    ]),
  )
  .min(1)
  .refine((items) => new Set(items).size === items.length);
export const patch = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(16000).optional(),
    iconToken: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes('://'))
      .optional(),
    notify: z.boolean().optional(),
  })
  .refine((p) => p.title != null || p.description != null || p.iconToken != null);
export const forward = z.strictObject({
  fromChatId: z.string().regex(/^-?[1-9]\d*$/),
  messageId: z.string().regex(/^(?:mid\.)?[A-Za-z0-9_-]+$/),
});
export const views = { chat: 'channel-info', members: 'member-info', admins: 'role-info' } as const;

// describeMessageTool merges these as optional JSON Schema properties into the
// SDK's action-scoped `message` schema. Validate again at the adapter boundary.
function field(schema: z.ZodType, description: string) {
  const json = z.toJSONSchema(schema, { target: 'draft-7' });
  delete json.$schema;
  return { ...json, description };
}
const maxUserIds = field(
  userIds,
  'MAX member lookup or addParticipant: 1–100 distinct user IDs as strings.',
);
const maxView = field(
  z.string(),
  'MAX read: chat info, members (userId/maxUserIds or pageToken + limit), or admins. Omit for history (before/after Unix ms) or one messageId.',
);
const forwardFields = {
  maxForward: field(
    forward,
    'MAX sendAttachment: forward one message natively from this chat. No reply, text or media.',
  ),
};
const adminFields = {
  maxUserIds,
  maxPatch: field(
    patch,
    'MAX channel-edit: title, description (empty clears), existing image iconToken and optional notify.',
  ),
  maxPermissions: field(
    permissions,
    'MAX role-add: complete replacement permissions for userId. role-add/remove use channelId instead of target.',
  ),
  maxBlock: field(z.boolean(), 'MAX removeParticipant: also block rejoining via link.'),
  maxConfirm: field(
    z.string(),
    'MAX owner only. Omit to preview. Ask the owner to confirm this exact change before repeating with the returned maxConfirm.',
  ),
};

export function accessFields(reads: readonly string[], canForward: boolean, admin: boolean) {
  const allowed = Object.entries(views)
    .filter(([, action]) => reads.includes(action))
    .map(([view]) => view);
  return {
    ...(allowed.length > 0 && { maxView: { ...maxView, enum: allowed } }),
    ...(reads.includes('member-info') && { maxUserIds }),
    ...(canForward && forwardFields),
    ...(admin && adminFields),
  };
}

export function memberIds(params: Record<string, unknown>, many = false) {
  if (params.maxUserIds != null && (!many || params.userId != null))
    throw new Error('MAX expects one userId or a supported maxUserIds list');
  const ids = userIds.safeParse(params.maxUserIds ?? [params.userId]);
  if (!ids.success) throw new Error('MAX requires 1–100 distinct positive user IDs');
  return ids.data.map(Number);
}

export function maxChatId(target: string): number {
  const id = stripMaxPrefix(target);
  if (!/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    throw new Error('MAX requires a numeric chat ID (not a user ID)');
  return Number(id);
}

export function assertOriginAccount(ctx: ChannelMessageActionContext, account: ResolvedMaxAccount) {
  const origin = ctx.requesterAccountId?.trim();
  const tool = ctx.toolContext;
  if (tool?.currentChannelProvider && tool.currentChannelProvider !== 'max') return;
  if (
    origin
      ? normalizeAccountId(origin) !== account.accountId
      : tool && listMaxAccountIds(ctx.cfg).length !== 1
  ) {
    throw new ToolAuthorizationError('MAX refused: different or ambiguous originating account');
  }
}

/** A write allowlist (even actionScope=off) is never permission to disclose
 * history. Only direct operator calls without an active chat can name another
 * source. A comment turn cannot silently fall back to channel history. */
export function assertReadScope(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  chatId: number,
  postId?: string,
) {
  const thread = ctx.toolContext?.currentThreadTs;
  if (thread && thread !== postId)
    throw new ToolAuthorizationError(
      'MAX read requires a channel post threadId matching the current thread',
    );
  assertOriginAccount(ctx, account);
  if (
    ctx.senderIsOwner === true &&
    !ctx.toolContext?.currentChannelId &&
    !ctx.toolContext?.currentMessagingTarget &&
    (ctx.conversationReadOrigin === 'direct-operator' || (postId && !ctx.conversationReadOrigin))
  )
    return;
  if (currentMaxChatForAccount(ctx, account) !== String(chatId)) {
    throw new ToolAuthorizationError('MAX read refused: outside the current chat or account');
  }
}
