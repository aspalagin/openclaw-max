/**
 * Tests for MAX Bot API client
 */

import { Buffer } from 'node:buffer';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeMaxErrorBody, MaxApi, MaxApiError, MaxRequestTimeoutError } from './api.js';

const MOCK_TOKEN = 'test-bot-token';
const MOCK_BASE_URL = 'https://test-api.max.ru';

describe('MaxApi', () => {
  let api: MaxApi;

  beforeEach(() => {
    api = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should create instance with provided options', () => {
      const customApi = new MaxApi({
        token: 'custom-token',
        baseUrl: 'https://custom.api',
        timeoutMs: 5000,
      });
      expect(customApi).toBeInstanceOf(MaxApi);
    });

    it('should use default baseUrl if not provided', () => {
      const defaultApi = new MaxApi({ token: MOCK_TOKEN });
      expect(defaultApi).toBeInstanceOf(MaxApi);
    });
  });

  describe('getMe', () => {
    it('should fetch bot info', async () => {
      const mockUser = {
        user_id: 12345,
        first_name: 'TestBot',
        username: 'testbot',
        is_bot: true,
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockUser,
      });

      const result = await api.getMe();
      expect(result).toEqual(mockUser);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/me'),
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: MOCK_TOKEN,
          }),
        }),
      );
    });

    it('should handle API errors', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'Unauthorized' }),
      });

      await expect(api.getMe()).rejects.toThrow(MaxApiError);
    });

    it('remembers the bot id per token for getBotUserId (no second GET /me)', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ user_id: 12345, is_bot: true }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ user_id: 777, is_bot: true }) });

      await api.getMe();
      const again = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL });

      await expect(again.getBotUserId()).resolves.toBe(12345);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const other = new MaxApi({ token: 'other-token', baseUrl: MOCK_BASE_URL });
      await expect(other.getBotUserId()).resolves.toBe(777);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('sendMessage', () => {
    it('should send text message', async () => {
      const mockResult = {
        message: {
          body: { mid: 'msg-123', text: 'Hello' },
          timestamp: Date.now(),
          recipient: { chat_id: 123 },
        },
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      });

      const result = await api.sendMessage({ text: 'Hello' }, { chat_id: 123 });

      expect(result).toEqual(mockResult);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/messages'),
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          headers: expect.objectContaining({
            Authorization: MOCK_TOKEN,
            'Content-Type': 'application/json',
          }),
        }),
      );
    });

    it('should send message with markdown format', async () => {
      const mockResult = {
        message: {
          body: { mid: 'msg-124', text: '**Bold**' },
          timestamp: Date.now(),
          recipient: { chat_id: 456 },
        },
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      });

      await api.sendMessage({ text: '**Bold**', format: 'markdown' }, { chat_id: 456 });

      expect(global.fetch).toHaveBeenCalled();
    });
  });

  describe('HTTP success with a refused MAX result', () => {
    it.each([
      { run: (client: MaxApi) => client.editMessage('m', { text: 'hi' }), code: 'denied' },
      { run: (client: MaxApi) => client.deleteMessage('m'), code: null },
      { run: (client: MaxApi) => client.pinMessage(-1, 'm'), code: undefined },
    ])('rejects without retrying or exposing the message (code=$code)', async ({ run, code }) => {
      const client = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 3 });
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: false,
          message: 'private echoed text',
          ...(code === undefined ? {} : { code }),
        }),
      });

      const err = await run(client).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'MaxApiResultError', status: 200, code });
      expect(String(err)).toContain('200 success=false');
      expect(String(err)).not.toContain('private echoed text');
      expect(JSON.stringify(err)).not.toContain('private echoed text');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.flat().join(' ')).not.toContain('private echoed text');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('returns successful results unchanged and does not inspect nested success flags', async () => {
      const body = { success: true, code: null, extra: { success: false } };
      global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
      await expect(api.unpinMessage(-1)).resolves.toEqual(body);
    });
  });

  describe('editMessage', () => {
    it('should edit existing message', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await api.editMessage('msg-123', { text: 'Updated text' });

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/messages?message_id=msg-123'),
        expect.objectContaining({
          method: 'PUT',
        }),
      );
    });
  });

  describe('deleteMessage', () => {
    it('should delete message', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await api.deleteMessage('msg-456');

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/messages?message_id=msg-456'),
        expect.objectContaining({
          method: 'DELETE',
        }),
      );
    });
  });

  describe('getChat', () => {
    it('should fetch single chat info', async () => {
      const mockChat = {
        chat_id: 123,
        type: 'chat' as const,
        status: 'active',
        title: 'Test Group',
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockChat,
      });

      const result = await api.getChat(123);
      expect(result.chat_id).toBe(123);
    });
  });

  describe('getUpdates', () => {
    it('should poll for updates', async () => {
      const mockUpdates = {
        updates: [
          {
            update_type: 'message_created' as const,
            timestamp: Date.now(),
            message: {
              body: { mid: 'msg-789', text: 'Hello' },
              timestamp: Date.now(),
              recipient: { chat_id: 123 },
            },
          },
        ],
        marker: 456,
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockUpdates,
      });

      const result = await api.getUpdates({ timeout: 30, limit: 100 });
      expect(result.updates).toHaveLength(1);
      expect(result.marker).toBe(456);
    });
  });

  describe('getMessages / getMessageById', () => {
    it('should page with before/after instead of the deprecated from/to', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ messages: [] }) });

      await api.getMessages(-100, { before: 1790000000000, after: 0, count: 10 });

      const [url] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
      const query = new URL(url).searchParams;
      expect(query.get('chat_id')).toBe('-100');
      expect(query.get('before')).toBe('1790000000000');
      expect(query.get('after')).toBe('0');
      expect(query.get('count')).toBe('10');
      expect(query.has('from')).toBe(false);
      expect(query.has('to')).toBe(false);
    });

    it('should fetch a single message via GET /messages/{messageId}', async () => {
      const message = { body: { mid: 'mid.abc_1' }, timestamp: 1, recipient: { chat_id: 5 } };
      global.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => message });

      const result = await api.getMessageById('mid.abc_1');

      const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        { method: string },
      ];
      expect(url).toBe(`${MOCK_BASE_URL}/messages/mid.abc_1`);
      expect(init.method).toBe('GET');
      expect(result.body?.mid).toBe('mid.abc_1');
    });
  });

  describe('setMyCommands', () => {
    it('should register commands via PATCH /me/commands (PATCH /me is 404)', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          commands: [
            { name: 'start', description: 'Start bot' },
            { name: 'help', description: 'Show help' },
          ],
        }),
      });

      const commands = [
        { name: 'start', description: 'Start bot' },
        { name: 'help', description: 'Show help' },
      ];

      const result = await api.setMyCommands(commands);

      const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        { method: string; body: string },
      ];
      expect(url).toBe(`${MOCK_BASE_URL}/me/commands`);
      expect(result.commands).toEqual(commands);
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ commands });
    });

    it('should normalize commands: strip slash, clamp lengths, cap at 32', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ commands: [] }),
      });

      const many = Array.from({ length: 40 }, (_, i) => ({
        name: `/cmd${i}`,
        description: 'x'.repeat(200),
      }));
      await api.setMyCommands(many);

      const [, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [
        string,
        { body: string },
      ];
      const sent = JSON.parse(init.body).commands as Array<{ name: string; description?: string }>;
      expect(sent).toHaveLength(32);
      expect(sent[0].name).toBe('cmd0');
      expect(sent[0].description).toHaveLength(128);
    });
  });

  describe('retries', () => {
    it('should retry once on 429 and succeed', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 2 });
      const mockUser = { user_id: 1, first_name: 'Bot', is_bot: true };
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({ code: 'too.many.requests' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => mockUser,
        });

      const result = await retryApi.getMe();
      expect(result).toEqual(mockUser);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('should not retry 4xx client errors', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 3 });
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ code: 'invalid.request' }),
      });

      await expect(retryApi.getMe()).rejects.toThrow(MaxApiError);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should NOT retry a 502 on a non-idempotent POST (duplicate-send risk)', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 3 });
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: { get: () => null },
        json: async () => ({ code: 'bad.gateway' }),
      });

      await expect(retryApi.sendMessage({ text: 'hi' }, { chat_id: 1 })).rejects.toThrow(
        MaxApiError,
      );
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should retry a 502 on an idempotent GET', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 2 });
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 502,
          headers: { get: () => null },
          json: async () => ({}),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ user_id: 1, first_name: 'Bot', is_bot: true }),
        });

      await retryApi.getMe();
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('should retry 429 even on a non-idempotent POST (request was rejected)', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 2 });
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({}),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { body: { mid: 'm' }, timestamp: 1, recipient: { chat_id: 1 } },
          }),
        });

      await retryApi.sendMessage({ text: 'hi' }, { chat_id: 1 });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('getUpdates never retries (polling loop owns retries)', async () => {
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 3 });
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: { get: () => null },
        json: async () => ({}),
      });

      await expect(retryApi.getUpdates({ timeout: 30 })).rejects.toThrow(MaxApiError);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should expose the MAX error code on MaxApiError', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ code: 'attachment.not.ready', message: 'processing' }),
      });

      const err = await api.getMe().catch((e) => e as MaxApiError);
      expect(err).toBeInstanceOf(MaxApiError);
      expect((err as MaxApiError).code).toBe('attachment.not.ready');
    });

    it('logs the MAX error code of every failed attempt', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const retryApi = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 2 });
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({ code: 'too.many.requests', message: 'Too many requests' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ user_id: 1, first_name: 'Bot', is_bot: true }),
        });

      await retryApi.getMe();
      expect(error).toHaveBeenCalledWith('[MAX API] GET /me → 429 (code=too.many.requests)');
    });
  });

  describe('error log', () => {
    let logged: string[];

    beforeEach(() => {
      logged = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    });

    it('logs and throws the MAX code and message key, never the message text or request body', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          code: 'proto.payload',
          message: 'Key: errors.process.attachment.movie.not.owner',
        }),
      });

      const err = (await api
        .sendMessage({ text: 'private text' }, { chat_id: 1 })
        .catch((e: unknown) => e)) as MaxApiError;

      const summary =
        'POST /messages → 400 (code=proto.payload key=errors.process.attachment.movie.not.owner)';
      expect(logged).toEqual([`[MAX API] ${summary}`]);
      expect(err.message).toBe(`MAX API ${summary}`);
      expect(err.code).toBe('proto.payload');
      expect(logged.join('\n')).not.toContain('private text');
    });

    it('leaves a free-form message out: it may echo the request', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ code: 'proto.payload', message: 'Invalid text: private text' }),
      });

      await api.sendMessage({ text: 'private text' }, { chat_id: 1 }).catch(() => {});

      expect(logged).toEqual(['[MAX API] POST /messages → 400 (code=proto.payload)']);
    });

    it('logs only method, path and status for an empty, non-JSON or code-less body', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => {
            throw new SyntaxError('Unexpected end of JSON input');
          },
        })
        .mockResolvedValueOnce({ ok: false, status: 404, json: async () => 'Not Found' })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => ({ code: 'bad\ncode', message: 'Key: errors.a b' }),
        });

      for (let i = 0; i < 3; i += 1) {
        const err = (await api.getMe().catch((e: unknown) => e)) as MaxApiError;
        expect(err.message).toBe('MAX API GET /me → 404');
      }
      expect(logged).toEqual(Array(3).fill('[MAX API] GET /me → 404'));
    });

    it('describes a raw or parsed error body by its code and key only', () => {
      expect(describeMaxErrorBody('{"code":"verify.token","message":"No access token"}')).toBe(
        'code=verify.token',
      );
      expect(describeMaxErrorBody({ code: 'attachment.not.ready', message: 'Key: errors.x' })).toBe(
        'code=attachment.not.ready key=errors.x',
      );
      expect(describeMaxErrorBody(`{"code":"${'a'.repeat(65)}"}`)).toBe('');
      expect(describeMaxErrorBody('<html>502</html>')).toBe('');
      expect(describeMaxErrorBody('')).toBe('');
      expect(describeMaxErrorBody(null)).toBe('');
      expect(describeMaxErrorBody(['proto.payload'])).toBe('');
    });

    it('puts the MAX code of a refused upload into the error', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ url: 'https://upload.max.ru/u' }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: async () => '{"code":"upload.error","message":"Bad file report.pdf"}',
        });

      const err = (await api
        .uploadMedia('file', Buffer.from('x'), 'application/pdf', 'report.pdf')
        .catch((e: unknown) => e)) as MaxApiError;

      expect(err.message).toBe('MAX media upload failed: 400 (code=upload.error)');
    });
  });

  describe('base URL', () => {
    it('should default to platform-api2.max.ru (platform-api dies 2026-07-19)', async () => {
      const defaultApi = new MaxApi({ token: MOCK_TOKEN });
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ user_id: 1, first_name: 'Bot', is_bot: true }),
      });

      await defaultApi.getMe();
      const [url] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
      expect(url.startsWith('https://platform-api2.max.ru/')).toBe(true);
    });
  });

  describe('uploadMedia', () => {
    it('should upload curl-style multipart with explicit content length', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ url: 'https://upload.max.ru/u', token: 'upload-token' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({}),
        });

      const result = await api.uploadMedia('video', Buffer.from('fake-video'), 'video/mp4');

      expect(result.token).toBe('upload-token');
      expect(global.fetch).toHaveBeenCalledTimes(2);

      const [, uploadInit] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[1] as [
        string,
        { headers: Record<string, string>; body: Buffer; method: string },
      ];
      expect(uploadInit.method).toBe('POST');
      expect(uploadInit.headers['Content-Type']).toMatch(
        /^multipart\/form-data; boundary=----openclaw-max-/,
      );
      expect(uploadInit.headers['Content-Length']).toBe(String(uploadInit.body.byteLength));
      expect(Buffer.isBuffer(uploadInit.body)).toBe(true);
      expect(uploadInit.body.toString('utf8')).toContain(
        'Content-Disposition: form-data; name="data"; filename="file"',
      );
      expect(uploadInit.body.toString('utf8')).toContain('Content-Type: video/mp4');
    });
  });

  describe('webhook subscriptions', () => {
    it('should subscribe to webhook', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await api.subscribe({
        url: 'https://example.com/webhook',
        secret: 'my-secret',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/subscriptions'),
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
        }),
      );
    });

    it('should unsubscribe from webhook', async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await api.unsubscribe('https://example.com/webhook');

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/subscriptions'),
        expect.objectContaining({
          method: 'DELETE',
          redirect: 'error',
        }),
      );
    });

    it('does not replay a one-shot DELETE when fetch rejects a redirect', async () => {
      const once = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, retryAttempts: 1 });
      const redirectError = new TypeError('fetch failed');
      global.fetch = vi.fn().mockRejectedValue(redirectError);

      await expect(once.unsubscribe('https://example.com/webhook')).rejects.toBe(redirectError);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/subscriptions'),
        expect.objectContaining({ method: 'DELETE', redirect: 'error' }),
      );
    });

    it('should get subscriptions list', async () => {
      const mockSubs = {
        subscriptions: [{ url: 'https://example.com/webhook', time: Date.now() }],
      };

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => mockSubs,
      });

      const result = await api.getSubscriptions();
      expect(result.subscriptions).toHaveLength(1);
      expect(vi.mocked(global.fetch).mock.calls[0]?.[1]).not.toHaveProperty('redirect');
    });
  });

  describe('timeout handling', () => {
    it('should abort request on timeout', async () => {
      const slowApi = new MaxApi({ token: MOCK_TOKEN, timeoutMs: 100 });

      global.fetch = vi
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 500)));

      await expect(slowApi.getMe()).rejects.toThrow();
    });

    it('converts our own deadline into a typed MaxRequestTimeoutError', async () => {
      const slowApi = new MaxApi({ token: MOCK_TOKEN, timeoutMs: 20 });

      global.fetch = vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            (init as { signal: AbortSignal }).signal.addEventListener('abort', () => {
              reject(
                Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
              );
            });
          }),
      ) as unknown as typeof fetch;

      await expect(slowApi.getMe()).rejects.toBeInstanceOf(MaxRequestTimeoutError);
    });

    it('does not auto-retry a POST /messages that hit the client deadline (duplicate-safe)', async () => {
      const retryApi = new MaxApi({
        token: MOCK_TOKEN,
        baseUrl: MOCK_BASE_URL,
        retryAttempts: 3,
        timeoutMs: 20,
      });

      const fetchMock = vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            (init as { signal: AbortSignal }).signal.addEventListener('abort', () => {
              reject(
                Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
              );
            });
          }),
      );
      global.fetch = fetchMock as unknown as typeof fetch;

      await expect(retryApi.sendMessage({ text: 'hi' }, { chat_id: 1 })).rejects.toBeInstanceOf(
        MaxRequestTimeoutError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('per-chat send limiter (2 messages/s)', () => {
  afterEach(() => vi.useRealTimers());

  it('lets two sends into a chat through at once and delays the third by the window', async () => {
    vi.useFakeTimers();
    const { MaxChatSendLimiter, MAX_SENDS_PER_CHAT_PER_SECOND } = await import('./api.js');
    expect(MAX_SENDS_PER_CHAT_PER_SECOND).toBe(2);
    const limiter = new MaxChatSendLimiter();
    const done: number[] = [];
    const start = Date.now();
    for (let i = 0; i < 5; i += 1)
      void limiter.acquire('chat-a').then(() => done.push(Date.now() - start));
    void limiter.acquire('chat-b').then(() => done.push(-1));

    const chatA = () => done.filter((t) => t >= 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(chatA()).toEqual([0, 0]);
    expect(done).toContain(-1); // another chat is not held back
    await vi.advanceTimersByTimeAsync(999);
    expect(chatA()).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(chatA()).toEqual([0, 0, 1000, 1000]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(chatA()).toEqual([0, 0, 1000, 1000, 2000]);
  });

  it('throttles POST /messages per chat and bot, not other requests', async () => {
    vi.useFakeTimers();
    const { MaxChatSendLimiter } = await import('./api.js');
    const sendLimiter = new MaxChatSendLimiter();
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method} ${new URL(url).pathname}${new URL(url).search}`);
      return { ok: true, status: 200, json: async () => ({ message: { body: { mid: 'm' } } }) };
    }) as never;
    const api = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, sendLimiter });
    const otherBot = new MaxApi({ token: 'other-token', baseUrl: MOCK_BASE_URL, sendLimiter });

    const sends = [1, 2, 3].map((n) => api.sendMessage({ text: String(n) }, { chat_id: 10 }));
    void otherBot.sendMessage({ text: 'x' }, { chat_id: 10 });
    void api.sendMessage({ text: 'u' }, { user_id: 5 });
    void api.getMe();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((c) => c === 'POST /messages?chat_id=10')).toHaveLength(3); // 2 + other bot
    expect(calls).toContain('POST /messages?user_id=5');
    expect(calls).toContain('GET /me');

    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(sends);
    expect(calls.filter((c) => c === 'POST /messages?chat_id=10')).toHaveLength(4);
  });

  it('can be disabled with sendLimiter: null', async () => {
    vi.useFakeTimers();
    global.fetch = vi.fn(async () => Response.json({ message: { body: { mid: 'm' } } }));
    const api = new MaxApi({ token: MOCK_TOKEN, baseUrl: MOCK_BASE_URL, sendLimiter: null });
    await Promise.all([1, 2, 3, 4].map(() => api.sendMessage({ text: 't' }, { chat_id: 1 })));
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });
});
