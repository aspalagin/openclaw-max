/** Passive moderation notices. No agent turn, history mutation or reply to the source chat. */
import { admitMaxDmUser, admitMaxGroupChat } from '../access-policy.js';
import type { MaxUpdate } from '../api.js';
import { confirmedMaxMessageId } from '../delivery-confirmation.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import { resolveMaxEventMaxAgeMs } from '../webhook-queue.js';

const RIGHTS = [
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
];

function userId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

function mid(id: unknown): id is string {
  return typeof id === 'string' && /^(?:mid\.)?[A-Za-z0-9_-]{1,256}$/.test(id);
}

/** Use only IDs and fixed labels, never names, chat titles, bodies or arbitrary permission strings. */
function describeEvent(update: MaxUpdate, botId: number): string | undefined {
  switch (update.update_type) {
    case 'user_added':
    case 'user_removed': {
      const id = update.user?.user_id;
      const added = update.update_type === 'user_added';
      const actor = added ? update.inviter_id : update.admin_id;
      if (!userId(id) || id === botId || actor === botId) return;
      if (userId(actor)) return `${actor} ${added ? 'добавил' : 'удалил'} участника ${id}`;
      return `Участник ${id} ${added ? 'вступил' : 'вышел'}`;
    }
    case 'bot_admin_permissions_changed': {
      if (update.bot_id !== botId || typeof update.is_admin !== 'boolean') return;
      if (!update.is_admin) return 'Бот больше не администратор';
      const granted = update.permissions;
      if (!Array.isArray(granted)) return 'Бот — администратор, список прав не передан';
      const known = RIGHTS.filter((right) => granted.includes(right));
      if (known.length < granted.length) known.push('неизвестные права');
      return `Бот — администратор. Права: ${known.join(', ') || 'нет'}`;
    }
    case 'message_removed':
    case 'comment_removed': {
      if (!mid(update.message_id) || !userId(update.user_id) || update.user_id === botId) return;
      const what = update.update_type === 'comment_removed' ? 'комментарий' : 'сообщение';
      const removed = `${update.user_id} удалил ${what} ${update.message_id}`;
      if (update.update_type === 'message_removed') return removed;
      return mid(update.post_id) ? `${removed} под постом ${update.post_id}` : undefined;
    }
    case 'comment_edited': {
      const message = update.message;
      const post = message?.recipient?.post_id;
      const id = message?.body?.mid;
      if (message?.recipient?.chat_type !== 'channel' || !mid(post) || !mid(id)) return;
      const author = message.sender?.user_id;
      if (author === botId) return;
      return `Изменён комментарий ${id} под постом ${post}${userId(author) ? ` (автор ${author})` : ''}`;
    }
  }
}

export async function notifyMaxEvent(update: MaxUpdate, opts: MaxMonitorOptions): Promise<void> {
  const { account, botUserId, config, api, log } = opts;
  const notice = account.config.eventNotifications;
  if (
    !notice ||
    !userId(botUserId) ||
    !userId(notice.ownerUserId) ||
    notice.ownerUserId === botUserId
  )
    return;
  if (notice.types && !notice.types.some((type) => type === update.update_type)) return;
  const chatId =
    update.update_type === 'comment_edited' ? update.message?.recipient?.chat_id : update.chat_id;
  // Only unambiguous groups/channels. In particular message_removed has no chat_type.
  if (
    chatId == null ||
    !Number.isSafeInteger(chatId) ||
    chatId >= 0 ||
    !notice.chatIds.includes(chatId)
  )
    return;
  if (!admitMaxGroupChat(account, config, chatId).admitted) return;
  const source = opts.state?.chats[String(chatId)];
  if (source?.type === 'dialog' || source?.removedAt != null) return;
  const maxAge = resolveMaxEventMaxAgeMs(account.config.maxEventAgeMinutes);
  if (!Number.isSafeInteger(update.timestamp) || (maxAge && Date.now() - update.timestamp > maxAge))
    return;
  const detail = describeEvent(update, botUserId);
  if (
    !detail ||
    !(await admitMaxDmUser(account, notice.ownerUserId)).admitted ||
    opts.abortSignal.aborted
  )
    return;
  try {
    // user_id only: no chat lookup, fallback address, preview, or send on behalf of a user.
    const sent = await api.sendMessage(
      { text: `MAX · чат ${chatId}: ${detail}`, notify: account.config.notify },
      { user_id: notice.ownerUserId, disable_link_preview: true },
    );
    confirmedMaxMessageId(sent);
    opts.statusSink?.({ lastOutboundAt: Date.now() });
  } catch {
    // Do not replay an ambiguous POST or expose the response body/recipient.
    log?.warn(`[${account.accountId}] MAX ${update.update_type} owner notification not confirmed`);
  }
}
