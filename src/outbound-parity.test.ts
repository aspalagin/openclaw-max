import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveMaxAccount } from './accounts.js';
import { maxMessageActions } from './actions.js';
import { MaxApi } from './api.js';
import { maxOutboundAdapter } from './channel-outbound.js';
import { deliverMaxReply } from './deliver.js';
import { setMaxRuntime } from './runtime.js';
import type * as SendModule from './send.js';
import { sendMaxMediaGroup } from './send.js';

// Keep the facade substitutable, including from the extracted action handlers.
vi.mock('./send.js', async (importOriginal) => ({
  ...(await importOriginal<typeof SendModule>()),
  sendMaxMediaGroup: vi.fn(),
}));

const cfg = {
  channels: {
    max: {
      botToken: 'mock',
      textChunkLimit: 8,
      notify: false,
      disableLinkPreview: true,
      mediaMaxMb: 3,
    },
  },
};
const to = 'max:user:77';
const buttons = [[{ text: 'Yes', callback_data: 'ok' }]];
const mediaUrls = ['/root-a/a.jpg', '/root-a/b.mp4'];
const mediaLocalRoots = ['/root-a'];
const split = (text: string, limit: number) =>
  text.length > limit ? [text.slice(0, limit), text.slice(limit)] : [text];

function act(params: Record<string, unknown>, action = 'send') {
  return maxMessageActions.handleAction!({
    cfg,
    channel: 'max',
    action,
    senderIsOwner: true,
    mediaLocalRoots,
    params: { to, ...params },
  } as never);
}
function direct(text: string, extra = {}) {
  return maxOutboundAdapter.sendPayload!({
    cfg,
    to,
    text,
    mediaLocalRoots,
    payload: { text, ...extra },
  } as never);
}
function reply(payload: Parameters<typeof deliverMaxReply>[0]['payload']) {
  return deliverMaxReply({
    config: cfg,
    account: resolveMaxAccount({ cfg }),
    chatId: to,
    payload,
    localMedia: { mediaLocalRoots },
  });
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('unexpected network request');
    }),
  );
  setMaxRuntime({
    config: { current: () => cfg },
    channel: {
      text: {
        chunkMarkdownText: split,
        chunkMarkdownTextWithMode: split,
        resolveChunkMode: () => 'length',
      },
    },
  } as never);
  vi.spyOn(MaxApi.prototype, 'sendMessage').mockResolvedValue({
    message: { body: { mid: 'mid.sent' }, recipient: { user_id: 77 }, timestamp: 1 },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('MAX outbound parity', () => {
  it('uses the same user discriminator, account flags, chunks and last keyboard for all adapters', async () => {
    const text = 'abcdefgh1234';
    const channelData = { max: { buttons } };
    const sent = vi.mocked(MaxApi.prototype.sendMessage);
    await act({ message: text, buttons });
    await direct(text, { channelData });
    await reply({ text, channelData });
    const calls = sent.mock.calls;
    expect(calls).toHaveLength(6);
    expect(calls.slice(2, 4)).toEqual(calls.slice(0, 2));
    expect(calls.slice(4)).toEqual(calls.slice(0, 2));
    expect(calls[0]).toEqual([
      { text: 'abcdefgh', format: 'markdown', notify: false },
      { user_id: 77, disable_link_preview: true },
    ]);
    expect(calls[1][0]).toMatchObject({
      text: '1234',
      attachments: [
        {
          type: 'inline_keyboard',
          payload: { buttons: [[{ text: 'Yes', type: 'callback', payload: 'ok' }]] },
        },
      ],
    });
  });

  it('chunks an unprepared sendText like sendPayload, recording each receipt in order', async () => {
    const text = 'abcdefgh1234';
    const sent = vi.mocked(MaxApi.prototype.sendMessage);
    const onDeliveryResult = vi.fn();
    await maxOutboundAdapter.sendText!({ cfg, to, text, onDeliveryResult } as never);
    const first = sent.mock.calls.slice();
    expect(first).toHaveLength(2);
    expect(onDeliveryResult).toHaveBeenCalledTimes(2);
    expect(onDeliveryResult.mock.invocationCallOrder[0]).toBeLessThan(
      sent.mock.invocationCallOrder[1],
    );
    sent.mockClear();
    await direct(text);
    expect(sent.mock.calls).toEqual(first);
  });

  it('renders direct tool and core presentations to identical MAX messages', async () => {
    const presentation = { blocks: [{ type: 'buttons', buttons: [{ label: 'Go', value: 'go' }] }] };
    const sent = vi.mocked(MaxApi.prototype.sendMessage);
    await act({ message: 'Hi', presentation });
    const tool = sent.mock.calls.slice();
    sent.mockClear();
    await direct('Hi', { presentation });
    expect(sent.mock.calls).toEqual(tool);
    expect(tool.at(-1)?.[0].attachments).toMatchObject([{ type: 'inline_keyboard' }]);
  });

  it('keeps the host roots, voice preference, byte limit and order on every album path', async () => {
    const albums = vi.mocked(sendMaxMediaGroup);
    albums.mockImplementation(async (_to, _text, _sources, opts) => {
      await opts?.onConfirmed?.('mid.album');
      return { messageIds: ['mid.album'] };
    });
    const attachments = mediaUrls.map((media) => ({ media }));
    await act({ message: '', attachments, buttons, asVoice: 'true' });
    await act({ attachments, buttons, audioAsVoice: true }, 'sendAttachment');
    await direct('', { mediaUrls, channelData: { max: { buttons } }, audioAsVoice: true });
    await reply({ mediaUrls, audioAsVoice: true });
    expect(albums).toHaveBeenCalledTimes(4);
    for (const call of albums.mock.calls.slice(0, 3)) {
      expect(call[3]?.buttons).toMatchObject(buttons);
    }
    for (const [, caption, sources, opts] of albums.mock.calls) {
      expect(caption).toBe('');
      expect(sources).toEqual(mediaUrls);
      expect(opts).toMatchObject({
        mediaMaxBytes: 3 * 1024 * 1024,
        localMedia: { mediaLocalRoots },
        asVoice: true,
        notify: false,
        disableLinkPreview: true,
      });
    }
  });

  it('rejects the same out-of-scope recipient before tool, preparation or album dispatch', async () => {
    const restricted = { channels: { max: { botToken: 'mock', actionScope: 'current' } } };
    const ctx = {
      cfg: restricted,
      channel: 'max',
      toolContext: { currentChannelId: 'max:-8' },
      action: 'send',
      params: { target: to, message: 'Hi' },
    };
    await expect(
      maxMessageActions.prepareSendPayload!({
        ctx,
        to,
        payload: { presentation: { blocks: [{ type: 'text', text: 'Hi' }] } },
      } as never),
    ).rejects.toThrow('actionScope');
    for (const action of ['send', 'sendAttachment', 'sticker']) {
      await expect(
        maxMessageActions.handleAction!({
          ...ctx,
          action,
          params: { ...ctx.params, attachments: mediaUrls.map((media) => ({ media })) },
        } as never),
      ).rejects.toThrow('actionScope');
    }
    expect(sendMaxMediaGroup).not.toHaveBeenCalled();
    expect(MaxApi.prototype.sendMessage).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
