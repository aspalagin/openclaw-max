import type { MaxApi } from '../api.js';

/** Strip only the provider prefix, never the explicit user: discriminator. */
export function stripMaxPrefix(to: string): string {
  return to.startsWith('max:') ? to.slice(4) : to;
}

/** Send target: numeric chat id, or an explicit user id (user:<id> targets). */
export type MaxSendTarget = { chat_id: number } | { user_id: number };

/**
 * Resolve a target string into API send params.
 * Supported forms: "12345", "max:12345" (chat id), "user:12345" / "max:user:12345"
 * (user id).
 *
 * "@username" and max.ru links are rejected with an explicit error: the Bot API
 * schema has only GET /chats/{chatId} (numeric), and a link lookup answers
 * `chat.not.found` live. Address groups by chat_id (from bot_added), users by
 * "user:<id>".
 */
export function parseMaxTarget(to: string): MaxSendTarget {
  const normalized = stripMaxPrefix(to.trim());

  if (normalized.startsWith('user:')) {
    const userId = Number(normalized.slice(5));
    if (Number.isNaN(userId)) throw new Error(`Invalid MAX target: ${to}`);
    return { user_id: userId };
  }

  const chatId = Number(normalized);
  if (!Number.isNaN(chatId) && normalized !== '') {
    return { chat_id: chatId };
  }

  if (normalized.startsWith('@') || /(^|\/\/|www\.)max\.ru\//i.test(normalized)) {
    throw new Error(
      `MAX API does not resolve @username or chat links ("${to}"); ` +
        'use a numeric chat_id for chats and channels or user:<id> for users',
    );
  }

  throw new Error(`Invalid MAX target: ${to}`);
}

/** Retain the public async signature. Target resolution does not require a lookup. */
export async function resolveMaxTarget(_api: MaxApi, to: string): Promise<MaxSendTarget> {
  return parseMaxTarget(to);
}
