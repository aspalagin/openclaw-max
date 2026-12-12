import { createHmac } from 'node:crypto';

import { ToolAuthorizationError } from 'openclaw/plugin-sdk/channel-actions';
import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { MaxApi } from '../api.js';
import type { MaxChat, MaxModifyMembersResult } from '../types.js';
import { assertOriginAccount, maxChatId, memberIds, patch, permissions } from './access-params.js';

function plan(ctx: ChannelMessageActionContext, api: MaxApi, chatId: number) {
  const { action, params } = ctx;
  if (
    (action !== 'channel-edit' && params.maxPatch != null) ||
    (action !== 'role-add' && params.maxPermissions != null) ||
    (action !== 'removeParticipant' && params.maxBlock != null) ||
    (action !== 'addParticipant' && params.maxUserIds != null) ||
    ((action === 'channel-edit' || action === 'leaveGroup') && params.userId != null)
  )
    throw new Error('Unexpected MAX administration arguments');
  switch (action) {
    case 'channel-edit': {
      const parsed = patch.safeParse(params.maxPatch);
      if (!parsed.success)
        throw new Error(
          'MAX maxPatch requires title (1–200), description (≤16000) or an existing image iconToken',
        );
      const { iconToken, ...fields } = parsed.data;
      const changes = { ...fields, ...(iconToken && { icon: { token: iconToken } }) };
      return { changes, apply: () => api.patchChat(chatId, changes) };
    }
    case 'addParticipant': {
      const ids = memberIds(params, true);
      return { changes: { user_ids: ids }, apply: () => api.addMembers(chatId, ids) };
    }
    case 'removeParticipant': {
      const [id] = memberIds(params);
      const block = params.maxBlock ?? false;
      if (typeof block !== 'boolean') throw new Error('MAX maxBlock must be boolean');
      return { changes: { user_id: id, block }, apply: () => api.removeMember(chatId, id, block) };
    }
    case 'role-add': {
      const [id] = memberIds(params);
      const rights = permissions.safeParse(params.maxPermissions);
      if (!rights.success)
        throw new Error(
          'MAX role-add requires explicit, distinct maxPermissions (replaces all rights)',
        );
      return {
        changes: { user_id: id, permissions: rights.data },
        apply: () => api.setAdmin(chatId, id, rights.data),
      };
    }
    case 'role-remove': {
      const [id] = memberIds(params);
      return { changes: { user_id: id }, apply: () => api.removeAdmin(chatId, id) };
    }
    case 'leaveGroup':
      return { changes: {}, apply: () => api.leaveChat(chatId) };
    default:
      throw new Error('Unsupported MAX administration action');
  }
}

export async function handleAdminAction(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  to: string,
) {
  if (ctx.senderIsOwner !== true || account.config.actions?.admin !== true) {
    throw new ToolAuthorizationError(
      'MAX administration requires the owner and actions.admin=true for this bot',
    );
  }
  assertOriginAccount(ctx, account);
  const chatId = maxChatId(to);
  if (chatId >= 0) throw new Error('MAX administration requires a group/channel chat ID');
  const api = new MaxApi({ token: account.token, dispatch: ctx, retryAttempts: 0 });
  const { changes, apply } = plan(ctx, api, chatId);
  const operation = { action: ctx.action, accountId: account.accountId, chatId };
  // Stateless preview/confirm. This binds the reviewed operation to the exact
  // bot and payload, not authority: the trusted owner bit is mandatory on BOTH calls.
  const maxConfirm = createHmac('sha256', account.token)
    .update(JSON.stringify([operation, changes]))
    .digest('hex')
    .slice(0, 24);
  if (ctx.params.maxConfirm == null || ctx.dryRun || ctx.params.dryRun === true) {
    const preview = 'icon' in changes ? { ...changes, icon: true } : changes;
    return jsonResult({
      ...operation,
      changes: preview,
      applied: false,
      confirmationRequired: true,
      maxConfirm,
    });
  }
  if (ctx.params.maxConfirm !== maxConfirm)
    throw new ToolAuthorizationError(
      'MAX confirmation does not match this operation; preview again',
    );
  const result: MaxChat | MaxModifyMembersResult = await apply();
  if (ctx.action === 'channel-edit') {
    if (!result || !('chat_id' in result) || result.chat_id !== chatId)
      throw new Error('MAX chat update unconfirmed; verify before retrying');
  } else {
    if (!result || !('success' in result) || result.success !== true)
      throw new Error('MAX operation unconfirmed; verify before retrying');
    if (ctx.action === 'addParticipant') {
      const failed = [
        ...new Set([
          ...(result.failed_user_ids ?? []),
          ...(result.failed_user_details ?? []).flatMap((item) => item.user_ids),
        ]),
      ];
      if (failed.length)
        return jsonResult({
          ...operation,
          ok: false,
          outcome: 'partial',
          failedUserIds: memberIds(ctx.params, true).filter((id) => failed.includes(id)),
          error: 'MAX did not add all requested users; verify membership before retrying',
        });
    }
  }
  return jsonResult({ ...operation, ok: true, applied: true });
}
