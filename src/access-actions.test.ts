import { beforeEach, describe, expect, it, vi } from 'vitest';

import { maxMessageActions } from './actions.js';

const cfg = { channels: { max: { botToken: 'synthetic', actionScope: 'off' } } };
const toolContext = { currentChannelProvider: 'max', currentChannelId: 'max:-7' };
const turn = {
  cfg,
  senderIsOwner: true,
  requesterAccountId: 'default',
  toolContext,
  conversationReadOrigin: 'delegated',
};
const member = {
  user_id: 1,
  is_admin: true,
  permissions: ['read_all_messages'],
  first_name: 'PRIVATE',
  last_access_time: 900,
};
const message = {
  timestamp: 91,
  recipient: { chat_id: -7 },
  body: {
    mid: 'mid.A',
    text: 'post',
    attachments: [{ type: 'image', payload: { token: 'PRIVATE' } }],
  },
  sender: member,
  link: { message: { text: 'PRIVATE' } },
  stat: { views: 0 },
  url: 'https://max.ru/example/1',
};
const calls: { method: string; path: string; body?: unknown }[] = [];
let response: unknown;
beforeEach(() => {
  calls.length = 0;
  response = { messages: [message] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      calls.push({
        method: init.method!,
        path: url.pathname + url.search,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json(init.method === 'POST' ? { message } : response);
    }),
  );
});
async function run(action: string, params: Record<string, unknown> = {}, extra = {}) {
  const result = await maxMessageActions.handleAction!({
    ...turn,
    ...extra,
    action,
    params: { target: '-7', ...params },
  } as never);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
  return result.details;
}
const read = (params = {}, extra = {}) => run('read', params, extra);
const maxForward = { fromChatId: '-7', messageId: 'mid.A' };
const forward = (params = {}, extra = {}) =>
  run('sendAttachment', { maxForward, ...params }, extra);

describe('MAX message reads', () => {
  it('uses the schema time bounds, returns a cursor, preserves zero views and projects safe fields', async () => {
    const details = await read({ before: '100', after: '0', limit: 1 }, { senderIsOwner: false });
    expect(calls[0].path).toBe('/messages?chat_id=-7&before=100&after=0&count=1');
    expect(details).toMatchObject({
      messages: [
        {
          messageId: 'mid.A',
          stat: { views: 0 },
          url: message.url,
          text: 'post',
          attachments: ['image'],
        },
      ],
      nextBefore: '91',
    });
    response = message;
    await expect(read({ messageId: 'mid.A' })).resolves.toMatchObject({
      message: { messageId: 'mid.A' },
    });
    expect(calls[1].path).toBe('/messages/mid.A');
  });
  it('uses exact-current read as a portable alternative to metadata actions with typed SDK targets', async () => {
    response = {
      chat_id: -7,
      type: 'chat',
      title: 'Example',
      link: 'PRIVATE',
      participants: { a: 'PRIVATE' },
      pinned_message: message,
    };
    expect(await read({ maxView: 'chat' })).toMatchObject({ chat_id: -7, title: 'Example' });
    response = member;
    expect(await run('permissions')).toMatchObject({
      membership: { permissions: member.permissions },
    });
    response = { message };
    expect(await run('list-pins')).toMatchObject({ message: { messageId: 'mid.A' } });
    response = { message: null };
    expect(await run('list-pins')).toEqual({ message: null });
    expect(calls.map((c) => c.path)).toEqual([
      '/chats/-7',
      '/chats/-7/members/me',
      '/chats/-7/pin',
      '/chats/-7/pin',
    ]);
  });
  it('supports lists, ID filters, and admins without profiles or activity timestamps', async () => {
    response = { members: [member], marker: 0 };
    expect(await read({ maxView: 'members', limit: 2, pageToken: '8' })).toMatchObject({
      members: [{ user_id: 1 }],
      nextPageToken: '0',
    });
    await read({ maxView: 'members', maxUserIds: ['1', '2'] });
    await run('member-info', { userId: '1' });
    await read({ maxView: 'admins' });
    expect(calls.map((c) => c.path)).toEqual([
      '/chats/-7/members?count=2&marker=8',
      '/chats/-7/members?user_ids=1%2C2',
      '/chats/-7/members?user_ids=1',
      '/chats/-7/members/admins',
    ]);
    await expect(read({ maxView: 'members', userId: '2' })).rejects.toThrow('mismatch');
  });
  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.2 },
    { before: 'yesterday' },
    { before: '1', after: '1' },
    { messageId: '..' },
    { messageId: 'mid.A', limit: 1 },
    { maxView: 'members', maxUserIds: [] },
    { maxView: 'members', userId: '0' },
    { maxView: 'members', userId: '1', limit: 2 },
    { maxView: 'admins', userId: '1' },
  ])('rejects invalid filters %j', async (params) => {
    await expect(read(params)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it('does not disclose foreign messages or linked content through history, pin, single read, or forward', async () => {
    const other = { ...message, recipient: { chat_id: 5 } };
    response = { messages: [message, other] };
    await expect(read()).rejects.toThrow('unavailable');
    response = { message: other };
    await expect(run('list-pins')).rejects.toThrow('unavailable');
    for (response of [
      other,
      { ...message, body: { mid: 'mid.wrong' } },
      { ...message, recipient: { chat_id: -7, post_id: 'mid.post' } },
      { ...message, recipient: {} },
    ]) {
      await expect(read({ messageId: 'mid.A' })).rejects.toThrow('unavailable');
      await expect(forward()).rejects.toThrow('unavailable');
    }
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
  it('refuses other chats, missing authority, spoofed ownership, crossed or ambiguous bot accounts even when actionScope is off', async () => {
    for (const extra of [
      { toolContext: undefined },
      { toolContext: { ...toolContext, currentChannelId: 'max:123' } },
      { toolContext: { ...toolContext, currentChannelProvider: 'telegram' } },
      { requesterAccountId: 'other' },
      {
        requesterAccountId: undefined,
        cfg: {
          channels: { max: { ...cfg.channels.max, accounts: { work: { botToken: 'second' } } } },
        },
      },
    ]) {
      await expect(
        read({ senderIsOwner: true, conversationReadOrigin: 'direct-operator' }, extra),
      ).rejects.toThrow();
      await expect(forward({}, extra)).rejects.toThrow();
    }
    await expect(
      read({ maxView: 'members', senderIsOwner: true }, { senderIsOwner: false }),
    ).rejects.toThrow();
    await expect(read({ target: 'user:7' })).rejects.toThrow();
    await expect(read({ target: '5' })).rejects.toThrow();
    await expect(read({ threadId: 'mid.post', target: '-9' })).rejects.toThrow();
    await expect(
      read({ topLevel: true }, { toolContext: { ...toolContext, currentThreadTs: 'mid.post' } }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
    await read({}, { toolContext: undefined, conversationReadOrigin: 'direct-operator' });
  });
});

describe('MAX forward', () => {
  it('checks source before a native forward and invokes the host guard at dispatch', async () => {
    response = message;
    const onPlatformSendDispatch = vi.fn();
    await forward({ target: '-8' }, { onPlatformSendDispatch });
    expect(calls).toEqual([
      { method: 'GET', path: '/messages/mid.A' },
      {
        method: 'POST',
        path: '/messages?chat_id=-8',
        body: { link: { type: 'forward', mid: 'mid.A' } },
      },
    ]);
    expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
  });
  it('blocks untrusted egress, ambiguous addresses and mixed payloads', async () => {
    await expect(
      forward({ target: '-8', senderIsOwner: true }, { senderIsOwner: false }),
    ).rejects.toThrow();
    for (const params of [
      { target: 'user:9' },
      { maxForward: { ...maxForward, fromChatId: '9' } },
      { caption: 'text' },
      { replyTo: 'mid.B' },
      { media: 'file:///x' },
      { pin: true },
      { threadId: 'mid.post' },
    ])
      await expect(forward(params)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it.each(['forward', 'send', 'sendAttachment', 'read'])(
    'respects %s=false before resolving a message',
    async (gate) => {
      const config = { channels: { max: { botToken: 'synthetic', actions: { [gate]: false } } } };
      await expect(forward({}, { cfg: config })).rejects.toThrow('disabled');
      if (gate === 'read')
        await expect(run('list-pins', {}, { cfg: config })).rejects.toThrow('disabled');
      expect(calls).toEqual([]);
    },
  );
});
