import type { ChannelMessageActionContext } from 'openclaw/plugin-sdk/channel-contract';
import { readStringParam } from 'openclaw/plugin-sdk/param-readers';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';

import type { ResolvedMaxAccount } from '../accounts.js';
import { assertCommentAuthorInScope, assertMaxActionInScope } from '../action-scope.js';
import { MaxApi } from '../api.js';
import {
  assertCommentFields,
  assertCommentPost,
  commentMid,
  commentText,
  sendTextComment,
} from '../comments.js';
import { readMaxFormat } from './action-options.js';

const COMMENT_ROUTE_FIELDS = [
  'action',
  'channel',
  'accountId',
  'to',
  'target',
  'chatId',
  'channelId',
  'threadId',
  'topLevel',
  'dryRun',
  'bestEffort',
  // SDK routing/operation metadata, never forwarded to MAX.
  'idempotencyKey',
  '__agentId',
  '__sessionKey',
];

export async function handleCommentAction(
  ctx: ChannelMessageActionContext,
  account: ResolvedMaxAccount,
  postId: string,
  to: string,
) {
  const { action, params } = ctx;
  if (action !== 'read' && action !== 'send' && action !== 'edit' && action !== 'delete') {
    throw new Error(`MAX comments do not support action ${action}`);
  }
  const isMutation = action === 'edit' || action === 'delete';
  if (
    params.maxButtons != null ||
    params.maxShareUrl != null ||
    (action === 'edit' && params.attachments != null)
  )
    throw new Error('MAX comments support text only');
  assertCommentFields(params, [
    ...COMMENT_ROUTE_FIELDS,
    ...(action === 'read' || isMutation ? ['messageId'] : []),
    ...(action === 'read' && params.messageId == null ? ['limit'] : []),
    ...(action === 'send' || action === 'edit' ? ['message', 'maxFormat'] : []),
    ...(action === 'send' ? ['replyTo'] : []),
  ]);
  const format = readMaxFormat(params);
  const commentId =
    isMutation || params.messageId != null ? commentMid(params.messageId) : undefined;
  await assertMaxActionInScope(ctx, account, { to });
  const api = new MaxApi({ token: account.token, dispatch: ctx });
  await assertCommentPost(api, to, postId);
  if (isMutation && commentId)
    await assertCommentAuthorInScope(ctx, account, api, to, postId, commentId);
  if (action === 'read') {
    if (commentId) return jsonResult({ message: await api.getCommentById(postId, commentId) });
    const count = params.limit == null ? undefined : Number(params.limit);
    if (count != null && (!Number.isInteger(count) || count < 1 || count > 100))
      throw new Error('MAX comment limit must be 1–100');
    return jsonResult(await api.getComments(postId, { count }));
  }
  const text =
    action === 'delete'
      ? ''
      : readStringParam(params, 'message', { required: true, trim: format !== 'html' });
  if (action === 'send') {
    const replyTo = params.replyTo == null ? ctx.reply?.replyToId : commentMid(params.replyTo);
    const messageId = await sendTextComment(api, account, postId, text, replyTo, format);
    return jsonResult({ ok: true, to, threadId: postId, messageId });
  }
  ctx.assertDirectAdapterHandoff?.();
  const result =
    action === 'delete'
      ? await api.deleteComment(postId, commentId!)
      : await api.editComment(postId, commentId!, commentText(account, text, format));
  if (!result.success) throw new Error(result.message || `MAX comment ${action} failed`);
  return jsonResult({ ok: true, to, threadId: postId, messageId: commentId });
}
