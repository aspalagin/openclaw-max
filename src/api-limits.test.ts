import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_REQUESTS_PER_BOT_PER_SECOND,
  MaxApi,
  MaxChatSendLimiter,
  setMaxFetchForTests,
} from './api.js';

const token = 'budget-test';
const client = () => new MaxApi({ token, retryAttempts: 2 });
const burst = (api: MaxApi, count: number) =>
  Promise.all(Array.from({ length: count }, () => api.getMe()));
const send = (api: MaxApi, chat_id = 1) => api.sendMessage({ text: 'test' }, { chat_id });

function response(
  status = 200,
  json: unknown = { success: true, message: { body: { mid: 'mid.test' } } },
  retryAfter?: string,
) {
  return {
    status,
    ok: status === 200,
    headers: { get: (name: string) => (name === 'retry-after' ? (retryAfter ?? null) : null) },
    json: async () => json,
    text: async () => '',
  };
}

const fetchMock = vi.fn(async (_url: string, _init?: Record<string, unknown>) => response());
const paths = () => fetchMock.mock.calls.map(([url]) => new URL(url).pathname);

describe('MAX wire request budgets', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    fetchMock.mockReset();
    setMaxFetchForTests(fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shares a sliding window across clients and gives queued answers the next slot, not a bypass', async () => {
    expect(MAX_REQUESTS_PER_BOT_PER_SECOND).toBe(30);
    const api = client();
    const sameBot = new MaxApi({ token, sendLimiter: null });
    await api.getMe();
    await vi.advanceTimersByTimeAsync(250);
    await burst(sameBot, 29);
    const ordinary = sameBot.getChat(42);
    const answer = api.answerCallback('urgent');
    await new MaxApi({ token: 'other-budget' }).getChat(9);
    expect(paths().slice(30)).toEqual(['/chats/9']);
    await vi.advanceTimersByTimeAsync(749);
    expect(paths()).toHaveLength(31);
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(paths().slice(31)).toEqual(['/answers']);
    await vi.advanceTimersByTimeAsync(250);
    await ordinary;
    expect(paths().at(-1)).toBe('/chats/42');
  });

  it('does not pre-spend chat slots while waiting for the bot or block other destinations', async () => {
    const api = client();
    await burst(api, 30);
    const pending = [
      send(api),
      send(client()),
      send(api),
      send(api, 2),
      api.sendMessage({ text: 'dm' }, { user_id: 1 }),
    ];
    await vi.advanceTimersByTimeAsync(1000);
    expect(paths().slice(30)).toEqual(Array(4).fill('/messages'));
    await vi.advanceTimersByTimeAsync(999);
    expect(paths()).toHaveLength(34);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(pending);
    expect(paths()).toHaveLength(35);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps sends FIFO when earlier work is waiting for the chat and later work for the bot', async () => {
    const api = client();
    await Promise.all([send(api), send(api)]);
    const first = api.sendMessage({ text: 'first' }, { chat_id: 1 });
    await burst(api, 28);
    const second = api.sendMessage({ text: 'second' }, { chat_id: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, second]);
    const bodies = fetchMock.mock.calls.slice(30).map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toEqual([{ text: 'first' }, { text: 'second' }]);
  });

  it('charges a 429 retry to both windows, with no wire attempt while either is full', async () => {
    const api = client();
    fetchMock.mockResolvedValueOnce(response(429));
    const first = send(api);
    await burst(api, 28);
    await vi.advanceTimersByTimeAsync(500);
    await first;
    expect(paths().slice(29)).toEqual(['/messages']);
    const second = send(api);
    const probe = api.getChat(7);
    await vi.advanceTimersByTimeAsync(499);
    expect(paths()).toHaveLength(30);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([second, probe]);
    expect(paths().slice(30)).toEqual(['/messages', '/chats/7']);
    // One of the two remaining chat starts is the retry at t=500.
    const third = send(api);
    await vi.advanceTimersByTimeAsync(499);
    expect(paths()).toHaveLength(32);
    await vi.advanceTimersByTimeAsync(1);
    await third;
    expect(paths()).toHaveLength(33);
  });

  it('rechecks the bot window when a chat wakes and lets a ready chat use the last slot', async () => {
    const api = client();
    await Promise.all([send(api), send(api)]);
    const deferred = send(api);
    await vi.advanceTimersByTimeAsync(300);
    await burst(api, 27);
    await send(api, 2);
    const others = burst(api, 2);
    await vi.advanceTimersByTimeAsync(999);
    expect(paths()).toHaveLength(32); // only two starts from t=0 have expired
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([deferred, others]);
    expect(paths()).toHaveLength(33);
  });

  it('delays an actual retry when other requests exhaust the bot during backoff', async () => {
    const api = client();
    fetchMock.mockResolvedValueOnce(response(503));
    const pending = api.getChat(42);
    await burst(api, 29);
    await vi.advanceTimersByTimeAsync(999);
    expect(paths()).toHaveLength(30);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(paths().slice(30)).toEqual(['/chats/42']);
  });

  it('does not debit a local failure or start the request deadline while still queued', async () => {
    const api = new MaxApi({ token, timeoutMs: 10, retryAttempts: 1 });
    const broken = new MaxApi({ token, baseUrl: 'invalid', retryAttempts: 1 });
    await expect(broken.getMe()).rejects.toThrow();
    const ready = burst(api, 30);
    expect(fetchMock).toHaveBeenCalledTimes(30);
    await ready;
    const queued = api.getChat(42);
    await vi.advanceTimersByTimeAsync(1000);
    await queued;
    const signal = fetchMock.mock.calls[30][1]?.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
  });

  it('counts both upload steps, without sending bot credentials to the upload host', async () => {
    const api = client();
    await burst(api, 29);
    fetchMock.mockResolvedValueOnce(
      response(200, { url: 'https://upload.example/file', token: 'media' }),
    );
    const upload = api.uploadMedia('file', Buffer.from('bytes'));
    await vi.advanceTimersByTimeAsync(999);
    expect(paths().slice(29)).toEqual(['/uploads']);
    await vi.advanceTimersByTimeAsync(1);
    await expect(upload).resolves.toMatchObject({ token: 'media' });
    expect(paths().at(-1)).toBe('/file');
    expect(fetchMock.mock.calls[30][1]?.headers).not.toHaveProperty('Authorization');
  });

  it('skips an already aborted poll and removes a queued attempt before the next slot', async () => {
    const api = client();
    const stopped = new AbortController();
    stopped.abort();
    await expect(api.getUpdates({ signal: stopped.signal })).rejects.toBe(stopped.signal.reason);
    expect(fetchMock).not.toHaveBeenCalled();
    await api.getMe();
    await vi.advanceTimersByTimeAsync(200);
    await burst(api, 29);
    const controller = new AbortController();
    const queued = api.sendAction(1, 'typing_on', { signal: controller.signal });
    const live = api.getChat(42);
    controller.abort(new Error('stop'));
    await expect(queued).rejects.toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(800);
    await live;
    expect(paths().slice(30)).toEqual(['/chats/42']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the retry sleep immediately and leaves no scheduled retry', async () => {
    const api = client();
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(response(429, {}, '4'));
    const attempt = api.sendAction(1, 'typing_on', { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(attempt).rejects.toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates cancellation while reading a poll body rather than returning null', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => ({
      ...response(),
      json: () =>
        new Promise<never>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    }));
    const poll = client().getUpdates({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    await client().getMe(); // an in-flight long poll does not serialize the bot
    controller.abort();
    await expect(poll).rejects.toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes a cancelled chat waiter without charging it or keeping an idle timer', async () => {
    const limiter = new MaxChatSendLimiter(1, 200);
    const controller = new AbortController();
    await limiter.acquire('chat');
    const cancelled = limiter.acquire('chat', controller.signal);
    const live = limiter.acquire('chat');
    controller.abort();
    await expect(cancelled).rejects.toBe(controller.signal.reason);
    await vi.advanceTimersByTimeAsync(200);
    await live;
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(0);
  });
});
