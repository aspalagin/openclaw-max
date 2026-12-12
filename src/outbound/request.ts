import { resolveMaxAccount } from '../accounts.js';
import { type MaxApi, type MaxNewMessageBody, type MaxSendResult } from '../api.js';
import { confirmedMaxMessageId } from '../delivery-confirmation.js';
import type { MaxSendOptions } from './body.js';
import { isChatNotFound } from './refusals.js';
import { type MaxSendTarget, resolveMaxTarget } from './target.js';

/**
 * Resolve a token from options or config.
 */
export function resolveToken(opts: MaxSendOptions): string {
  if (opts.token) return opts.token;
  if (opts.cfg) {
    const account = resolveMaxAccount({ cfg: opts.cfg, accountId: opts.accountId });
    if (account.token) return account.token;
  }
  throw new Error('MAX bot token not available');
}

function buildSendParams(
  target: MaxSendTarget,
  opts: MaxSendOptions,
): { chat_id?: number; user_id?: number; disable_link_preview?: boolean } {
  const params: { chat_id?: number; user_id?: number; disable_link_preview?: boolean } = {
    ...target,
  };
  if (opts.disableLinkPreview) {
    params.disable_link_preview = true;
  }
  return params;
}

export type MaxSendOutcome = { messageId: string; raw: MaxSendResult };

/**
 * The one POST /messages path of every send* helper: resolve the target, build
 * the body (after the target, so a bad target fails before any upload), send —
 * the per-chat limiter lives in MaxApi.sendMessage — through the caller's retry
 * policy, and report the sent mid. typing_on is not sent here: the inbound
 * pipeline keeps it up for the agent turn.
 */
export async function sendWithBody(params: {
  api: MaxApi;
  to: string;
  opts: MaxSendOptions;
  body: MaxNewMessageBody | (() => Promise<MaxNewMessageBody>);
  retry?: (send: () => Promise<MaxSendResult>) => Promise<MaxSendResult>;
}): Promise<MaxSendOutcome> {
  const { api, to, opts, retry } = params;
  opts.dispatch?.signal?.throwIfAborted();
  const target = await resolveMaxTarget(api, to);
  let body = typeof params.body === 'function' ? await params.body() : params.body;
  // MAX channels publish only with notifications (POST /messages: notify must
  // be true or absent for a channel), so a silent send into a channel notifies.
  if (body.notify === false && 'chat_id' in target && (await isMaxChannel(api, target.chat_id))) {
    body = { ...body, notify: undefined };
  }
  const sendTo = (to: MaxSendTarget) => {
    const sendParams = buildSendParams(to, opts);
    const send = () => api.sendMessage(body, sendParams);
    return retry ? retry(send) : send();
  };
  let result: MaxSendResult;
  try {
    result = await sendTo(target);
  } catch (err) {
    // A bare positive number is ambiguous: agents often pass a user id where
    // a chat id is expected (the directory hands out user ids of DM peers).
    // MAX rejected the send outright, so nothing was delivered and one retry
    // as user_id cannot duplicate.
    if (!('chat_id' in target) || target.chat_id <= 0 || !isChatNotFound(err)) throw err;
    result = await sendTo({ user_id: target.chat_id });
  }
  return {
    messageId: confirmedMaxMessageId(result),
    raw: result,
  };
}

/** Chat id → is a channel. A chat never changes its type, so this is never invalidated. */
const channelChats = new Map<number, boolean>();

/**
 * Whether chat_id names a MAX channel (GET /chats/{chatId}, cached). A chat
 * the bot does not know is not a channel (the send falls back to user_id);
 * after any other lookup failure assume a channel: a notified post is better
 * than a send MAX rejects.
 */
async function isMaxChannel(api: MaxApi, chatId: number): Promise<boolean> {
  const cached = channelChats.get(chatId);
  if (cached !== undefined) return cached;
  let isChannel: boolean;
  try {
    isChannel = (await api.getChat(chatId)).type === 'channel';
  } catch (err) {
    if (!isChatNotFound(err)) return true;
    isChannel = false;
  }
  if (channelChats.size >= 1000) channelChats.clear();
  channelChats.set(chatId, isChannel);
  return isChannel;
}
