/**
 * MAX channel message actions adapter — implements message tool actions
 */

import { createActionGate } from 'openclaw/plugin-sdk/channel-actions';
import type { ChannelMessageActionAdapter } from 'openclaw/plugin-sdk/channel-contract';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import { readStringParam } from 'openclaw/plugin-sdk/param-readers';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import { listMaxAccountIds, resolveMaxAccount } from './accounts.js';
import { assertMaxActionInScope, currentMaxChatForAccount } from './action-scope.js';
import { assertCommentFields, resolveCommentPost } from './comments.js';
import {
  accessFields,
  adminActions,
  assertReadScope,
  maxChatId,
  readActions,
} from './outbound/access-params.js';
import { handleAdminAction } from './outbound/action-admin.js';
import { handleCommentAction } from './outbound/action-comments.js';
import { handleEditAction } from './outbound/action-edit.js';
import { MAX_MEDIA_TOOL_SCHEMA, assertMaxPresentationOptions } from './outbound/action-options.js';
import { mediaSourceParams, readTargetParam } from './outbound/action-params.js';
import { assertMaxActionEnabled, checkedDeliveryPin } from './outbound/action-policy.js';
import { handleForward, handleReadAction } from './outbound/action-read.js';
import { handleSendAction } from './outbound/action-send.js';
import { stripMaxPrefix } from './outbound/target.js';
import { deleteMaxMessage, pinMaxMessage, unpinMaxMessage } from './send.js';

const providerId = 'max';
function listEnabledAccounts(cfg: OpenClawConfig) {
  return listMaxAccountIds(cfg)
    .map((accountId) => resolveMaxAccount({ cfg, accountId }))
    .filter((account) => account.enabled && account.token);
}

const MAX_MESSAGE_ACTIONS = [
  'send',
  'edit',
  'delete',
  'sticker',
  'sendAttachment',
  'pin',
  'unpin',
] as const;

export const maxMessageActions: ChannelMessageActionAdapter = {
  describeMessageTool: ({ cfg, accountId, senderIsOwner }) => {
    const accounts = listEnabledAccounts(cfg);
    if (accounts.length === 0) {
      return null;
    }
    // channels.max.actions.<action>: false hides the action from the tool.
    const account = resolveMaxAccount({ cfg, accountId });
    const gate = createActionGate(account.config.actions);
    // Some hosts (2026.12.9) build a shared schema without a sender. Never
    // infer authority here: execution requires the trusted true bit separately.
    const admin =
      senderIsOwner !== false &&
      account.enabled &&
      !!account.token &&
      account.config.actions?.admin === true;
    const canForward = gate('forward') && gate('send') && gate('sendAttachment') && gate('read');
    const reads = gate('read')
      ? readActions.filter(
          (name) =>
            gate(name) &&
            (senderIsOwner !== false || (name !== 'member-info' && name !== 'role-info')),
        )
      : [];
    return {
      actions: [...MAX_MESSAGE_ACTIONS, ...reads, ...(admin ? adminActions : [])].filter((name) =>
        gate(name),
      ),
      schema: [
        {
          visibility: 'all-configured',
          properties: accessFields(reads, canForward, admin),
        },
      ],
      // presentation → inline keyboard + MAX markdown (presentation.ts);
      // delivery-pin → PUT /chats/{chatId}/pin on the sent message, only
      // while the pin action is on (it gates every pin).
      capabilities: gate('pin') ? ['presentation', 'delivery-pin'] : ['presentation'],
      schema: [MAX_MEDIA_TOOL_SCHEMA],
      mediaSourceParams: {
        send: mediaSourceParams,
        sendAttachment: mediaSourceParams,
        edit: mediaSourceParams,
      },
    };
  },

  // A send with a presentation is delivered by core itself (outbound adapter
  // sendPayload), never reaching handleAction: the action gate and scope are
  // checked here first, then core delivers the payload unchanged. Any other
  // send declines (null) and keeps the handleAction path, which checks them.
  prepareSendPayload: async ({ ctx, to, payload, replyToId, threadId }) => {
    if (ctx.params.maxForward != null) throw new Error('MAX forwards require sendAttachment');
    const account = resolveMaxAccount({ cfg: ctx.cfg, accountId: ctx.accountId });
    const postId = resolveCommentPost(ctx, account, to);
    if (threadId != null || postId) {
      if (threadId != null && threadId !== postId) throw new Error('MAX comment threadId mismatch');
      assertMaxActionEnabled(account, 'send');
      assertCommentFields(payload, ['text', 'replyToId']);
      if (
        payload.replyToId != null &&
        payload.replyToId !== (ctx.params.replyTo ?? ctx.reply?.replyToId)
      ) {
        throw new Error('MAX comment replyTo mismatch');
      }
      // Decline core presentation delivery: handleAction validates scope and sends
      // to the post, including an implicit currentThreadTs not known to core.
      return null;
    }
    if (!payload.presentation) return null;
    assertMaxPresentationOptions(ctx.params);
    assertMaxActionEnabled(account, 'send');
    checkedDeliveryPin(account, payload.delivery);
    await assertMaxActionInScope(ctx, account, { to, replyTo: replyToId });
    return payload;
  },

  extractToolSend: ({ args }: { args: Record<string, unknown> }) => {
    // Extract routing info for ALL actions (send, edit, delete, sticker)
    // Core uses extractToolSend for routing all message tool actions to plugin
    let to = readTargetParam(args, false);
    if (!to) {
      // For edit/delete, target may not be present — use a placeholder
      // so core still routes to this plugin's handleAction
      to = typeof args.messageId === 'string' ? '__message_action__' : undefined;
    }
    if (!to) {
      return null;
    }
    // Strip provider prefix (e.g. "max:123456789" → "123456789")
    to = stripMaxPrefix(to);
    const accountId = typeof args.accountId === 'string' ? args.accountId.trim() : undefined;
    return {
      to,
      accountId,
      ...(typeof args.threadId === 'string' ? { threadId: args.threadId } : {}),
    };
  },

  handleAction: async (ctx) => {
    const { action, params, cfg, accountId } = ctx;
    const account = resolveMaxAccount({
      cfg,
      accountId,
    });
    if (!account.token) {
      throw new Error('MAX bot token not configured');
    }
    if (!account.enabled) throw new Error('MAX account is disabled');
    assertMaxActionEnabled(account, action);
    if (
      (params.maxForward != null || !['send', 'sendAttachment', 'edit'].includes(action)) &&
      Object.keys(MAX_MEDIA_TOOL_SCHEMA.properties).some((key) => params[key] != null)
    )
      throw new Error('Unsupported MAX media options for this action');

    const target = readTargetParam(params, false);
    if (params.maxForward != null && action !== 'sendAttachment')
      throw new Error('MAX forwards require sendAttachment');
    const postId = resolveCommentPost(ctx, account, target);
    if (postId) {
      const to = target ?? currentMaxChatForAccount(ctx, account);
      if (!to) throw new Error('MAX comments require a target channel');
      if (action === 'read') assertReadScope(ctx, account, maxChatId(to), postId);
      return handleCommentAction(ctx, account, postId, to);
    }
    const requireTarget = () => stripMaxPrefix(target ?? readTargetParam(params)!);
    if (readActions.some((name) => name === action)) {
      return handleReadAction(
        ctx,
        account,
        target ?? currentMaxChatForAccount(ctx, account) ?? requireTarget(),
      );
    }
    if (adminActions.some((name) => name === action))
      return handleAdminAction(ctx, account, requireTarget());
    if (params.maxForward != null) return handleForward(ctx, account, requireTarget());
    if (action === 'send' || action === 'sticker' || action === 'sendAttachment') {
      return handleSendAction(ctx, account, requireTarget());
    }

    if (action === 'edit') return handleEditAction(ctx, account);

    if (action === 'delete') {
      const messageId = readStringParam(params, 'messageId', { required: true });
      await assertMaxActionInScope(ctx, account, { messageId });
      await deleteMaxMessage(messageId, {
        token: account.token,
      });
      return jsonResult({ ok: true, messageId });
    }

    if (action === 'pin') {
      const to = requireTarget();
      const messageId = readStringParam(params, 'messageId', { required: true });
      await assertMaxActionInScope(ctx, account, { to });
      const notifyParam = params.notify;
      const pinned = await pinMaxMessage(to, messageId, {
        token: account.token,
        pinNotify: typeof notifyParam === 'boolean' ? notifyParam : undefined,
      });
      if (!pinned.pinned) {
        return jsonResult({ ok: true, to, messageId, pinned: false, reason: pinned.reason });
      }
      return jsonResult({ ok: true, to, messageId, pinned: true });
    }

    if (action === 'unpin') {
      const to = requireTarget();
      await assertMaxActionInScope(ctx, account, { to });
      await unpinMaxMessage(to, { token: account.token });
      return jsonResult({ ok: true, to, pinned: false });
    }

    throw new Error(`Action ${action} is not supported for provider ${providerId}.`);
  },
};
