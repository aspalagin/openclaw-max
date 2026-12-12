import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type MaxAccountConfig, readMaxAccount } from './accounts.js';
import type { MaxApi, MaxUpdate } from './api.js';
import { MaxConfigSchema } from './config-schema.js';
import { dispatchUpdate } from './dispatch.js';
import {
  MAX_SUBSCRIBED_UPDATE_TYPES,
  MAX_WEBHOOK_UPDATE_TYPES,
  type MaxMonitorOptions,
} from './monitor-types.js';
import { setMaxRuntime } from './runtime.js';
import type { MaxStateStore } from './state.js';

const notices = { ownerUserId: 7, chatIds: [-12] };
const user = { user_id: 14, first_name: 'PRIVATE', is_bot: false };
const base = { timestamp: Date.now(), chat_id: -12 };
const join: MaxUpdate = { ...base, update_type: 'user_added', user, inviter_id: null };
const edit: MaxUpdate = {
  update_type: 'comment_edited',
  timestamp: base.timestamp,
  message: {
    sender: user,
    timestamp: base.timestamp,
    recipient: { chat_id: -12, chat_type: 'channel', post_id: 'mid.post' },
    body: { mid: 'mid.comment', text: 'PRIVATE' },
  },
};
const admin: MaxUpdate = {
  ...base,
  update_type: 'bot_admin_permissions_changed',
  user_id: 15,
  bot_id: 3,
  is_admin: true,
  permissions: ['write', 'PRIVATE'],
};
const deletion: MaxUpdate = {
  ...base,
  update_type: 'message_removed',
  message_id: 'mid.deleted',
  user_id: 15,
};
const cases: [MaxUpdate, string][] = [
  [join, 'Участник 14 вступил'],
  [{ ...join, inviter_id: 15 }, '15 добавил участника 14'],
  [{ ...join, update_type: 'user_removed', admin_id: null }, 'Участник 14 вышел'],
  [{ ...join, update_type: 'user_removed', admin_id: 15 }, '15 удалил участника 14'],
  [admin, 'Права: write'],
  [{ ...admin, is_admin: false }, 'Бот больше не администратор'],
  [deletion, '15 удалил сообщение mid.deleted'],
  [
    { ...deletion, update_type: 'comment_removed', post_id: 'mid.post' },
    '15 удалил комментарий mid.deleted под постом mid.post',
  ],
  [edit, 'Изменён комментарий mid.comment под постом mid.post (автор 14)'],
];

function monitor(config: MaxAccountConfig = {}) {
  const sendMessage = vi.fn().mockResolvedValue({ message: { body: { mid: 'mid.sent' } } });
  const warn = vi.fn();
  const statusSink = vi.fn();
  const opts: MaxMonitorOptions = {
    api: { sendMessage } as unknown as MaxApi,
    botUserId: 3,
    abortSignal: new AbortController().signal,
    config: {},
    log: { warn, info: vi.fn(), error: vi.fn() },
    statusSink,
    account: {
      accountId: 'default',
      tokenSource: 'config',
      token: 'test-token',
      enabled: true,
      config: {
        eventNotifications: notices,
        groups: { '-12': {} },
        notify: false,
        dmPolicy: 'allowlist',
        allowFrom: [7],
        ...config,
      },
    },
  };
  return { opts, sendMessage, warn, statusSink };
}

beforeEach(() => {
  // No agent, pairing writes, or transport beyond the private notification POST.
  setMaxRuntime({ channel: { pairing: { readAllowFromStore: vi.fn(async () => []) } } } as never);
});

describe('MAX passive events', () => {
  it('requests all polling events and webhook-only rights changes', () => {
    expect(MAX_SUBSCRIBED_UPDATE_TYPES).toHaveLength(18);
    expect(MAX_WEBHOOK_UPDATE_TYPES).toHaveLength(19);
    for (const list of [MAX_SUBSCRIBED_UPDATE_TYPES, MAX_WEBHOOK_UPDATE_TYPES]) {
      expect(list).toEqual(
        expect.arrayContaining(['user_added', 'user_removed', 'dialog_muted', 'dialog_unmuted']),
      );
    }
    expect(MAX_SUBSCRIBED_UPDATE_TYPES).not.toContain('bot_admin_permissions_changed');
    expect(MAX_WEBHOOK_UPDATE_TYPES).toContain('bot_admin_permissions_changed');
  });

  it('accepts only explicit private targets, negative sources and valid event filters per bot', () => {
    for (const bad of [
      { ownerUserId: -7 },
      { ownerUserId: 0 },
      { chatIds: [] },
      { chatIds: ['*'] },
      { chatIds: [17] },
      { types: [] },
      { types: ['dialog_muted'] },
      { types: ['message_created'] },
      { fallback: -12 },
    ])
      expect(
        MaxConfigSchema.safeParse({ eventNotifications: { ...notices, ...bad } }).success,
      ).toBe(false);
    const own = { ...notices, ownerUserId: 8, types: ['user_added'] };
    const max = MaxConfigSchema.parse({
      botToken: 'top',
      eventNotifications: notices,
      accounts: {
        other: { botToken: 'other' },
        second: { botToken: 'second', eventNotifications: own },
      },
    });
    const cfg = { channels: { max } };
    expect(readMaxAccount({ cfg }).config.eventNotifications).toEqual(notices);
    expect(readMaxAccount({ cfg, accountId: 'other' }).config.eventNotifications).toBeUndefined();
    expect(readMaxAccount({ cfg, accountId: 'second' }).config.eventNotifications).toEqual(own);
  });

  it('is silent by default for all moderation events', async () => {
    const { opts, sendMessage } = monitor({ eventNotifications: undefined });
    for (const [update] of cases) await dispatchUpdate(update, opts);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(cases)('sends one metadata-only private notice: %s', async (update, detail) => {
    const { opts, sendMessage, statusSink } = monitor();
    await dispatchUpdate(update, opts);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      { text: expect.stringContaining(detail), notify: false },
      { user_id: 7, disable_link_preview: true },
    );
    const text = sendMessage.mock.calls[0][0].text;
    expect(text).toContain('-12');
    expect(text).not.toContain('PRIVATE');
    expect(statusSink).toHaveBeenCalledWith({ lastOutboundAt: expect.any(Number) });
  });

  it('honors source, recipient and type restrictions independently of open policies', async () => {
    const blocked: MaxAccountConfig[] = [
      { groupPolicy: 'disabled' },
      { groups: {} },
      { groupPolicy: 'open', groups: { '-12': { enabled: false } } },
      { dmPolicy: 'disabled' },
      { allowFrom: [14] },
      { groupPolicy: 'open', eventNotifications: { ...notices, chatIds: [-17] } },
      { eventNotifications: { ...notices, types: ['comment_edited'] } },
      { eventNotifications: { ...notices, ownerUserId: 3 }, dmPolicy: 'open' },
    ];
    for (const config of blocked) {
      const { opts, sendMessage } = monitor(config);
      await dispatchUpdate(join, opts);
      expect(sendMessage).not.toHaveBeenCalled();
    }
  });

  it('ignores own events, stale or malformed updates, DM deletions and mismatched bots', async () => {
    const { opts, sendMessage } = monitor({ groupPolicy: 'open' });
    const ignored: MaxUpdate[] = [
      { ...join, user: { ...user, user_id: 3 } },
      { ...join, user: undefined },
      { ...join, inviter_id: 3 },
      { ...join, timestamp: Date.now() - 3_601_000 },
      { ...admin, bot_id: 8 },
      { ...deletion, message_id: 'mid.x\nPRIVATE' },
      { ...deletion, user_id: 3 },
      { ...deletion, chat_id: 7 },
      { ...deletion, update_type: 'comment_removed' },
      {
        ...edit,
        chat_id: -12,
        message: {
          ...edit.message!,
          recipient: { chat_type: 'channel', chat_id: -13, post_id: 'mid.post' },
        },
      },
      { ...edit, message: { ...edit.message!, sender: { ...user, user_id: 3 } } },
    ];
    for (const update of ignored) await dispatchUpdate(update, opts);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('never retries or logs a raw delivery failure', async () => {
    const { opts, sendMessage, warn, statusSink } = monitor();
    sendMessage.mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValueOnce({});
    await dispatchUpdate(join, opts);
    await dispatchUpdate(edit, opts);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');
    expect(statusSink).not.toHaveBeenCalled();
  });

  it('updates mute metadata only on existing allowed dialogs without sending anything', async () => {
    const { opts, sendMessage } = monitor({ allowFrom: [7, 14] });
    const upsertChat = vi.fn();
    opts.state = {
      chats: {
        99: { type: 'dialog' },
        100: { type: 'dialog', removedAt: 1 },
        101: { type: 'dialog', stopped: true },
      },
      upsertChat,
    } as unknown as MaxStateStore;
    const muted: MaxUpdate = {
      timestamp: Date.now(),
      update_type: 'dialog_muted',
      chat_id: 99,
      user,
      muted_until: 12345,
    };
    await dispatchUpdate(muted, opts);
    await dispatchUpdate({ ...muted, update_type: 'dialog_unmuted' }, opts);
    for (const chat_id of [100, 101, 102]) await dispatchUpdate({ ...muted, chat_id }, opts);
    await dispatchUpdate({ ...muted, user: { ...user, user_id: 15 } }, opts);
    expect(upsertChat.mock.calls).toEqual([
      [99, { mutedUntil: 12345 }],
      [99, { mutedUntil: undefined }],
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
