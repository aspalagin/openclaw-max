import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MaxAccountConfig } from './accounts.js';
import { MaxApi } from './api.js';
import { withMaxConsumerLease } from './consumer-lease.js';
import { type MaxMonitorOptions, startMaxPolling } from './monitor.js';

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
  return { api, controller, opts, unregister, expectNoChanges };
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

  it('does not invent a secret for an unknown existing subscription', async () => {
    const test = monitor({ webhookUrl: url });
    test.api.getSubscriptions.mockResolvedValue({ subscriptions: [registered] });
    await expect(startMaxPolling(test.opts)).rejects.toThrow(/secret/);
    test.expectNoChanges();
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
