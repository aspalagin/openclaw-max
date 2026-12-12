import { beforeEach, describe, expect, it, vi } from 'vitest';

import { maxMessageActions } from './actions.js';

const cfg = { channels: { max: { botToken: 'synthetic', actions: { admin: true } } } };
const turn = {
  cfg,
  senderIsOwner: true,
  toolContext: { currentChannelProvider: 'max', currentChannelId: 'max:-7' },
  requesterAccountId: 'default',
};
const calls: { method: string; path: string; body?: unknown }[] = [];
let response: unknown;
beforeEach(() => {
  calls.length = 0;
  response = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      const url = new URL(input);
      calls.push({
        method: init.method!,
        path: url.pathname + url.search,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json(
        response ??
          (init.method === 'PATCH'
            ? { chat_id: -7, icon: { url: 'PRIVATE' } }
            : { success: true, message: 'PRIVATE' }),
      );
    }),
  );
});
async function run(action: string, params: Record<string, unknown> = {}, extra = {}) {
  const target = action.startsWith('role-') ? { channelId: '-7' } : { target: '-7' };
  const result = await maxMessageActions.handleAction!({
    ...turn,
    ...extra,
    action,
    params: { ...target, ...params },
  } as never);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
  return result.details as { maxConfirm?: string; applied?: boolean };
}
const role = { userId: '1', maxPermissions: ['read_all_messages', 'edit', 'write'] };
const cases = [
  {
    action: 'channel-edit',
    params: { maxPatch: { title: 'Title', description: '', iconToken: 'PRIVATE', notify: false } },
    method: 'PATCH',
    path: '/chats/-7',
    body: { title: 'Title', description: '', icon: { token: 'PRIVATE' }, notify: false },
  },
  {
    action: 'addParticipant',
    params: { maxUserIds: ['1', '2'] },
    method: 'POST',
    path: '/chats/-7/members',
    body: { user_ids: [1, 2] },
  },
  {
    action: 'removeParticipant',
    params: { userId: '1', maxBlock: true },
    method: 'DELETE',
    path: '/chats/-7/members?user_id=1&block=true',
  },
  {
    action: 'removeParticipant',
    params: { userId: '1' },
    method: 'DELETE',
    path: '/chats/-7/members?user_id=1&block=false',
  },
  {
    action: 'role-add',
    params: role,
    method: 'POST',
    path: '/chats/-7/members/admins',
    body: { admins: [{ user_id: 1, permissions: role.maxPermissions }] },
  },
  {
    action: 'role-remove',
    params: { userId: '1' },
    method: 'DELETE',
    path: '/chats/-7/members/admins/1',
  },
  { action: 'leaveGroup', params: {}, method: 'DELETE', path: '/chats/-7/members/me' },
];

describe('MAX administration', () => {
  it('supports owner-aware and senderless SDK discovery; both require opt-in', () => {
    function discover(extra = {}) {
      return maxMessageActions.describeMessageTool!({ ...turn, ...extra } as never)!;
    }
    const result = discover();
    expect(result.actions).toEqual(expect.arrayContaining(cases.map((item) => item.action)));
    const fields = (schema: typeof result.schema) =>
      Object.assign({}, ...[schema].flat().map((part) => part?.properties));
    expect(fields(result.schema)).toMatchObject({
      maxPatch: { type: 'object', additionalProperties: false },
      maxConfirm: { type: 'string' },
      maxPermissions: { type: 'array' },
      maxBlock: { type: 'boolean' },
      maxForward: { type: 'object' },
      maxView: { enum: ['chat', 'members', 'admins'] },
    });
    expect(discover({ senderIsOwner: undefined }).actions).toContain('leaveGroup');
    for (const extra of [
      { senderIsOwner: false },
      { cfg: { channels: { max: { botToken: 'synthetic' } } } },
      { cfg: { channels: { max: { botToken: 'synthetic', actions: { admin: 'open' } } } } },
    ]) {
      expect(discover(extra).actions).not.toContain('leaveGroup');
      expect(fields(discover(extra).schema)).not.toHaveProperty('maxConfirm');
    }
  });
  it.each(cases)(
    'previews then dispatches one $method $path',
    async ({ action, params, method, path, body }) => {
      const preview = await run(action, params);
      expect(preview).toMatchObject({
        action,
        chatId: -7,
        applied: false,
        confirmationRequired: true,
        maxConfirm: expect.any(String),
      });
      expect(calls).toEqual([]);
      const assertDirectAdapterHandoff = vi.fn();
      expect(
        await run(
          action,
          { ...params, maxConfirm: preview.maxConfirm },
          { assertDirectAdapterHandoff },
        ),
      ).toMatchObject({ applied: true, ok: true });
      expect(assertDirectAdapterHandoff).toHaveBeenCalled();
      expect(calls).toEqual([{ method, path, body }]);
    },
  );
  it('never grants authority from params or inherited opt-in; preserves individual disable gates', async () => {
    const { maxConfirm } = await run('leaveGroup');
    for (const extra of [
      { senderIsOwner: false },
      { senderIsOwner: undefined },
      { requesterAccountId: 'wrong' },
      { cfg: { channels: { max: { botToken: 'synthetic' } } } },
      { cfg: { channels: { max: { ...cfg.channels.max, enabled: false } } } },
      {
        cfg: {
          channels: { max: { botToken: 'synthetic', actions: { admin: true, leaveGroup: false } } },
        },
      },
      {
        accountId: 'two',
        requesterAccountId: 'two',
        cfg: {
          channels: { max: { ...cfg.channels.max, accounts: { two: { botToken: 'synthetic2' } } } },
        },
      },
      {
        accountId: 'two',
        requesterAccountId: 'two',
        cfg: {
          channels: {
            max: {
              botToken: 'synthetic',
              actions: { leaveGroup: false },
              accounts: { two: { botToken: 'synthetic2', actions: { admin: true } } },
            },
          },
        },
      },
    ])
      await expect(
        run('leaveGroup', { maxConfirm, senderIsOwner: true, admin: true }, extra),
      ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it('binds confirmation to the account, bot, chat, user, action and exact permission set', async () => {
    const { maxConfirm } = await run('role-add', role);
    for (const extra of [
      { userId: '2' },
      { channelId: '-8' },
      { maxPermissions: ['add_admins'] },
      { maxConfirm: true },
    ]) {
      await expect(run('role-add', { ...role, maxConfirm, ...extra })).rejects.toThrow(
        'confirmation',
      );
    }
    await expect(run('role-remove', { userId: '1', maxConfirm })).rejects.toThrow('confirmation');
    await expect(
      run(
        'role-add',
        { ...role, maxConfirm },
        { cfg: { channels: { max: { ...cfg.channels.max, botToken: 'replaced' } } } },
      ),
    ).rejects.toThrow('confirmation');
    await expect(
      run(
        'role-add',
        { ...role, maxConfirm },
        {
          accountId: 'two',
          requesterAccountId: 'two',
          cfg: { channels: { max: { ...cfg.channels.max, accounts: { two: cfg.channels.max } } } },
        },
      ),
    ).rejects.toThrow('confirmation');
    expect((await run('role-add', { ...role, maxConfirm }, { dryRun: true })).applied).toBe(false);
    expect(calls).toEqual([]);
  });
  it('rejects unknown rights, invalid IDs, ambiguous patches, raw URLs and pin bypass attempts', async () => {
    for (const maxPermissions of [undefined, [], ['edit_message'], ['write', 'write']])
      await expect(run('role-add', { userId: '1', maxPermissions })).rejects.toThrow();
    for (const maxPatch of [
      { title: ' ' },
      { title: 'a'.repeat(201) },
      { description: 'a'.repeat(16001) },
      { icon: { url: 'http://local' } },
      { title: 'x', pin: 'mid.x' },
      { notify: false },
    ])
      await expect(run('channel-edit', { maxPatch })).rejects.toThrow();
    for (const maxUserIds of [
      ['-1'],
      ['9007199254740992'],
      [],
      ['1', '1'],
      Array.from({ length: 101 }, (_, i) => String(i + 1)),
    ])
      await expect(run('addParticipant', { maxUserIds })).rejects.toThrow();
    await expect(run('removeParticipant', { userId: '7', maxBlock: 'true' })).rejects.toThrow();
    await expect(run('leaveGroup', { target: '5' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it('reports failed additions, malformed results and success=false without echoing API text', async () => {
    const params = { maxUserIds: ['1', '2'] };
    const { maxConfirm } = await run('addParticipant', params);
    response = {
      success: true,
      failed_user_ids: [2],
      failed_user_details: [{ user_ids: [2], error_code: 'PRIVATE' }],
    };
    expect(await run('addParticipant', { ...params, maxConfirm })).toMatchObject({
      ok: false,
      failedUserIds: [2],
    });
    response = {};
    await expect(run('addParticipant', { ...params, maxConfirm })).rejects.toThrow('unconfirmed');
    response = { success: false, message: 'PRIVATE' };
    await expect(run('addParticipant', { ...params, maxConfirm })).rejects.toThrow('success=false');
  });
});
