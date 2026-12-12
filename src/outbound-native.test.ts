import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolvePinnedHostnameWithPolicy } from 'openclaw/plugin-sdk/ssrf-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { maxMessageActions } from './actions.js';
import { MaxApi, MaxApiError } from './api.js';
import { MAX_MEDIA_TOOL_SCHEMA } from './outbound/action-options.js';

const cfg = { channels: { max: { botToken: 'test-token' } } };
const url = 'https://news.example/article?lang=ru';
const html = '  <b>## title</b>\n==not markdown==  ';
const geo = { type: 'request_geo_location', text: 'Location', quick: true };
const one = { buffer: 'eA==', filename: 'image.jpg' };
const current = {
  currentChannelProvider: 'max',
  currentChannelId: 'max:-7',
  currentChatType: 'group',
};
function act(action: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return maxMessageActions.handleAction!({
    cfg,
    senderIsOwner: true,
    action,
    params: { target: '-7', ...params },
    ...extra,
  } as never);
}
function edit(params: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return act('edit', { messageId: 'mid.1', ...params }, extra);
}
const api = MaxApi.prototype;
beforeEach(() => {
  vi.spyOn(api, 'sendMessage').mockResolvedValue({ message: { body: { mid: 'm' } } } as never);
  vi.spyOn(api, 'editMessage').mockResolvedValue({ success: true });
  vi.spyOn(api, 'uploadMedia').mockImplementation(async (type) => ({ token: `uploaded:${type}` }));
  vi.spyOn(api, 'sendAction').mockResolvedValue({ success: true });
  vi.spyOn(api, 'getMessageById').mockResolvedValue({
    recipient: { chat_id: -7, chat_type: 'chat' },
    body: {
      mid: 'mid.1',
      attachments: [
        { type: 'image', payload: { token: 'keep', url: 'https://expired.example' } },
        { type: 'inline_keyboard', payload: { buttons: [] } },
      ],
    },
  } as never);
});
afterEach(() => vi.restoreAllMocks());

describe('native MAX message fields', () => {
  it('contributes namespaced properties without replacing the SDK media schema', () => {
    expect(MAX_MEDIA_TOOL_SCHEMA.visibility).toBe('all-configured');
    expect(MAX_MEDIA_TOOL_SCHEMA.properties.maxButtons.items.items.properties.quick.type).toBe(
      'boolean',
    );
    expect(Object.keys(MAX_MEDIA_TOOL_SCHEMA.properties).sort()).toEqual([
      'maxButtons',
      'maxFormat',
      'maxShareUrl',
    ]);
  });
  it('exposes native options together with read and forward fields in the SDK adapter', () => {
    const description = maxMessageActions.describeMessageTool!({ cfg } as never)!;
    const schema = description.schema;
    const fields = Object.assign(
      {},
      ...(Array.isArray(schema) ? schema : [schema]).map((part) => part?.properties),
    );
    for (const key of ['maxFormat', 'maxButtons', 'maxShareUrl', 'maxView', 'maxForward']) {
      expect(fields).toHaveProperty(key);
    }
    expect(fields).not.toHaveProperty('maxConfirm');
  });
  it('sends an explicit share, not the linked page as media; keeps reply and caption', async () => {
    await act('sendAttachment', { maxShareUrl: url });
    await act('send', { message: html, maxShareUrl: url, maxFormat: 'html', replyTo: 'mid.q' });
    const [card, captioned] = vi.mocked(api.sendMessage).mock.calls.map(([body]) => body);
    expect(card).toEqual({ attachments: [{ type: 'share', payload: { url } }] });
    expect(captioned).toMatchObject({
      ...card,
      text: html,
      format: 'html',
      link: { type: 'reply', mid: 'mid.q' },
    });
    expect(api.uploadMedia).not.toHaveBeenCalled();
  });
  it.each([
    { maxShareUrl: 'file:///etc/hosts' },
    { maxShareUrl: 'https://x:pw@example.org/' },
    { maxShareUrl: 'http://127.0.0.1/' },
    { maxShareUrl: url, ...one },
    { maxShareUrl: url, stickerId: 'x' },
    { maxShareUrl: url, forceDocument: true },
    { attachments: [{ type: 'share', url }] },
    { quick: true },
    { maxFormat: 'html', presentation: { blocks: [{ type: 'text', text: 'X' }] } },
    { maxFormat: 'rtf' },
    { maxButtons: [[{ ...geo, quick: 'false' }]] },
    { maxButtons: [[{ ...geo, type: 'callback' }]] },
  ])('refuses invalid options before sending %j', async (params) => {
    await expect(act('send', { message: 'do not send just text', ...params })).rejects.toThrow();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.uploadMedia).not.toHaveBeenCalled();
  });
  it.each([{ maxShareUrl: url }, { message: 'do not redirect' }])(
    'does not reinterpret a refused chat as a user: %j',
    async (params) => {
      vi.mocked(api.sendMessage).mockRejectedValueOnce(
        new MaxApiError('unknown chat', 404, { code: 'dialog.not.found', message: 'unknown' }),
      );
      await expect(act('send', { target: '12345', ...params })).rejects.toThrow('unknown chat');
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.sendMessage).mock.calls[0][1]).toEqual({ chat_id: 12345 });
    },
  );
  it('counts the keyboard in the last album without dropping media', async () => {
    await act('sendAttachment', {
      attachments: Array.from({ length: 12 }, () => one),
      maxButtons: [[geo]],
    });
    const sent = vi.mocked(api.sendMessage).mock.calls.map(([body]) => body.attachments);
    expect(sent.map((a) => a?.length)).toEqual([11, 2]);
    expect(sent.flat().filter((a) => a?.type === 'image')).toHaveLength(12);
    expect(sent[1]?.at(-1)?.type).toBe('inline_keyboard');
  });
  it('checks DNS and scope before any share', async () => {
    const dns = vi.mocked(resolvePinnedHostnameWithPolicy);
    dns.mockClear();
    await expect(
      act(
        'sendAttachment',
        { maxShareUrl: url },
        {
          senderIsOwner: false,
          toolContext: { ...current, currentChannelId: 'max:-9' },
          cfg: { channels: { max: { botToken: 'token', actionScope: 'current' } } },
        },
      ),
    ).rejects.toThrow(/refused/);
    expect(dns).not.toHaveBeenCalled();
    dns.mockRejectedValueOnce(new Error('private address'));
    await expect(act('sendAttachment', { maxShareUrl: url })).rejects.toThrow(/public HTTP/);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
  it('passes HTML without Markdown conversion on text and media, and explicit quick booleans only on geo', async () => {
    await act('send', {
      message: html,
      maxFormat: 'html',
      maxButtons: [[geo, { ...geo, quick: false }]],
    });
    await act('sendAttachment', { caption: html, maxFormat: 'html', ...one });
    const [text, caption] = vi.mocked(api.sendMessage).mock.calls.map(([body]) => body);
    for (const body of [text, caption]) expect(body).toMatchObject({ text: html, format: 'html' });
    expect(text.attachments).toEqual([
      { type: 'inline_keyboard', payload: { buttons: [[geo, { ...geo, quick: false }]] } },
    ]);
  });
  it('does not send a rejected share as a file, bare URL or caption', async () => {
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new MaxApiError('bad share', 400));
    await expect(act('send', { message: 'caption', maxShareUrl: url })).rejects.toThrow(
      'bad share',
    );
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.uploadMedia).not.toHaveBeenCalled();
  });
  it('neither splits HTML tags nor retries rejected markup as plain text', async () => {
    await expect(act('send', { message: 'a'.repeat(4001), maxFormat: 'html' })).rejects.toThrow(
      /single message/,
    );
    vi.mocked(api.sendMessage).mockRejectedValueOnce(new MaxApiError('bad html', 400));
    await expect(act('send', { message: html, maxFormat: 'html' })).rejects.toThrow('bad html');
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('atomic MAX edits', () => {
  it('distinguishes unchanged, cleared and replaced attachments; does not inject blank text', async () => {
    await edit({ message: html, maxFormat: 'html', attachments: null });
    await edit({ attachments: [] });
    await edit({ maxShareUrl: url });
    await edit({ message: 'caption', ...one, maxButtons: [[geo]] });
    expect(vi.mocked(api.editMessage).mock.calls.map(([, body]) => body)).toEqual([
      { text: html, format: 'html' },
      { attachments: [] },
      { attachments: [{ type: 'share', payload: { url } }] },
      {
        text: 'caption',
        format: 'markdown',
        attachments: [
          { type: 'image', payload: { token: 'uploaded:image' } },
          { type: 'inline_keyboard', payload: { buttons: [[geo]] } },
        ],
      },
    ]);
    expect(api.getMessageById).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
  it('replaces or removes a keyboard without deleting the photo or replaying metadata', async () => {
    await edit({ buttons: [[geo]] });
    await edit({ maxButtons: [] });
    const photo = { type: 'image', payload: { token: 'keep' } };
    expect(vi.mocked(api.editMessage).mock.calls.map(([, body]) => body.attachments)).toEqual([
      [photo, { type: 'inline_keyboard', payload: { buttons: [[geo]] } }],
      [photo],
    ]);
    vi.mocked(api.getMessageById).mockResolvedValueOnce({
      body: { mid: 'mid.1', attachments: [{ type: 'contact' }] },
    } as never);
    await expect(edit({ maxButtons: [] })).rejects.toThrow(/Cannot keep/);
    expect(api.editMessage).toHaveBeenCalledTimes(2);
  });
  it.each([
    { attachments: [{}] },
    {
      attachments: Array.from({ length: 12 }, (_, i) => ({
        media: `https://img.example/${i}.png`,
      })),
      maxButtons: [[geo]],
    },
    { attachments: [one, { type: 'unsupported', ...one }] },
    { attachments: [{ ...one, filename: 'a.pdf' }, one] },
    { maxButtons: [[{ ...geo, type: 'unknown' }]] },
    { maxButtons: [[]] },
    { presentation: { blocks: [] } },
    { media: ' ' },
    { replyTo: 'foreign' },
    { maxFormat: 'plain' },
  ])('does not make a partial edit for %j', async (params) => {
    await expect(edit({ message: 'valid text', ...params })).rejects.toThrow();
    expect(api.editMessage).not.toHaveBeenCalled();
    expect(api.uploadMedia).not.toHaveBeenCalled();
  });
  it('checks the actual message scope before media; uses the host roots for every replacement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'max-edit-'));
    const media = join(root, 'inside.jpg');
    const escape = join(root, 'escape.jpg');
    writeFileSync(media, 'img');
    symlinkSync('/etc/hostname', escape);
    const ctx = { mediaLocalRoots: [root] };
    await expect(
      edit(
        { media },
        {
          ...ctx,
          senderIsOwner: false,
          toolContext: { ...current, currentChannelId: 'max:-9' },
          cfg: { channels: { max: { botToken: 'token', actionScope: 'current' } } },
        },
      ),
    ).rejects.toThrow(/refused/);
    expect(api.uploadMedia).not.toHaveBeenCalled();
    await expect(edit({ attachments: [{ media }, { media: escape }] }, ctx)).rejects.toThrow(
      /allowed directory/,
    );
    expect(api.editMessage).not.toHaveBeenCalled();
    await edit({ attachments: [{ media }, { media: 'https://img.example/b.png' }] }, ctx);
    expect(api.editMessage).toHaveBeenCalledWith('mid.1', {
      attachments: [
        { type: 'image', payload: { token: 'uploaded:image' } },
        { type: 'image', payload: { url: 'https://img.example/b.png' } },
      ],
    });
  });
  it('never retries a rejected replacement as a text edit or sends another message', async () => {
    vi.mocked(api.editMessage).mockRejectedValueOnce(new MaxApiError('bad attachment', 400));
    await expect(edit({ message: 'caption', ...one })).rejects.toThrow('bad attachment');
    expect(api.uploadMedia).toHaveBeenCalledTimes(1);
    expect(api.editMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});

describe('MAX upload status', () => {
  it.each([
    ['jpg', 'photo'],
    ['mp4', 'video'],
    ['ogg', 'audio'],
    ['pdf', 'file'],
  ])('announces %s once before upload and ignores indicator failure', async (ext, name) => {
    vi.mocked(api.sendAction).mockRejectedValueOnce(new Error('no indicator'));
    await act('sendAttachment', { ...one, filename: `a.${ext}` }, { toolContext: current });
    expect(api.sendAction).toHaveBeenCalledWith(-7, `sending_${name}`, {
      timeoutMs: 1500,
      retryAttempts: 0,
    });
    expect(api.sendAction).toHaveBeenCalledTimes(1);
    expect(api.sendAction).toHaveBeenCalledBefore(vi.mocked(api.uploadMedia));
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
  it('skips unknown, user, channel and direct-image targets; emits only once for an album', async () => {
    await act('sendAttachment', one);
    await act('sendAttachment', { ...one, target: 'user:12' }, { toolContext: current });
    await act('sendAttachment', one, { toolContext: { ...current, currentChatType: 'channel' } });
    await act('sendAttachment', { media: 'https://img.example/a.png' }, { toolContext: current });
    expect(api.sendAction).not.toHaveBeenCalled();
    await act(
      'send',
      { message: '', attachments: [one, { ...one, filename: 'b.mp4' }] },
      { toolContext: current },
    );
    expect(api.sendAction).toHaveBeenCalledTimes(1);
  });
});
