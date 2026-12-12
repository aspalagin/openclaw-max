/**
 * Tests for the inbound pipeline: forwarded messages (link.type 'forward',
 * including forward-only messages with body = null) and reply quotes, over
 * both transports (polling dispatches updates directly, the webhook after
 * the JSON round trip).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MaxApi, type MaxUpdate } from './api.js';
import * as menus from './command-menu.js';
import { dispatchUpdate } from './dispatch.js';
import { setMaxRuntime } from './runtime.js';
import { runWithMaxTurnAdoption } from './turn-adoption.js';
import {
  handleMaxWebhookRequest,
  maxUpdateDedupeKey,
  registerMaxWebhookTarget,
} from './webhook.js';

const SENDER = { user_id: 1001, first_name: 'Anna', is_bot: false };
const AUTHOR = { user_id: 2002, first_name: 'Ivan', last_name: 'Petrov', is_bot: false };
const DIALOG = { chat_id: 5005, chat_type: 'dialog' };
const GROUP = { chat_id: -7007, chat_type: 'chat' };
const IMAGE = { type: 'image', payload: { url: 'https://files.example.test/fwd.jpg' } };

function makeRuntime() {
  const dispatched: Record<string, unknown>[] = [];
  const fetchRemoteMedia = vi.fn(async ({ url }: { url: string }) => ({
    buffer: new Uint8Array([1, 2, 3]),
    contentType: 'image/jpeg',
    fileName: url.split('/').pop(),
  }));
  const saveMediaBuffer = vi.fn(async (_buf: Buffer, contentType: string) => ({
    path: '/tmp/media/inbound/fwd.jpg',
    contentType,
  }));
  const core = {
    channel: {
      pairing: { readAllowFromStore: vi.fn(async () => []) },
      routing: {
        resolveAgentRoute: vi.fn(({ peer }: { peer: { kind: string; id: string } }) => ({
          agentId: 'main',
          accountId: 'default',
          sessionKey: `agent:main:max:${peer.kind}:${peer.id}`,
        })),
      },
      session: {
        resolveStorePath: vi.fn(() => '/tmp/store'),
        readSessionUpdatedAt: vi.fn(() => undefined),
        recordSessionMetaFromInbound: vi.fn(async () => undefined),
      },
      media: { fetchRemoteMedia, saveMediaBuffer },
      text: {
        resolveChunkMode: vi.fn(() => 'length'),
        chunkMarkdownTextWithMode: vi.fn((text: string) => [text]),
      },
      reply: {
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }: { body: string }) => body),
        finalizeInboundContext: (ctx: Record<string, unknown>) => ctx,
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(
          async ({ ctx }: { ctx: Record<string, unknown> }) => {
            dispatched.push(ctx);
          },
        ),
      },
    },
  };
  return { core, dispatched, fetchRemoteMedia };
}

function makeOpts(accountConfig: Record<string, unknown> = {}) {
  return {
    api: {
      sendAction: vi.fn(async () => ({ success: true })),
      getVideoInfo: vi.fn(),
      getMessages: vi.fn(),
    },
    account: {
      accountId: 'default',
      enabled: true,
      token: 'test-token',
      tokenSource: 'config' as const,
      config: { dmPolicy: 'allowlist', allowFrom: ['1001'], markSeen: false, ...accountConfig },
    },
    config: { channels: {} },
    abortSignal: new AbortController().signal,
    botUserId: 9009,
    botUsername: 'test_bot',
  };
}

function created(message: Record<string, unknown>, timestamp = 1790000000000): MaxUpdate {
  return {
    update_type: 'message_created',
    timestamp,
    message: { sender: SENDER, recipient: DIALOG, timestamp, ...message },
  } as unknown as MaxUpdate;
}

function forwardLink(message: Record<string, unknown>, sender: unknown = AUTHOR) {
  return {
    type: 'forward',
    sender,
    chat_id: 3003,
    message: { mid: 'mid.orig', seq: 1, ...message },
  };
}

describe('inbound addresses and command gates', () => {
  let runtime: ReturnType<typeof makeRuntime>;

  beforeEach(() => {
    runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
  });

  it('binds a DM to the sender, not the dialog or the forwarded author', async () => {
    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: '/think' }) }),
      makeOpts() as never,
    );
    expect(runtime.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(
      expect.objectContaining({ peer: { kind: 'direct', id: '1001' } }),
    );
    expect(runtime.dispatched[0]).toMatchObject({
      SessionKey: 'agent:main:max:direct:1001',
      SenderId: '1001',
      From: 'max:1001',
      To: 'max:5005',
      OriginatingTo: 'max:5005',
      CommandBody: '',
      MessageSid: 'link_5005_1790000000000_mid.orig',
    });
  });

  it('pairs by user_id even when chat_id is allowed, before loading own or forwarded files', async () => {
    const upsertPairingRequest = vi.fn(async () => ({ created: false }));
    Object.assign(runtime.core.channel.pairing, { upsertPairingRequest });
    await dispatchUpdate(
      created({
        body: { mid: 'mid.pair', attachments: [IMAGE] },
        link: forwardLink({ attachments: [IMAGE] }),
      }),
      makeOpts({ dmPolicy: 'pairing', allowFrom: [DIALOG.chat_id] }) as never,
    );
    expect(upsertPairingRequest).toHaveBeenCalledWith({
      channel: 'max',
      accountId: 'default',
      id: '1001',
      meta: { name: 'Anna' },
    });
    expect(runtime.fetchRemoteMedia).not.toHaveBeenCalled();
    expect(runtime.core.channel.session.resolveStorePath).not.toHaveBeenCalled();
    expect(runtime.dispatched).toHaveLength(0);
  });

  it('answers a stale menu press without recording a turn or dispatching it', async () => {
    const menu = vi.spyOn(menus, 'resolveMaxCommandMenu').mockResolvedValue({ kind: 'stale' });
    const opts = makeOpts();
    const answerCallback = vi.fn(async () => undefined);
    Object.assign(opts.api, { answerCallback });
    try {
      await dispatchUpdate(
        {
          ...created({ body: { mid: 'mid.menu', text: 'Choose' } }),
          update_type: 'message_callback',
          callback: {
            callback_id: 'cb.1',
            user: SENDER,
            timestamp: 1790000000000,
            payload: 'mxcmd1:/think old',
          },
        },
        opts as never,
      );
      expect(menu).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '/think old',
          press: true,
          sessionKey: 'agent:main:max:direct:1001',
          ctx: expect.objectContaining({ To: 'max:5005', SenderId: '1001', MessageSid: 'cb.1' }),
        }),
      );
      expect(answerCallback).toHaveBeenCalledWith('cb.1', {
        notification: expect.stringContaining('out of date'),
      });
      expect(runtime.core.channel.session.recordSessionMetaFromInbound).not.toHaveBeenCalled();
      expect(runtime.dispatched).toHaveLength(0);
    } finally {
      menu.mockRestore();
    }
  });
});

describe('channel comments', () => {
  const recipient = { chat_type: 'channel', chat_id: -7007, post_id: 'mid.Abc' };
  const body = { mid: 'mid.comment', text: '@test_bot hello' };
  function comment(overrides: Record<string, unknown> = {}): MaxUpdate {
    return { ...created({ recipient, body, ...overrides }), update_type: 'comment_created' };
  }
  function options(accountConfig: Record<string, unknown> = {}) {
    return {
      ...makeOpts({
        groups: { '-7007': { allowFrom: ['1001'] } },
        markSeen: true,
        ...accountConfig,
      }),
      api: new MaxApi({ token: 'test-token', baseUrl: 'https://mock.example.test' }),
    };
  }
  type Captured = {
    ctx: Record<string, unknown>;
    replyOptions: Record<string, unknown>;
    dispatcherOptions: {
      typingCallbacks?: unknown;
      deliver: (payload: unknown, info: { kind: string }) => Promise<unknown>;
    };
  };
  let runtime: ReturnType<typeof makeRuntime>;
  beforeEach(() => {
    runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ message: { recipient, body: { mid: 'mid.answer' } } }),
    });
  });

  it('isolates even case-distinct posts while leaving To/OriginatingTo at the channel', async () => {
    const opts = options();
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async (params) => {
        runtime.dispatched.push(params.ctx);
        await (params as unknown as Captured).dispatcherOptions.deliver(
          { text: 'Answer' },
          { kind: 'final' },
        );
      },
    );
    for (const post_id of ['mid.Abc', 'mid.abc', 'mid.Abc']) {
      await dispatchUpdate(comment({ recipient: { ...recipient, post_id } }), opts as never);
    }
    expect(
      vi.mocked(global.fetch).mock.calls.map(([url]) => new URL(String(url)).pathname),
    ).toEqual([
      '/messages/mid.Abc/comments',
      '/messages/mid.abc/comments',
      '/messages/mid.Abc/comments',
    ]);
    const [a, b, same] = runtime.dispatched;
    expect(a).toMatchObject({
      To: 'max:-7007',
      OriginatingTo: 'max:-7007',
      ChatType: 'group',
      MessageThreadId: 'mid.Abc',
    });
    expect(b.MessageThreadId).toBe('mid.abc');
    expect(String(a.SessionKey).toLowerCase()).not.toBe(String(b.SessionKey).toLowerCase());
    expect(same.SessionKey).toBe(a.SessionKey);
    expect(runtime.core.channel.routing.resolveAgentRoute).toHaveBeenCalledWith(
      expect.objectContaining({ peer: { kind: 'group', id: '-7007' } }),
    );
  });

  it.each(['progress', 'partial', 'block'])(
    'delivers only final text under the event post (%s)',
    async (mode) => {
      const opts = options({ streamMode: mode, disableLinkPreview: true });
      runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async (params) => {
          const { dispatcherOptions, replyOptions } = params as unknown as Captured;
          expect(dispatcherOptions.typingCallbacks).toBeUndefined();
          expect(replyOptions.disableBlockStreaming).toBe(true);
          for (const hook of ['onPartialReply', 'onItemEvent', 'turnAdoptionLifecycle'])
            expect(replyOptions[hook]).toBeUndefined();
          for (const [kind, payload] of [
            ['tool', { text: 'tool output' }],
            ['block', { text: 'partial' }],
            ['final', { text: 'photo', mediaUrl: 'https://example.test/p.jpg' }],
            [
              'final',
              {
                text: 'menu',
                channelData: { max: { buttons: [[{ text: 'Ok', callback_data: 'ok' }]] } },
              },
            ],
          ] as const) {
            await expect(dispatcherOptions.deliver(payload, { kind })).resolves.toMatchObject({
              visibleReplySent: false,
            });
          }
          await dispatcherOptions.deliver(
            { text: 'Answer', replyToId: 'mid.other' },
            { kind: 'final' },
          );
        },
      );
      await runWithMaxTurnAdoption(vi.fn<() => Promise<void>>(), () =>
        dispatchUpdate(comment(), opts as never),
      );
      const requests = vi.mocked(global.fetch).mock.calls;
      expect(requests).toHaveLength(1);
      const [url, init] = requests[0];
      expect(String(url)).toBe(
        'https://mock.example.test/messages/mid.Abc/comments?disable_link_preview=true',
      );
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        text: 'Answer',
        link: { type: 'reply', mid: 'mid.comment' },
      });
    },
  );

  it('keeps a bare slash command in the post session instead of opening a chat menu', async () => {
    const menu = vi.spyOn(menus, 'resolveMaxCommandMenu').mockResolvedValue({ kind: 'dispatch' });
    try {
      await dispatchUpdate(
        comment({ body: { ...body, text: '/think' } }),
        options({ groups: { '-7007': { requireMention: false } } }) as never,
      );
      expect(menu).not.toHaveBeenCalled();
      const sessionKey = 'agent:main:max:group:-7007:post:6d69642e416263';
      expect(runtime.dispatched[0]).toMatchObject({
        CommandTurn: { kind: 'text-slash', body: '/think' },
        SessionKey: sessionKey,
        MessageThreadId: 'mid.Abc',
        ChatId: '-7007',
        To: 'max:-7007',
      });
      expect(runtime.core.channel.session.recordSessionMetaFromInbound).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey }),
      );
    } finally {
      menu.mockRestore();
    }
  });

  it('does not send to the feed when posting a comment fails', async () => {
    vi.mocked(global.fetch).mockRejectedValue(new Error('comment send failed'));
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async (params) => {
        await (params as unknown as Captured).dispatcherOptions.deliver(
          { text: 'Answer' },
          { kind: 'final' },
        );
      },
    );
    await expect(dispatchUpdate(comment(), options() as never)).rejects.toThrow();
    expect(vi.mocked(global.fetch).mock.calls.map(([url]) => String(url))).toEqual([
      'https://mock.example.test/messages/mid.Abc/comments',
    ]);
  });

  it('skips anonymous, malformed, own, unmentioned, disallowed and non-text comments before dispatch', async () => {
    const opts = options();
    for (const overrides of [
      { sender: null },
      { sender: { ...SENDER, user_id: 9009 } },
      { sender: AUTHOR },
      { recipient: { ...recipient, chat_id: null } },
      { recipient: { ...recipient, post_id: null } },
      { recipient: { ...recipient, chat_type: 'dialog' } },
      { recipient: { ...recipient, chat_id: -99 } },
      { body: { ...body, text: 'no mention' } },
      { body: { ...body, attachments: [IMAGE] } },
    ])
      await dispatchUpdate(comment(overrides), opts as never);
    await dispatchUpdate(comment(), options({ groupPolicy: 'disabled' }) as never);
    await dispatchUpdate({ ...comment(), update_type: 'comment_edited' }, opts as never);
    await dispatchUpdate(
      {
        update_type: 'comment_removed',
        timestamp: 1,
        chat_id: -7007,
        post_id: 'mid.Abc',
        message_id: 'mid.comment',
        user_id: 1001,
      },
      opts as never,
    );
    expect(runtime.dispatched).toHaveLength(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('forwarded messages', () => {
  let runtime: ReturnType<typeof makeRuntime>;

  beforeEach(() => {
    runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
  });

  it('delivers a forward with text, marked with its author', async () => {
    await dispatchUpdate(
      created({
        body: { mid: 'mid.fwd', seq: 2, text: '' },
        link: forwardLink({ text: 'Meeting moved to 15:00' }),
      }),
      makeOpts() as never,
    );

    expect(runtime.dispatched).toHaveLength(1);
    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Forwarded message from Ivan Petrov]\nMeeting moved to 15:00');
    expect(ctx.MessageSid).toBe('mid.fwd');
    expect(ctx.SupplementalContext).toEqual({
      forwarded: { from: 'Ivan Petrov', fromType: 'user', fromId: '2002' },
    });
  });

  it('delivers a forward-only message with body = null', async () => {
    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: 'Original text' }) }),
      makeOpts() as never,
    );

    expect(runtime.dispatched).toHaveLength(1);
    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Forwarded message from Ivan Petrov]\nOriginal text');
    expect(ctx.RawBody).toBe('');
    // No mid of its own: a stable synthetic id (dedup) and no ReplyToId.
    expect(ctx.MessageSid).toBe('link_5005_1790000000000_mid.orig');
    expect(ctx.ReplyToId).toBeUndefined();
  });

  it('downloads the attachments of an attachment-only forward', async () => {
    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: null, attachments: [IMAGE] }) }),
      makeOpts() as never,
    );

    expect(runtime.fetchRemoteMedia).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://files.example.test/fwd.jpg' }),
    );
    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Forwarded message from Ivan Petrov]');
    expect(ctx.media).toEqual([
      expect.objectContaining({ path: '/tmp/media/inbound/fwd.jpg', contentType: 'image/jpeg' }),
    ]);
  });

  it('keeps both the sender comment and the forward, comment first', async () => {
    await dispatchUpdate(
      created({
        body: { mid: 'mid.fwd', seq: 2, text: 'What do you think?' },
        link: forwardLink({ text: 'Quarterly report is ready', attachments: [IMAGE] }),
      }),
      makeOpts() as never,
    );

    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe(
      'What do you think?\n\n[Forwarded message from Ivan Petrov]\nQuarterly report is ready',
    );
    expect(ctx.CommandBody).toBe('What do you think?');
    expect(ctx.media).toHaveLength(1);
  });

  it('labels a channel post (no sender) by its origin chat', async () => {
    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: 'Channel news' }, null) }),
      makeOpts() as never,
    );

    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Forwarded message from chat:3003]\nChannel news');
    expect(ctx.SupplementalContext).toEqual({
      forwarded: { from: 'chat:3003', fromType: 'channel', fromId: '3003' },
    });
  });

  it('never treats forwarded text as a command', async () => {
    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: '/reset' }) }),
      makeOpts() as never,
    );

    const ctx = runtime.dispatched[0];
    expect(ctx.CommandBody).toBe('');
    expect(ctx.CommandTurn).toBeUndefined();
    expect(ctx.BodyForAgent).toBe('[Forwarded message from Ivan Petrov]\n/reset');
  });

  it('downloads nothing from a forward blocked at the DM gate', async () => {
    await dispatchUpdate(
      created({
        sender: { user_id: 4004, first_name: 'Stranger', is_bot: false },
        body: null,
        link: forwardLink({ attachments: [IMAGE] }),
      }),
      makeOpts() as never,
    );

    expect(runtime.dispatched).toHaveLength(0);
    expect(runtime.fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it('downloads nothing from a forward in a group outside the allowlist', async () => {
    await dispatchUpdate(
      created({ recipient: GROUP, body: null, link: forwardLink({ attachments: [IMAGE] }) }),
      makeOpts({ groupPolicy: 'allowlist', groups: {} }) as never,
    );

    expect(runtime.dispatched).toHaveLength(0);
    expect(runtime.fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it('keeps the mention gate in groups: a bare forward does not address the bot', async () => {
    const opts = makeOpts({ groupPolicy: 'allowlist', groups: { '-7007': {} } });
    await dispatchUpdate(
      created({ recipient: GROUP, body: null, link: forwardLink({ attachments: [IMAGE] }) }),
      opts as never,
    );
    expect(runtime.dispatched).toHaveLength(0);
    expect(runtime.fetchRemoteMedia).not.toHaveBeenCalled();

    await dispatchUpdate(
      created({
        recipient: GROUP,
        body: { mid: 'mid.g', seq: 3, text: '@test_bot look' },
        link: forwardLink({ text: 'Forwarded in group', attachments: [IMAGE] }),
      }),
      opts as never,
    );
    expect(runtime.dispatched).toHaveLength(1);
    expect(runtime.fetchRemoteMedia).toHaveBeenCalledTimes(1);
  });

  it('replies to a forward-only message without a reply link', async () => {
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher = vi.fn(
      async (params: unknown) => {
        const { dispatcherOptions } = params as {
          dispatcherOptions: { deliver: (payload: unknown, info: unknown) => Promise<void> };
        };
        await expect(
          dispatcherOptions.deliver({ text: 'Noted' }, { kind: 'final' }),
        ).resolves.toMatchObject({
          visibleReplySent: true,
          messageIds: ['mid.reply'],
        });
      },
    ) as never;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ message: { body: { mid: 'mid.reply' }, recipient: DIALOG } }),
    });

    await dispatchUpdate(
      created({ body: null, link: forwardLink({ text: 'Original text' }) }),
      makeOpts() as never,
    );

    const send = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url, init]) => String(url).includes('/messages') && init.method === 'POST',
    );
    expect(send).toBeDefined();
    const body = JSON.parse(send![1].body);
    expect(body.text).toBe('Noted');
    expect(body.link).toBeUndefined();
  });

  it('passes the journaled update adoption callback to core as turnAdoptionLifecycle', async () => {
    const seen: unknown[] = [];
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher = vi.fn(
      async (params: unknown) => {
        seen.push((params as { replyOptions: Record<string, unknown> }).replyOptions);
      },
    ) as never;
    const onAdopted = vi.fn(async () => {});
    await runWithMaxTurnAdoption(onAdopted, () =>
      dispatchUpdate(created({ body: { mid: 'mid.adopt', text: 'hi' } }), makeOpts() as never),
    );
    await dispatchUpdate(created({ body: { mid: 'mid.plain', text: 'hi' } }), makeOpts() as never);
    expect(seen).toHaveLength(2);
    const [journaled, plain] = seen as Array<{
      turnAdoptionLifecycle?: { onAdopted: () => Promise<void>; admission?: string };
    }>;
    await journaled.turnAdoptionLifecycle?.onAdopted();
    expect(onAdopted).toHaveBeenCalledTimes(1);
    // No admission/ownerKey: core groups queued follow-ups as without a lifecycle.
    expect(journaled.turnAdoptionLifecycle?.admission).toBeUndefined();
    expect(plain.turnAdoptionLifecycle).toBeUndefined();
  });

  it('ignores an edit event without a body instead of throwing', async () => {
    await dispatchUpdate(
      {
        update_type: 'message_edited',
        timestamp: 1,
        message: { sender: SENDER, recipient: DIALOG, timestamp: 1, body: null },
      } as unknown as MaxUpdate,
      makeOpts() as never,
    );
    expect(runtime.dispatched).toHaveLength(0);
  });
});

describe('reply quotes', () => {
  let runtime: ReturnType<typeof makeRuntime>;

  beforeEach(() => {
    runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
  });

  function replyUpdate(quoted: Record<string, unknown>, sender: unknown = AUTHOR) {
    return created({
      body: { mid: 'mid.answer', seq: 5, text: 'Agreed' },
      link: {
        type: 'reply',
        sender,
        chat_id: 5005,
        message: { mid: 'mid.quoted', seq: 4, ...quoted },
      },
    });
  }

  it('passes the quoted text and author, keeping ReplyToId', async () => {
    await dispatchUpdate(replyUpdate({ text: 'Shall we ship on Friday?' }), makeOpts() as never);

    const ctx = runtime.dispatched[0];
    expect(ctx.ReplyToId).toBe('mid.quoted');
    expect(ctx.ReplyToIdFull).toBe('mid.quoted');
    expect(ctx.BodyForAgent).toBe('Agreed');
    expect(ctx.SupplementalContext).toEqual({
      quote: {
        id: 'mid.quoted',
        fullId: 'mid.quoted',
        body: 'Shall we ship on Friday?',
        sender: 'Ivan Petrov',
      },
    });
  });

  it('clips a long quote to 1000 characters', async () => {
    await dispatchUpdate(replyUpdate({ text: 'x'.repeat(5000) }), makeOpts() as never);

    const quote = (runtime.dispatched[0].SupplementalContext as { quote: { body: string } }).quote;
    expect(Array.from(quote.body)).toHaveLength(1000);
    expect(quote.body.endsWith('…')).toBe(true);
  });

  it('describes an attachment-only quote by attachment types, without downloading', async () => {
    await dispatchUpdate(
      replyUpdate({ text: null, attachments: [IMAGE, { type: 'inline_keyboard', payload: {} }] }),
      makeOpts() as never,
    );

    const quote = (runtime.dispatched[0].SupplementalContext as { quote: { body: string } }).quote;
    expect(quote.body).toBe('[image]');
    expect(runtime.fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it('still counts a reply to the bot as a mention in groups', async () => {
    await dispatchUpdate(
      created({
        recipient: GROUP,
        body: { mid: 'mid.g2', seq: 6, text: 'thanks' },
        link: {
          type: 'reply',
          sender: { user_id: 9009, first_name: 'Bot', is_bot: true },
          chat_id: -7007,
          message: { mid: 'mid.bot', seq: 5, text: 'Done' },
        },
      }),
      makeOpts({ groupPolicy: 'allowlist', groups: { '-7007': {} } }) as never,
    );

    expect(runtime.dispatched).toHaveLength(1);
    expect(runtime.dispatched[0].WasMentioned).toBe(true);
    expect(runtime.dispatched[0].ReplyToId).toBe('mid.bot');
  });
});

describe('forwards over the webhook transport', () => {
  function request(body: string): IncomingMessage {
    const readable = new Readable({
      read() {
        this.push(body);
        this.push(null);
      },
    });
    return Object.assign(readable, {
      method: 'POST',
      url: '/fwd-hook',
      headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': 'hook-secret' },
      socket: { destroyed: false, writableEnded: false },
    }) as unknown as IncomingMessage;
  }

  function response(): ServerResponse & { _status?: number } {
    const res = {
      statusCode: 200,
      _status: undefined as number | undefined,
      setHeader() {
        return res;
      },
      end() {
        res._status = res.statusCode;
      },
    };
    return res as unknown as ServerResponse & { _status?: number };
  }

  it('dispatches a body = null forward received as JSON', async () => {
    const runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
    const opts = makeOpts();
    let settled!: Promise<void>;
    const unregister = registerMaxWebhookTarget({
      account: opts.account,
      config: opts.config,
      path: '/fwd-hook',
      secret: 'hook-secret',
      onUpdate: (update) => {
        settled = dispatchUpdate(update, opts as never);
        return settled;
      },
    });

    const res = response();
    const update = created({ body: null, link: forwardLink({ text: 'Via webhook' }) });
    await handleMaxWebhookRequest(request(JSON.stringify(update)), res);
    await vi.waitFor(() => expect(settled).toBeDefined());
    await settled;
    unregister();

    expect(res._status).toBe(200);
    expect(runtime.dispatched).toHaveLength(1);
    expect(runtime.dispatched[0].BodyForAgent).toBe(
      '[Forwarded message from Ivan Petrov]\nVia webhook',
    );
  });

  it('keys redelivery dedup of a forward-only message by the linked mid', () => {
    expect(maxUpdateDedupeKey(created({ body: null, link: forwardLink({ text: 'a' }) }, 7))).toBe(
      'message_created:7:mid.orig',
    );
  });
});

describe('inbound media count limit', () => {
  it('shares one mediaMaxCount budget between own and forwarded attachments', async () => {
    const runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
    await dispatchUpdate(
      created({
        body: { mid: 'mid.lim', seq: 3, text: 'look', attachments: [IMAGE, IMAGE] },
        link: forwardLink({ text: 'Original', attachments: [IMAGE, IMAGE] }),
      }),
      makeOpts({ mediaMaxCount: 3 }) as never,
    );

    expect(runtime.fetchRemoteMedia).toHaveBeenCalledTimes(3);
    expect(String(runtime.dispatched[0].BodyForAgent)).toContain(
      '[1 more media attachment(s) not loaded: limit of 3 per message]',
    );
  });
});

describe('inbound voice messages', () => {
  const VOICE = { type: 'audio', payload: { url: 'https://files.example.test/v.ogg' } };

  function voiceRuntime() {
    const runtime = makeRuntime();
    // MAX CDNs may answer with a generic type; the explicit kind still marks audio.
    runtime.fetchRemoteMedia.mockImplementation(async () => ({
      buffer: new Uint8Array([1, 2, 3]),
      contentType: 'application/octet-stream',
      fileName: 'v.ogg',
    }));
    setMaxRuntime(runtime.core as never);
    return runtime;
  }

  it('hands a voice without a MAX transcript to core STT as an audio fact', async () => {
    const runtime = voiceRuntime();
    await dispatchUpdate(
      created({ body: { mid: 'mid.v1', seq: 1, text: '', attachments: [VOICE] } }),
      makeOpts() as never,
    );

    expect(runtime.dispatched).toHaveLength(1);
    const ctx = runtime.dispatched[0];
    expect(ctx.media).toEqual([expect.objectContaining({ kind: 'audio', messageId: 'mid.v1' })]);
    expect((ctx.media as { transcribed?: boolean }[])[0].transcribed).not.toBe(true);
    // Media-only: body and command text stay empty for core to fill from STT.
    expect(ctx.BodyForAgent).toBe('');
    expect(ctx.CommandBody).toBe('');
  });

  it('uses the MAX transcript and marks the fact transcribed so core skips STT', async () => {
    const runtime = voiceRuntime();
    await dispatchUpdate(
      created({
        body: {
          mid: 'mid.v2',
          seq: 2,
          text: '',
          attachments: [{ ...VOICE, transcription: ' Привет, бот ' }],
        },
      }),
      makeOpts() as never,
    );

    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Voice transcript: Привет, бот]');
    expect(ctx.media).toEqual([expect.objectContaining({ kind: 'audio', transcribed: true })]);
  });

  it('marks a voice that could not be loaded instead of leaking its signed URL', async () => {
    const runtime = voiceRuntime();
    runtime.fetchRemoteMedia.mockRejectedValue(new Error('HTTP 403'));
    await dispatchUpdate(
      created({ body: { mid: 'mid.v3', seq: 3, text: '', attachments: [VOICE] } }),
      makeOpts() as never,
    );

    const ctx = runtime.dispatched[0];
    expect(ctx.BodyForAgent).toBe('[Voice message: audio unavailable, no transcript]');
    expect(String(ctx.BodyForAgent)).not.toContain('https://');
    expect(ctx.media).toBeUndefined();
  });

  it('keeps the MAX transcript when the audio cannot be loaded', async () => {
    const runtime = voiceRuntime();
    runtime.fetchRemoteMedia.mockRejectedValue(new Error('HTTP 403'));
    await dispatchUpdate(
      created({
        body: { mid: 'mid.v4', seq: 4, text: '', attachments: [{ ...VOICE, transcription: 'да' }] },
      }),
      makeOpts() as never,
    );

    expect(runtime.dispatched[0].BodyForAgent).toBe('[Voice transcript: да]');
  });

  it('logs an empty message (no text, attachments or forward) and dispatches nothing', async () => {
    const runtime = voiceRuntime();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await dispatchUpdate(created({ body: { mid: 'mid.v5', seq: 5, text: '' } }), {
      ...makeOpts(),
      log,
    } as never);

    expect(runtime.dispatched).toHaveLength(0);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Skipping empty message mid.v5'));
  });

  it('delivers the same audio fact over the webhook transport', async () => {
    const runtime = voiceRuntime();
    const opts = makeOpts();
    let settled!: Promise<void>;
    const unregister = registerMaxWebhookTarget({
      account: opts.account,
      config: opts.config,
      path: '/voice-hook',
      secret: 'hook-secret',
      onUpdate: (update) => {
        settled = dispatchUpdate(update, opts as never);
        return settled;
      },
    });
    const req = Object.assign(
      new Readable({
        read() {
          this.push(
            JSON.stringify(
              created({ body: { mid: 'mid.v6', seq: 6, text: '', attachments: [VOICE] } }),
            ),
          );
          this.push(null);
        },
      }),
      {
        method: 'POST',
        url: '/voice-hook',
        headers: { 'content-type': 'application/json', 'x-max-bot-api-secret': 'hook-secret' },
        socket: { destroyed: false, writableEnded: false },
      },
    ) as unknown as IncomingMessage;
    const res = { statusCode: 200, setHeader: () => res, end: () => undefined };
    await handleMaxWebhookRequest(req, res as unknown as ServerResponse);
    await vi.waitFor(() => expect(settled).toBeDefined());
    await settled;
    unregister();

    expect(runtime.dispatched[0].media).toEqual([expect.objectContaining({ kind: 'audio' })]);
  });
});

describe('turn status mode (streaming.mode "progress")', () => {
  type Captured = {
    replyOptions: Record<string, unknown>;
    dispatcherOptions: { deliver: (payload: unknown, info: unknown) => Promise<void> };
  };
  let runtime: ReturnType<typeof makeRuntime>;
  let captured: Captured | undefined;

  beforeEach(() => {
    runtime = makeRuntime();
    captured = undefined;
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher = vi.fn(
      async (params: unknown) => {
        captured = params as Captured;
        await captured.dispatcherOptions.deliver({ text: 'Answer' }, { kind: 'final' });
      },
    ) as never;
    setMaxRuntime(runtime.core as never);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ message: { body: { mid: 'mid.answer' }, recipient: DIALOG } }),
    });
  });

  const hello = () => created({ body: { mid: 'mid.q', seq: 1, text: 'hello' } });

  it('hands the progress callbacks to core and still delivers the final answer', async () => {
    await dispatchUpdate(hello(), makeOpts({ streaming: { mode: 'progress' } }) as never);
    expect(captured?.replyOptions).toMatchObject({
      suppressDefaultToolProgressMessages: true,
      preserveProgressCallbackStartOrder: true,
    });
    expect(typeof captured?.replyOptions.onItemEvent).toBe('function');
    expect(captured?.replyOptions.onPartialReply).toBeUndefined();
    const posts = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([url, init]) => String(url).includes('/messages') && init.method === 'POST',
    );
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]![1].body).text).toBe('Answer');
  });

  it('stays off by default; streaming.mode wins over the older streamMode', async () => {
    await dispatchUpdate(hello(), makeOpts() as never);
    expect(captured?.replyOptions.onItemEvent).toBeUndefined();
    expect(captured?.replyOptions.suppressDefaultToolProgressMessages).toBeUndefined();

    await dispatchUpdate(
      created({ body: { mid: 'mid.q2', seq: 2, text: 'again' } }),
      makeOpts({ streamMode: 'off', streaming: { mode: 'partial' } }) as never,
    );
    expect(typeof captured?.replyOptions.onPartialReply).toBe('function');
    expect(captured?.replyOptions.onItemEvent).toBeUndefined();
  });
});

describe('edit streaming draft (streamMode "partial")', () => {
  type Captured = {
    replyOptions: { onPartialReply?: (payload: { text?: string }) => void };
    dispatcherOptions: { deliver: (payload: unknown, info: unknown) => Promise<void> };
  };
  const PARTIAL = 'Partial answer that is long enough to be shown';
  let runtime: ReturnType<typeof makeRuntime>;

  const fetchCalls = () =>
    (global.fetch as ReturnType<typeof vi.fn>).mock.calls.map(([url, init]) => ({
      method: String(init.method),
      url: String(url),
    }));

  function useTurn(turn: (captured: Captured) => Promise<void>) {
    runtime = makeRuntime();
    runtime.core.channel.reply.dispatchReplyWithBufferedBlockDispatcher = vi.fn(
      async (params: unknown) => {
        const captured = params as Captured;
        captured.replyOptions.onPartialReply?.({ text: PARTIAL });
        await new Promise((resolve) => setTimeout(resolve, 0));
        await turn(captured);
      },
    ) as never;
    setMaxRuntime(runtime.core as never);
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      Response.json(
        init?.method === 'POST'
          ? { message: { body: { mid: 'mid.draft' }, recipient: DIALOG } }
          : { success: true },
      ),
    );
  }

  const hello = () => created({ body: { mid: 'mid.q', seq: 1, text: 'hello' } });

  it('removes a draft that no final answer replaced (NO_REPLY, aborted turn)', async () => {
    useTurn(async () => undefined);
    await dispatchUpdate(hello(), makeOpts({ streamMode: 'partial' }) as never);

    expect(fetchCalls().map((c) => c.method)).toEqual(['POST', 'DELETE']);
    expect(fetchCalls()[1].url).toContain('message_id=mid.draft');
  });

  it('keeps the draft of a failed dispatch as the record of the turn', async () => {
    useTurn(async () => {
      throw new Error('dispatch failed');
    });
    await expect(
      dispatchUpdate(hello(), makeOpts({ streamMode: 'partial' }) as never),
    ).rejects.toThrow('dispatch failed');

    expect(fetchCalls().map((c) => c.method)).toEqual(['POST']);
  });

  it('sends a tool payload as its own message and puts the final into the draft', async () => {
    useTurn(async (captured) => {
      await captured.dispatcherOptions.deliver({ text: 'Tool output' }, { kind: 'tool' });
      await captured.dispatcherOptions.deliver({ text: 'Final answer' }, { kind: 'final' });
    });
    await dispatchUpdate(hello(), makeOpts({ streamMode: 'partial' }) as never);

    expect(fetchCalls().map((c) => c.method)).toEqual(['POST', 'POST', 'PUT']);
    expect(fetchCalls()[2].url).toContain('message_id=mid.draft');
  });
});

describe('message text in logs', () => {
  const SECRET = 'Пароль от сейфа 4242';
  const CAPTION = 'Подпись к фото про отпуск';
  const TRANSCRIPT = 'Расшифровка голосового про встречу';
  let runtime: ReturnType<typeof makeRuntime>;

  function capture() {
    const lines: string[] = [];
    const sink = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    const log = { debug: vi.fn(sink), info: vi.fn(sink), warn: vi.fn(sink), error: vi.fn(sink) };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation(sink);
    }
    return { lines, log };
  }

  async function typicalInbound(accountConfig: Record<string, unknown> = {}) {
    const { lines, log } = capture();
    const opts = { ...makeOpts(accountConfig), log };
    opts.api.getMessages.mockResolvedValue({
      messages: [{ body: { mid: 'mid.e', text: SECRET } }],
    });
    await dispatchUpdate(created({ body: { mid: 'mid.t', seq: 1, text: SECRET } }), opts as never);
    await dispatchUpdate(
      created({ body: { mid: 'mid.p', seq: 2, text: CAPTION, attachments: [IMAGE] } }),
      opts as never,
    );
    await dispatchUpdate(
      created({
        body: {
          mid: 'mid.v',
          seq: 3,
          attachments: [
            {
              type: 'audio',
              payload: { url: 'https://files.example.test/v.ogg' },
              transcription: TRANSCRIPT,
            },
          ],
        },
      }),
      opts as never,
    );
    await dispatchUpdate(
      {
        update_type: 'message_edited',
        timestamp: 1790000000001,
        message: {
          sender: SENDER,
          recipient: DIALOG,
          timestamp: 1,
          body: { mid: 'mid.e', seq: 4 },
        },
      } as unknown as MaxUpdate,
      opts as never,
    );
    return lines;
  }

  beforeEach(() => {
    runtime = makeRuntime();
    setMaxRuntime(runtime.core as never);
  });

  it('logs no text, caption or transcript by default, only lengths and ids', async () => {
    const lines = await typicalInbound();

    expect(runtime.dispatched).toHaveLength(4);
    expect(lines.some((line) => line.includes('mid.t') && line.includes('textLength=20'))).toBe(
      true,
    );
    for (const text of [SECRET, CAPTION, TRANSCRIPT, 'Пароль', 'Подпись', 'Расшифровка']) {
      expect(lines.filter((line) => line.includes(text))).toEqual([]);
    }
  });

  it('adds a short preview to debug logs with logMessagePreview', async () => {
    const lines = await typicalInbound({ logMessagePreview: true });

    expect(lines.some((line) => line.includes(`text="${SECRET}"`))).toBe(true);
  });
});
