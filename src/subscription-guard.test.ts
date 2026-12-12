import { execFile } from 'node:child_process';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MaxAccountConfig } from './accounts.js';
import { MaxApi } from './api.js';
import { withMaxConsumerLease } from './consumer-lease.js';
import { MAX_WEBHOOK_UPDATE_TYPES, type MaxMonitorOptions, startMaxPolling } from './monitor.js';
import { loadMaxAccountState, resolveMaxStatePath } from './state.js';
import { startMaxSubscriptionWatch } from './webhook-runner.js';

const url = 'https://receiver.example/hook';
const webhook = { webhookUrl: url, webhookSecret: 'local-secret' };
const registered = { url, time: 1234 };
const foreign = { url: 'https://elsewhere.example/hook', time: 1245 };

function monitor(settings: MaxAccountConfig = webhook, botId = 781236) {
  const controller = new AbortController();
  const subscriptions: Array<{ url: string; time: number }> = [];
  const api = {
    getMe: vi.fn().mockResolvedValue({ user_id: botId }),
    getSubscriptions: vi.fn().mockResolvedValue({ subscriptions }),
    subscribe: vi.fn().mockImplementation(async ({ url }) => {
      subscriptions.push({ url, time: 1234 });
      return { success: true };
    }),
    unsubscribe: vi.fn(),
    getUpdates: vi.fn().mockImplementation(async () => {
      controller.abort();
      return { updates: [] };
    }),
    setMyCommands: vi.fn(),
  };
  const unregister = vi.fn();
  const opts: MaxMonitorOptions = {
    api: api as unknown as MaxApi,
    account: {
      accountId: 'guard',
      token: 'test-token',
      tokenSource: 'config',
      enabled: true,
      config: { webhookQueue: { mode: 'memory' }, ...settings },
    },
    config: {
      channels: { max: { commands: [{ name: 'help', description: 'Help' }] } },
    } as OpenClawConfig,
    abortSignal: controller.signal,
    registerWebhookRoute: vi.fn(() => unregister),
  };
  function expectNoChanges() {
    expect(api.subscribe).not.toHaveBeenCalled();
    expect(api.unsubscribe).not.toHaveBeenCalled();
    expect(api.getUpdates).not.toHaveBeenCalled();
    expect(api.setMyCommands).not.toHaveBeenCalled();
  }
  return { api, controller, opts, unregister, subscriptions, expectNoChanges };
}

beforeEach(() => {
  vi.stubEnv('MAX_BOT_TOKEN', '');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('MAX startup preflight', () => {
  it.each([
    'http://example.test/x',
    'https://example.test:8443/x',
    'https://',
    'https://user:pass@example.test',
    'https://example.test/x#fragment',
  ])('rejects invalid public URL %s before starting', async (webhookUrl) => {
    const test = monitor({ webhookUrl });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/HTTPS.*443/);
    test.expectNoChanges();
  });

  it('does not continue on a failed or incomplete identity probe', async () => {
    const test = monitor();
    test.api.getMe.mockResolvedValueOnce({});
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/identity/);
    test.expectNoChanges();
  });

  it.each([webhook, { transport: 'polling' as const }])(
    'refuses unreadable, malformed and conflicting subscription lists in $transport',
    async (settings) => {
      const test = monitor(settings);
      test.api.getSubscriptions.mockRejectedValueOnce(new Error('MAX API 403'));
      await expect(startMaxPolling(test.opts)).rejects.toThrow('403');
      for (const response of [
        {},
        { subscriptions: null },
        { subscriptions: [], success: false },
        { subscriptions: [{}] },
        { subscriptions: [foreign] },
        { subscriptions: [registered, foreign] },
      ]) {
        test.api.getSubscriptions.mockResolvedValueOnce(response);
        await expect(startMaxPolling(test.opts)).rejects.toThrow();
      }
      test.expectNoChanges();
    },
  );

  it('closes the route without writing if another deployment subscribed during startup', async () => {
    const test = monitor();
    test.api.getSubscriptions
      .mockResolvedValueOnce({ subscriptions: [] })
      .mockResolvedValueOnce({ subscriptions: [registered] });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/changed/);
    expect(test.unregister).toHaveBeenCalledTimes(1);
    test.expectNoChanges();
  });

  it('requires MAX confirmation after a successful POST and never compensates with DELETE', async () => {
    const test = monitor();
    test.api.subscribe.mockResolvedValueOnce({ success: true });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/did not confirm/);
    expect(test.api.subscribe).toHaveBeenCalledOnce();
    expect(test.api.unsubscribe).not.toHaveBeenCalled();
    expect(test.api.setMyCommands).not.toHaveBeenCalled();
    expect(test.unregister).toHaveBeenCalledOnce();
  });

  it('resumes a single matching legacy URL read-only, without claiming it', async () => {
    const test = monitor({ ...webhook, webhookUrl: 'https://RECEIVER.example:443/hook' });
    test.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    const running = startMaxPolling(test.opts);
    try {
      await vi.waitFor(() => expect(test.api.setMyCommands).toHaveBeenCalled());
      expect(test.api.subscribe).not.toHaveBeenCalled();
      expect(test.api.unsubscribe).not.toHaveBeenCalled();
    } finally {
      test.controller.abort();
      await running;
    }
  });

  it('resumes the exact previous filter read-only but rejects it as confirmation of a new POST', async () => {
    const update_types = MAX_WEBHOOK_UPDATE_TYPES.filter(
      (type) => !['user_added', 'user_removed', 'dialog_muted', 'dialog_unmuted'].includes(type),
    ).reverse();
    const previous = { subscriptions: [{ ...registered, update_types }] };
    const existing = monitor(webhook, 781269);
    const warn = vi.fn();
    existing.opts.log = { warn, info: vi.fn(), error: vi.fn() };
    existing.api.getSubscriptions.mockResolvedValue(previous);
    existing.api.setMyCommands.mockImplementation(() => existing.controller.abort());
    await startMaxPolling(existing.opts);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('previous webhook filter'));
    expect(existing.api.subscribe).not.toHaveBeenCalled();
    expect(existing.api.unsubscribe).not.toHaveBeenCalled();

    const fresh = monitor(webhook, 781270);
    fresh.api.getSubscriptions
      .mockResolvedValueOnce({ subscriptions: [] })
      .mockResolvedValueOnce({ subscriptions: [] })
      .mockResolvedValue(previous);
    await expect(startMaxPolling(fresh.opts)).rejects.toThrow(/update_types/);
    expect(fresh.api.subscribe).toHaveBeenCalledOnce();
    expect(fresh.api.unsubscribe).not.toHaveBeenCalled();
  });

  it('resumes only the account, secret and subscription bound to a saved receipt', async () => {
    const botId = 781251;
    const first = monitor(webhook, botId);
    first.api.setMyCommands.mockImplementation(() => first.controller.abort());
    await startMaxPolling(first.opts);
    expect(first.api.subscribe).toHaveBeenCalledOnce();

    const restart = monitor(webhook, botId);
    restart.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    restart.api.setMyCommands.mockImplementation(() => restart.controller.abort());
    await startMaxPolling(restart.opts);
    expect(restart.api.setMyCommands).toHaveBeenCalledOnce();
    expect(restart.api.subscribe).not.toHaveBeenCalled();

    for (const [accountId, webhookSecret, time] of [
      ['other', webhook.webhookSecret, registered.time],
      ['guard', 'rotated-secret', registered.time],
      ['guard', webhook.webhookSecret, registered.time + 1],
    ] as const) {
      const test = monitor({ ...webhook, webhookSecret }, botId);
      test.opts.account.accountId = accountId;
      test.api.getSubscriptions.mockResolvedValue({ subscriptions: [{ url, time }] });
      await expect(startMaxPolling(test.opts)).rejects.toThrow(/ownership/);
      expect(test.opts.registerWebhookRoute).not.toHaveBeenCalled();
      test.expectNoChanges();
    }

    await writeFile(join(dirname(resolveMaxStatePath('guard')), 'subscription-781251.json'), '{');
    const corrupt = monitor(webhook, botId);
    corrupt.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    await expect(startMaxPolling(corrupt.opts)).rejects.toThrow(/receipt/);
    corrupt.expectNoChanges();
  });

  it('requires an exact, unordered match for an explicit update_types filter', async () => {
    const test = monitor();
    const types = MAX_WEBHOOK_UPDATE_TYPES;
    const duplicate = [...types.slice(1), types[1]];
    for (const update_types of [[], types.slice(1), [...types, 'extra'], duplicate]) {
      test.api.getSubscriptions.mockResolvedValue({
        subscriptions: [{ ...registered, update_types }],
      });
      await expect(startMaxPolling(test.opts)).rejects.toThrow(/update_types/);
    }
    test.expectNoChanges();
    test.api.getSubscriptions.mockResolvedValue({
      subscriptions: [{ ...registered, update_types: [...types].reverse() }],
    });
    test.api.setMyCommands.mockImplementation(() => test.controller.abort());
    await startMaxPolling(test.opts);
    expect(test.api.setMyCommands).toHaveBeenCalledOnce();
    expect(test.api.subscribe).not.toHaveBeenCalled();
  });

  it('warns without repairing an incompatible update_types filter on a watch tick', async () => {
    const test = monitor();
    test.api.getSubscriptions.mockResolvedValue({
      subscriptions: [{ ...registered, update_types: ['message_created'] }],
    });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    vi.useFakeTimers();
    const stop = startMaxSubscriptionWatch({
      api: test.opts.api,
      accountId: 'guard',
      botUserId: 781252,
      webhookUrl: url,
      secret: webhook.webhookSecret,
      abortSignal: test.controller.signal,
      intervalMs: 100,
      log,
    });
    try {
      await vi.advanceTimersByTimeAsync(100);
    } finally {
      await stop();
      vi.useRealTimers();
    }
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('update_types'));
    test.expectNoChanges();
  });

  it('does not invent a secret for an unknown existing subscription', async () => {
    const test = monitor({ webhookUrl: url });
    test.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/secret/);
    test.expectNoChanges();
  });

  it('does not POST or cache an auto-secret when the state write fails', async () => {
    const test = monitor({ webhookUrl: url });
    test.opts.account.accountId = 'failed-write';
    // A directory in place of the file also blocks atomic renames when running as root.
    await mkdir(resolveMaxStatePath('failed-write'), { recursive: true });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/persist.*secret/);
    expect(test.opts.state?.webhookSecret).toBeUndefined();
    test.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/no known local secret/);
    test.expectNoChanges();
  });

  it('persists before POST and rejects a cached secret no longer on disk on restart', async () => {
    const accountId = 'auto-secret';
    const first = monitor({ webhookUrl: url }, 781253);
    first.opts.account.accountId = accountId;
    first.api.subscribe.mockImplementationOnce(async ({ secret }) => {
      expect((await loadMaxAccountState(accountId)).webhookSecret === secret).toBe(true);
      first.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
      return { success: true };
    });
    first.api.setMyCommands.mockImplementation(() => first.controller.abort());
    await startMaxPolling(first.opts);
    expect(first.api.subscribe).toHaveBeenCalledOnce();

    await unlink(resolveMaxStatePath(accountId));
    const restart = monitor({ webhookUrl: url }, 781253);
    restart.opts.account.accountId = accountId;
    restart.opts.state = first.opts.state;
    restart.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    await expect(startMaxPolling(restart.opts)).rejects.toThrow(/verify webhook secret/);
    restart.expectNoChanges();
  });

  it.each([
    [{ botToken: 'test-token', transport: 'polling' }, /duplicate bot token/],
    [
      { botToken: 'peer', webhookUrl: 'https://other.example/hook', webhookSecret: 'local-secret' },
      /distinct secrets/,
    ],
    [
      { botToken: 'peer', webhookUrl: 'https://RECEIVER.example:443/hook' },
      /duplicate webhook URL/,
    ],
  ] as const)('rejects a conflicting sibling account %j before any writes', async (peer, error) => {
    const test = monitor();
    test.opts.config = { channels: { max: { accounts: { peer } } } } as OpenClawConfig;
    await expect(startMaxPolling(test.opts)).rejects.toThrow(error);
    test.expectNoChanges();
  });

  it('detects an alias token and a peer still subscribed to its previous URL', async () => {
    const test = monitor();
    test.opts.config = {
      channels: {
        max: {
          accounts: { peer: { botToken: 'peer-token', webhookUrl: 'https://peer.example/hook' } },
        },
      },
    } as OpenClawConfig;
    vi.spyOn(MaxApi.prototype, 'getMe')
      .mockResolvedValueOnce({ user_id: 781236 } as never)
      .mockResolvedValue({ user_id: 781237 } as never);
    vi.spyOn(MaxApi.prototype, 'getSubscriptions').mockResolvedValue({
      subscriptions: [registered],
    });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/duplicate bot identity/);
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/occupied/);
    test.expectNoChanges();
  });
});

describe('MAX consumer leases', () => {
  it('allows different bots behind one internal route, never two transports for a bot or two bots at one URL', async () => {
    const one = monitor();
    const two = monitor(
      { webhookUrl: 'https://other.example/hook', webhookSecret: 'other-secret' },
      781237,
    );
    two.opts.account.accountId = 'two';
    const first = startMaxPolling(one.opts);
    const second = startMaxPolling(two.opts);
    try {
      await vi.waitFor(() => {
        expect(one.api.setMyCommands).toHaveBeenCalled();
        expect(two.api.setMyCommands).toHaveBeenCalled();
      });
      const sameBot = monitor({ transport: 'polling' });
      await expect(startMaxPolling(sameBot.opts)).rejects.toThrow(/bot consumer lock/);
      sameBot.expectNoChanges();
      const sameUrl = monitor(
        { ...webhook, webhookUrl: 'https://RECEIVER.example:443/hook' },
        781238,
      );
      await expect(startMaxPolling(sameUrl.opts)).rejects.toThrow(/URL consumer lock/);
      sameUrl.expectNoChanges();
    } finally {
      one.controller.abort();
      two.controller.abort();
      await Promise.all([first, second]);
    }
    const restart = monitor({ transport: 'polling' });
    await startMaxPolling(restart.opts);
    expect(restart.api.getUpdates).toHaveBeenCalledOnce();
  });

  it('excludes a second Node process and releases both locks on failure', async () => {
    const child = (botId: number) =>
      promisify(execFile)(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '--eval',
          `import { withMaxConsumerLease } from ${JSON.stringify(new URL('./consumer-lease.ts', import.meta.url).href)};
       await withMaxConsumerLease(${botId}, 'https://ipc.example/hook', async () => {});`,
        ],
        { timeout: 3000 },
      );
    await expect(
      withMaxConsumerLease(781239, 'https://ipc.example/hook', async () => {
        await expect(child(781239)).rejects.toThrow(/bot consumer lock/);
        await expect(child(781240)).rejects.toThrow(/URL consumer lock/);
        throw new Error('test failure');
      }),
    ).rejects.toThrow(/test failure/);
    await child(781239);
  });
});

describe('explicit webhook to polling switch', () => {
  const polling: MaxAccountConfig = { ...webhook, transport: 'polling' };
  async function startOwned(botId: number) {
    const test = monitor(webhook, botId);
    const started = startMaxPolling(test.opts);
    try {
      await vi.waitFor(() => expect(test.api.setMyCommands).toHaveBeenCalledOnce());
      expect(test.api.subscribe).toHaveBeenCalledOnce();
    } finally {
      test.controller.abort();
      await started;
    }
  }
  function switchToPolling(botId: number, config: MaxAccountConfig = polling) {
    const test = monitor(config, botId);
    test.subscriptions.push(registered);
    const start = () => startMaxPolling({ ...test.opts, unsubscribeOnce: test.api.unsubscribe });
    return { ...test, start };
  }

  it('resumes our webhook without a POST and refuses unverified secret rotation', async () => {
    const botId = 781246;
    await startOwned(botId);
    const test = monitor(webhook, botId);
    test.subscriptions.push(registered);
    const running = startMaxPolling(test.opts);
    try {
      await vi.waitFor(() => expect(test.api.setMyCommands).toHaveBeenCalledOnce());
      expect(test.api.subscribe).not.toHaveBeenCalled();
      expect(test.api.unsubscribe).not.toHaveBeenCalled();
    } finally {
      test.controller.abort();
      await running;
    }
    const rotated = monitor({ ...webhook, webhookSecret: 'new-secret' }, botId);
    rotated.subscriptions.push(registered);
    await expect(startMaxPolling(rotated.opts)).rejects.toThrow(/ownership/);
    rotated.expectNoChanges();
  });

  it('only removes a verified subscription, then confirms absence before commands or polling', async () => {
    const botId = 781241;
    await startOwned(botId);
    const test = switchToPolling(botId);
    test.api.unsubscribe.mockImplementationOnce(async () => {
      test.subscriptions.length = 0;
      return { success: true };
    });
    await test.start();
    expect(test.api.unsubscribe).toHaveBeenCalledExactlyOnceWith(url);
    const order = test.api.getSubscriptions.mock.invocationCallOrder;
    expect(order).toHaveLength(3);
    expect(order[1]).toBeLessThan(test.api.unsubscribe.mock.invocationCallOrder[0]);
    expect(order[2]).toBeGreaterThan(test.api.unsubscribe.mock.invocationCallOrder[0]);
    expect(order[2]).toBeLessThan(test.api.setMyCommands.mock.invocationCallOrder[0]);
    expect(order[2]).toBeLessThan(test.api.getUpdates.mock.invocationCallOrder[0]);
    const replay = switchToPolling(botId);
    await expect(replay.start()).rejects.toThrow(/receipt/);
    replay.expectNoChanges();
  });

  it('does not adopt a matching URL on restart or accept legacy credentials as proof', async () => {
    const test = switchToPolling(781242);
    await expect(test.start()).rejects.toThrow(/receipt/);
    test.expectNoChanges();
  });

  it('requires explicit polling, original account, secret, previous URL and a single unchanged subscription', async () => {
    const botId = 781243;
    await startOwned(botId);
    const trials = [
      switchToPolling(botId, {}),
      switchToPolling(botId, { ...polling, webhookSecret: 'new-secret' }),
      switchToPolling(botId, { ...polling, webhookUrl: foreign.url }),
      switchToPolling(botId),
      switchToPolling(botId),
      switchToPolling(botId),
    ];
    trials[3].opts.account.accountId = 'different';
    trials[4].subscriptions.push(foreign);
    trials[5].subscriptions[0] = { ...registered, time: registered.time + 1 };
    for (const test of trials) {
      await expect(test.start()).rejects.toThrow();
      test.expectNoChanges();
    }
  });

  it('re-reads under the URL lease and does not delete a replacement', async () => {
    const botId = 781244;
    await startOwned(botId);
    const test = switchToPolling(botId);
    test.api.getSubscriptions
      .mockResolvedValueOnce({ subscriptions: [registered] })
      .mockResolvedValueOnce({ subscriptions: [{ ...registered, time: 9876 }] });
    await expect(test.start()).rejects.toThrow(/changed/);
    test.expectNoChanges();
  });

  it.each(['response lost', 'still active', 'success false', 'read failed'])(
    'never retries or starts polling on ambiguous deletion: %s',
    async (scenario) => {
      const botId = 781245;
      await startOwned(botId);
      const test = switchToPolling(botId);
      test.api.unsubscribe.mockImplementationOnce(async () => {
        if (scenario === 'response lost') throw new Error('timeout');
        if (scenario === 'read failed')
          test.api.getSubscriptions.mockRejectedValueOnce(new Error('403'));
        return { success: scenario !== 'success false' };
      });
      await expect(test.start()).rejects.toThrow(/unconfirmed/);
      expect(test.api.unsubscribe).toHaveBeenCalledOnce();
      expect(test.api.getUpdates).not.toHaveBeenCalled();
      expect(test.api.setMyCommands).not.toHaveBeenCalled();
      expect(test.api.subscribe).not.toHaveBeenCalled();
      const retry = switchToPolling(botId);
      await expect(retry.start()).rejects.toThrow(/receipt/);
      retry.expectNoChanges();
    },
  );
});
