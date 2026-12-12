import { isChannelPartialDeliveryError } from 'openclaw/plugin-sdk/channel-inbound';
import { PlatformMessageNotDispatchedError } from 'openclaw/plugin-sdk/error-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { maxMessageActions } from './actions.js';
import { MaxApi } from './api.js';
import { maxOutboundAdapter } from './channel-outbound.js';
import { deliverMaxCommentReply, deliverMaxReply } from './deliver.js';
import { MaxUnconfirmedDeliveryError } from './delivery-confirmation.js';
import { setMaxRuntime } from './runtime.js';
import { sendMaxMediaMessage } from './send.js';

const cfg = { channels: { max: { botToken: 'mock', textChunkLimit: 5 } } };
const to = '-100';
const account = {
  accountId: 'default',
  token: 'mock',
  tokenSource: 'config' as const,
  enabled: true,
  config: {},
};
const text = 'firstsecondthird';
const payload = { text };
const chunks = () => ['first', 'second', 'third'];
const album = Array.from({ length: 13 }, (_, i) => `https://cdn.example.test/${i}.jpg`);
const receipt = (id: string) => Response.json({ message: { body: { mid: id } } });
const post = (body: unknown, status = 200) => Response.json(body, { status });

function queue(...responses: Response[]) {
  const fetch = vi.fn(async (_input: unknown, _init?: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected extra request');
    return response;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function send(extra = {}) {
  return maxOutboundAdapter.sendPayload!({ cfg, to, text, payload, ...extra } as never);
}
function act(params = {}, extra = {}) {
  return maxMessageActions.handleAction!({
    cfg,
    channel: 'max',
    action: 'send',
    params: { target: to, message: text, ...params },
    senderIsOwner: true,
    ...extra,
  } as never);
}

beforeEach(() => {
  setMaxRuntime({
    config: { current: () => cfg },
    channel: {
      text: {
        chunkMarkdownText: chunks,
        chunkMarkdownTextWithMode: chunks,
        resolveChunkMode: () => 'length',
      },
    },
  } as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('direct SDK delivery and custody', () => {
  it('reports each mid before starting another operation and retains the first for pinning', async () => {
    vi.useFakeTimers();
    const fetch = queue(receipt('a'), receipt('b'), receipt('c'));
    const events: string[] = [];
    const result = send({
      onPlatformSendDispatch: async () => {
        events.push('dispatch');
      },
      assertDirectAdapterHandoff: () => events.push('check'),
      onDeliveryResult: async ({ messageId }: { messageId: string }) => {
        expect(fetch).toHaveBeenCalledTimes(events.filter((e) => e === 'dispatch').length);
        events.push(messageId);
      },
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toMatchObject({ messageId: 'a', meta: { messageIds: ['a', 'b', 'c'] } });
    expect(events).toEqual([
      'dispatch',
      'check',
      'a',
      'dispatch',
      'check',
      'b',
      'dispatch',
      'check',
      'c',
    ]);
  });

  it.each(['refused', 'unconfirmed', 'aborted', 'handoff lost', 'receipt hook failed'])(
    'preserves ID and stops on part two: %s',
    async (mode) => {
      const fetch = queue(receipt('a'), mode === 'refused' ? post({}, 403) : post({}));
      const controller = new AbortController();
      const onDeliveryResult = vi.fn(async () => {
        if (mode === 'aborted') controller.abort();
        if (mode === 'receipt hook failed') throw new Error('write failed');
      });
      const error = await send({
        signal: controller.signal,
        onDeliveryResult,
        assertDirectAdapterHandoff: () => {
          if (mode === 'handoff lost' && fetch.mock.calls.length) throw new Error('lost');
        },
      }).catch((err: unknown) => err);
      expect(isChannelPartialDeliveryError(error)).toBe(true);
      expect(error).toMatchObject({
        deliveryResult: { visibleReplySent: true, messageIds: ['a'] },
      });
      expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith({ channel: 'max', messageId: 'a' });
      expect(fetch).toHaveBeenCalledTimes(mode === 'refused' || mode === 'unconfirmed' ? 2 : 1);
    },
  );

  it('reports albums immediately and never retries a 5xx by uploading the images', async () => {
    const onDeliveryResult = vi.fn();
    const fetch = queue(receipt('album'), post({ code: 'attachment.not.ready' }, 503));
    await expect(
      send({ payload: { mediaUrls: album }, text: '', onDeliveryResult }),
    ).rejects.toMatchObject({
      deliveryResult: { messageIds: ['album'] },
    });
    expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith({
      channel: 'max',
      messageId: 'album',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 502 chat.not.found against user_id', async () => {
    const fetch = queue(post({ code: 'chat.not.found' }, 502));
    await expect(send({ to: '123' })).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not silently replay a timed-out POST with lower-level retries enabled', async () => {
    vi.useFakeTimers();
    const accepted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        accepted.push(String(init.body));
        return {
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('timeout', 'AbortError')),
                { once: true },
              );
            }),
        };
      }),
    );
    const api = new MaxApi({ token: 'test', retryAttempts: 3, timeoutMs: 100 });
    const request = expect(
      api.sendMessage({ text: 'hello' }, { chat_id: 1 }),
    ).rejects.toMatchObject({ name: 'MaxRequestTimeoutError', phase: 'reading-body' });
    await vi.advanceTimersByTimeAsync(5000);
    await request;
    expect(accepted).toEqual([JSON.stringify({ text: 'hello' })]);
  });

  it('rechecks custody after asynchronous dispatch preparation', async () => {
    const fetch = queue();
    const controller = new AbortController();
    await expect(
      send({ signal: controller.signal, onPlatformSendDispatch: async () => controller.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('waits after 429 and fences the retry after the delay', async () => {
    vi.useFakeTimers();
    const fetch = queue(Response.json({}, { status: 429, headers: { 'retry-after': '2' } }));
    const dispatch = vi.fn(async () => {});
    const assert = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('lost');
      });
    const api = new MaxApi({
      token: 'test',
      retryAttempts: 3,
      dispatch: { onPlatformSendDispatch: dispatch, assertDirectAdapterHandoff: assert },
    });
    const request = expect(api.sendMessage({ text: 'x' }, { chat_id: 1 })).rejects.toThrow('lost');
    await vi.advanceTimersByTimeAsync(1900);
    expect(assert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await request;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('hands off an exhausted long Retry-After without shortening the server delay', async () => {
    const fetch = queue(Response.json({}, { status: 429, headers: { 'retry-after': '90' } }));
    const api = new MaxApi({ token: 'test', retryAttempts: 2 });
    await expect(api.sendMessage({ text: 'x' }, { chat_id: 1 })).rejects.toMatchObject({
      retryAfterMs: 90000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([408, 500, 503])(
    'does not offer ambiguous HTTP %d to the queue for replay',
    async (status) => {
      const fetch = queue(post({}, status));
      const err = await send().catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
      expect(err).toMatchObject({ status });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([403, 429, 200])('classifies a proven refusal (%d) for the queue', async (status) => {
    const fetch = queue(post({ success: false }, status));
    const err = await send().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformMessageNotDispatchedError);
    expect(err).toMatchObject({ retryable: status === 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('MAX actions and automatic replies', () => {
  it('returns all confirmed text parts from a direct action', async () => {
    vi.useFakeTimers();
    queue(receipt('a'), receipt('b'), receipt('c'));
    const result = act();
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toMatchObject({
      details: { ok: true, messageId: 'a', messageIds: ['a', 'b', 'c'] },
    });
  });

  it.each(['text', 'album'])('does not report a failed %s action as successful', async (kind) => {
    const fetch = queue(receipt('a'), post({}));
    const result = await act(
      kind === 'album' ? { attachments: album.map((url) => ({ url })) } : {},
    );
    expect(result).toMatchObject({
      details: { ok: false, outcome: 'partial', messageId: 'a', messageIds: ['a'] },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stops an automatic reply after an ambiguous second chunk', async () => {
    const fetch = queue(receipt('a'), post({}));
    await expect(
      deliverMaxReply({ account, chatId: to, config: cfg, payload: { text, mediaUrls: album } }),
    ).rejects.toMatchObject({ deliveryResult: { messageIds: ['a'], content: 'first' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never counts a malformed callback answer as visible or sends it again as text', async () => {
    const fetch = queue(post({}));
    const statusSink = vi.fn();
    await expect(
      deliverMaxReply({
        account,
        chatId: to,
        config: cfg,
        payload,
        callbackId: 'press',
        statusSink,
      }),
    ).rejects.toThrow(MaxUnconfirmedDeliveryError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain('/answers');
    expect(statusSink).not.toHaveBeenCalled();
  });

  it('retains the first comment mid without falling back to the channel', async () => {
    const fetch = queue(receipt('comment'), post({ message: { body: { mid: ' ' } } }));
    await expect(
      deliverMaxCommentReply({
        api: new MaxApi({ token: 'test' }),
        account,
        postId: 'mid.post',
        config: cfg,
        payload,
        kind: 'final',
      }),
    ).rejects.toMatchObject({ deliveryResult: { messageIds: ['comment'], content: 'first' } });
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/messages/mid.post/comments',
      '/messages/mid.post/comments',
    ]);
  });

  it('stops a media send after upload if cancellation won the race', async () => {
    const fetch = queue();
    const controller = new AbortController();
    vi.spyOn(MaxApi.prototype, 'uploadMedia').mockImplementation(async () => {
      controller.abort();
      return { token: 'attachment' };
    });
    await expect(
      sendMaxMediaMessage(
        to,
        '',
        { buffer: Buffer.from('x'), fileName: 'doc.pdf', contentType: 'application/pdf' },
        { token: 'test', dispatch: { signal: controller.signal } },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
