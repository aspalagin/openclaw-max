/**
 * Tests for the turn-status message (streaming.mode "progress"): shown after
 * core's start delay, edited in place at most once a second, deleted after a
 * delivered final or an unused turn, kept after an error final or a failed
 * delivery; status errors never fail the turn. Tool rows carry the glyph and
 * the label of a shell tool, and keep their status for core.
 */

import { buildChannelProgressDraftLineForEntry } from 'openclaw/plugin-sdk/channel-outbound';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedMaxAccount } from './accounts.js';
import { MaxConfigSchema } from './config-schema.js';
import {
  createMaxProgressDraft,
  MAX_PROGRESS_THROTTLE_MS,
  shapeMaxToolRow,
} from './progress-draft.js';
import type * as SendModule from './send.js';
import { deleteMaxMessage, editMaxMessage, sendMaxMessage } from './send.js';

vi.mock('./send.js', async (importOriginal) => ({
  ...(await importOriginal<typeof SendModule>()),
  sendMaxMessage: vi.fn(async () => ({ messageId: 'mid.status' })),
  editMaxMessage: vi.fn(async () => undefined),
  deleteMaxMessage: vi.fn(async () => undefined),
}));

const send = vi.mocked(sendMaxMessage);
const edit = vi.mocked(editMaxMessage);
const del = vi.mocked(deleteMaxMessage);

function account(streaming: Record<string, unknown> = {}): ResolvedMaxAccount {
  return {
    accountId: 'default',
    enabled: true,
    token: 'fake-progress-token',
    tokenSource: 'config',
    config: { streaming: { mode: 'progress', progress: { toolProgress: true }, ...streaming } },
  } as unknown as ResolvedMaxAccount;
}

const tool = (itemId: string, name: string) => ({
  itemId,
  kind: 'tool',
  phase: 'start',
  name,
  title: `${name} work`,
});

/**
 * An agent activity item as the reply dispatcher forwards it to onItemEvent:
 * the display label, the detail core derived from the arguments, and whether
 * the tool runs a shell command.
 */
function activity(
  toolCallId: string,
  name: string,
  patch: {
    phase?: 'start' | 'end';
    status?: string;
    title?: string;
    meta?: string;
    commandBearing?: boolean;
  } = {},
) {
  return {
    itemId: `tool:${toolCallId}`,
    kind: 'tool',
    name,
    phase: 'start',
    title: 'Exec',
    ...patch,
  };
}

/** The glyph core puts on an exec row for a channel that asks for `toolIcons`. */
function coreExecGlyph(config: ResolvedMaxAccount['config']): string | undefined {
  // The oldest supported SDK does not know `toolIcons` (it adds the glyph on
  // its own); the widened type keeps the call valid there.
  const options: Parameters<typeof buildChannelProgressDraftLineForEntry>[2] & {
    toolIcons?: boolean;
  } = { toolIcons: true };
  return buildChannelProgressDraftLineForEntry(
    config,
    { event: 'item', itemId: 'tool:probe', name: 'exec', title: 'Exec', commandBearing: true },
    options,
  )?.icon;
}

async function settle(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('MAX turn status (progress draft)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    send.mockClear();
    edit.mockClear();
    del.mockClear();
    send.mockImplementation(async () => ({ messageId: 'mid.status' }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows one silent plain-text status after the start delay and edits it in place', async () => {
    const progress = createMaxProgressDraft({
      account: account(),
      chatId: '5005',
      replyToId: 'mid.q',
    });
    await progress.replyOptions.onItemEvent(tool('t1', 'exec'));
    expect(send).not.toHaveBeenCalled();
    await settle(2000);
    expect(send).toHaveBeenCalledTimes(1);
    const [chatId, text, opts] = send.mock.calls[0]!;
    expect(chatId).toBe('5005');
    expect(text).toMatch(/exec/i);
    expect(opts).toMatchObject({ replyToMessageId: 'mid.q', notify: false });
    expect(opts).not.toHaveProperty('format');
    expect(progress.messageId).toBe('mid.status');

    await progress.replyOptions.onItemEvent(tool('t2', 'read'));
    await progress.replyOptions.onItemEvent(tool('t3', 'write'));
    await settle(MAX_PROGRESS_THROTTLE_MS + 100);
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(edit.mock.calls.at(-1)?.[0]).toBe('mid.status');
    expect(edit.mock.calls.at(-1)?.[1]).toMatch(/write/i);
    await progress.close();
  });

  it('keeps at most one MAX call per second however fast progress arrives', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(tool('t0', 'exec'));
    await settle(2000);
    const stamps: number[] = [];
    edit.mockImplementation(async () => {
      stamps.push(Date.now());
    });
    for (let i = 1; i <= 30; i++) {
      await progress.replyOptions.onItemEvent(tool(`t${i}`, `tool${i}`));
      await settle(100);
    }
    await settle(2000);
    expect(stamps.length).toBeGreaterThan(1);
    for (let i = 1; i < stamps.length; i++) {
      expect(stamps[i]! - stamps[i - 1]!).toBeGreaterThanOrEqual(MAX_PROGRESS_THROTTLE_MS);
    }
    await progress.close();
  });

  it('delivers the final answer first, then deletes the status', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    const order: string[] = [];
    del.mockImplementation(async () => {
      order.push('delete');
    });
    await progress.deliverFinal({
      isError: false,
      send: async () => {
        order.push('answer');
      },
    });
    expect(order).toEqual(['answer', 'delete']);
    expect(del).toHaveBeenCalledWith('mid.status', { token: 'fake-progress-token' });
    // Late progress no longer touches the chat.
    expect(await progress.replyOptions.onItemEvent(tool('t9', 'late'))).toBe(false);
    await progress.close();
    await settle(3000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('shows nothing on a fast turn', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(tool('t1', 'exec'));
    await progress.deliverFinal({ isError: false, send: async () => undefined });
    await progress.close();
    await settle(5000);
    expect(send).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps the status after an error final and after a failed delivery', async () => {
    const errorTurn = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await errorTurn.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    await errorTurn.deliverFinal({ isError: true, send: async () => undefined });
    await errorTurn.close();
    expect(del).not.toHaveBeenCalled();

    const failedTurn = createMaxProgressDraft({ account: account(), chatId: '5006' });
    await failedTurn.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    const failure = new Error('MAX 500');
    await expect(
      failedTurn.deliverFinal({
        isError: false,
        send: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    await failedTurn.close();
    expect(del).not.toHaveBeenCalled();
  });

  it('deletes an unused status at the end of the turn unless the turn failed', async () => {
    const quiet = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await quiet.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    await quiet.close();
    expect(del).toHaveBeenCalledTimes(1);

    const failed = createMaxProgressDraft({ account: account(), chatId: '5006' });
    await failed.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    await failed.close({ failed: true });
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('survives status errors: no throw, no more status calls, the answer still goes out', async () => {
    send.mockRejectedValueOnce(new Error('MAX 429'));
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    expect(send).toHaveBeenCalledTimes(1);
    await expect(progress.replyOptions.onItemEvent(tool('t2', 'read'))).resolves.toBe(false);
    await settle(3000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).not.toHaveBeenCalled();
    const answer = vi.fn(async () => undefined);
    await progress.deliverFinal({ isError: false, send: answer });
    await progress.close();
    expect(answer).toHaveBeenCalledTimes(1);

    // A refused delete is logged, the delivered answer stands.
    const warn = vi.fn();
    del.mockRejectedValueOnce(new Error('MAX 404'));
    const other = createMaxProgressDraft({
      account: account(),
      chatId: '5007',
      log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as never,
    });
    await other.replyOptions.onItemEvent(tool('t1', 'exec'));
    await settle(2000);
    await expect(other.deliverFinal({ isError: false, send: async () => undefined })).resolves.toBe(
      undefined,
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('progress status delete failed'));
  });

  it('awaits the live async visibility getter, even if core registers the legacy getter last', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    const { replyOptions } = progress;
    const visible = vi.fn(async () => true).mockResolvedValueOnce(false);
    const legacy = vi.fn(() => true);
    replyOptions.onVerboseProgressVisibilityAsync(visible);
    replyOptions.onVerboseProgressVisibility(legacy);
    await replyOptions.onItemEvent(tool('t1', 'read'));
    await settle(2000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await replyOptions.onItemEvent(tool('t2', 'write'))).toBe(false);
    await settle(2000);
    expect(edit).not.toHaveBeenCalled();
    expect(visible).toHaveBeenCalledTimes(2);
    expect(legacy).not.toHaveBeenCalled();
    await progress.close();
  });

  it('preserves item order across a slow async-only visibility read', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    const { replyOptions } = progress;
    let release!: (active: boolean) => void;
    const slow = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const visible = vi.fn(async () => false).mockReturnValueOnce(slow);
    replyOptions.onVerboseProgressVisibilityAsync(visible);
    const first = replyOptions.onItemEvent(tool('t1', 'read'));
    const second = replyOptions.onItemEvent(tool('t2', 'write'));
    await settle(2000);
    expect(send).not.toHaveBeenCalled();
    expect(visible).toHaveBeenCalledTimes(1);
    release(false);
    await Promise.all([first, second]);
    await settle(2000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatch(/read[\s\S]*write/i);
    await progress.close();
  });

  it.each(['final', 'close'])('ignores a pending visibility result after %s', async (end) => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    let release!: (active: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const visible = vi.fn(() => pending);
    progress.replyOptions.onVerboseProgressVisibilityAsync(visible);
    const item = progress.replyOptions.onItemEvent(tool('t1', 'read'));
    await settle(0);
    expect(visible).toHaveBeenCalledTimes(1);
    if (end === 'close') await progress.close();
    else await progress.deliverFinal({ isError: false, send: async () => undefined });
    // Late callbacks must not wait on an obsolete read either.
    expect(await progress.replyOptions.onItemEvent(tool('t2', 'write'))).toBe(false);
    release(false);
    expect(await item).toBe(false);
    await settle(2000);
    expect(send).not.toHaveBeenCalled();
    if (end === 'final') await progress.close();
  });

  it('fails only the draft if visibility fails, without a sync retry', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    const legacy = vi.fn(() => false);
    progress.replyOptions.onVerboseProgressVisibility(legacy);
    progress.replyOptions.onVerboseProgressVisibilityAsync(async () => {
      throw new Error('visibility unavailable');
    });
    expect(await progress.replyOptions.onItemEvent(tool('t1', 'read'))).toBe(false);
    const answer = vi.fn(async () => undefined);
    await progress.deliverFinal({ isError: false, send: answer });
    await progress.close();
    expect(legacy).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('yields to verbose progress and ignores plan events other than updates', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    progress.replyOptions.onVerboseProgressVisibility(() => true);
    expect(await progress.replyOptions.onItemEvent(tool('t1', 'exec'))).toBe(false);
    expect(await progress.replyOptions.onPlanUpdate({ phase: 'start', steps: [] })).toBe(false);
    await settle(3000);
    expect(send).not.toHaveBeenCalled();
    await progress.close();
  });
});

describe('MAX turn status: tool rows', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    send.mockClear();
    edit.mockClear();
    del.mockClear();
    send.mockImplementation(async () => ({ messageId: 'mid.status' }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads "<glyph> <label> · <detail>: <status>", without bullets', async () => {
    const raw = account({ progress: { toolProgress: true, commandText: 'raw' } });
    const progress = createMaxProgressDraft({ account: raw, chatId: '5005' });
    const inspect = { meta: 'Inspect resolver config and tools', commandBearing: true };
    await progress.replyOptions.onItemEvent(
      activity('c1', 'exec', { ...inspect, status: 'running' }),
    );
    await settle(2000);
    expect(send.mock.calls.at(-1)?.[1]).toContain(
      'Exec · Inspect resolver config and tools: running',
    );

    await progress.replyOptions.onItemEvent(
      activity('c1', 'exec', { ...inspect, phase: 'end', status: 'completed' }),
    );
    await progress.replyOptions.onItemEvent(
      activity('c2', 'exec', {
        meta: 'Show sandbox routes',
        commandBearing: true,
        phase: 'end',
        status: 'failed',
      }),
    );
    await settle(MAX_PROGRESS_THROTTLE_MS + 100);
    const text = edit.mock.calls.at(-1)?.[1] ?? '';
    const rows = text.split('\n').filter((row) => row.includes('Exec ·'));
    expect(rows).toHaveLength(2);

    // Core adds the glyph itself up to OpenClaw 2026.10.4 and, from 2026.10.5,
    // only to channels that ask for `toolIcons`.
    const glyph = coreExecGlyph(raw.config);
    expect(glyph).toBeTruthy();
    const head = `${glyph} Exec ·`;
    expect(rows[0]).toBe(`${head} Inspect resolver config and tools`);
    expect(rows[1]).toBe(`${head} Show sandbox routes: failed`);
    for (const row of rows) expect(row).not.toMatch(/^[•-]\s/);
    await progress.close();
  });

  it('keeps the detail of a shell command hidden unless commandText is raw', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(
      activity('c1', 'exec', { meta: 'Inspect resolver config and tools', commandBearing: true }),
    );
    await progress.replyOptions.onItemEvent(
      activity('c3', 'read', { title: 'Read', meta: 'from /etc/hosts' }),
    );
    await settle(2000);
    const text = send.mock.calls.at(-1)?.[1] ?? '';
    expect(text).toContain('Exec');
    expect(text).not.toContain('Inspect resolver config and tools');
    // Tools that do not run a command keep their detail.
    expect(text).toContain('Read · from /etc/hosts');
    await progress.close();
  });

  it('keeps the failure visible when core compacts a long Read path', async () => {
    const progress = createMaxProgressDraft({ account: account(), chatId: '5005' });
    await progress.replyOptions.onItemEvent(
      activity('c1', 'read', {
        title: 'Read',
        meta: `from /${'directory/'.repeat(30)}file.txt`,
        phase: 'end',
        status: 'failed',
      }),
    );
    expect(send.mock.calls.at(-1)?.[1]).toMatch(/Read · from .*…: failed$/m);
    await progress.close();
  });

  it('shows a failed tool row at once, as for any row that keeps its status', async () => {
    const progress = createMaxProgressDraft({
      account: account({ progress: { toolProgress: true, commandText: 'raw' } }),
      chatId: '5005',
    });
    await progress.replyOptions.onItemEvent(
      activity('c1', 'exec', {
        meta: 'Show sandbox routes',
        commandBearing: true,
        phase: 'end',
        status: 'failed',
      }),
    );
    // No settle(): the row does not wait for core's start delay.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.at(-1)?.[1]).toContain('Exec · Show sandbox routes: failed');
    await progress.close();
  });
});

describe('shapeMaxToolRow', () => {
  const line = { kind: 'item', text: 'Exec', label: 'Exec', toolName: 'exec' } as const;

  it('joins icon, label and detail, and keeps the status for core', () => {
    expect(
      shapeMaxToolRow({
        ...line,
        id: 'tool:c1',
        icon: '🛠️',
        detail: 'Show sandbox routes',
        status: 'failed',
      }),
    ).toEqual({
      id: 'tool:c1',
      kind: 'item',
      label: '🛠️ Exec · Show sandbox routes',
      text: '🛠️ Exec · Show sandbox routes',
      status: 'failed',
      toolName: 'exec',
      prefix: false,
    });
  });

  it('adds nothing where there is no icon, detail or status', () => {
    expect(shapeMaxToolRow(line)).toEqual({
      kind: 'item',
      label: 'Exec',
      text: 'Exec',
      toolName: 'exec',
      prefix: false,
    });
    expect(shapeMaxToolRow({ ...line, icon: '🛠️', status: 'running' }).label).toBe('🛠️ Exec');
    expect(shapeMaxToolRow(line)).not.toHaveProperty('icon');
    expect(shapeMaxToolRow(line)).not.toHaveProperty('detail');
    expect(shapeMaxToolRow(line)).not.toHaveProperty('status');
  });

  it('does not repeat a detail that is the label or the status', () => {
    expect(shapeMaxToolRow({ ...line, label: 'Update', detail: 'Update' }).label).toBe('Update');
    expect(shapeMaxToolRow({ ...line, detail: 'failed', status: 'failed' })).toMatchObject({
      label: 'Exec',
      status: 'failed',
    });
  });
});

describe('streaming config', () => {
  it('accepts core streaming settings on the channel and accounts, rejects unknown modes', () => {
    const streaming = {
      mode: 'progress',
      progress: { label: false, toolProgress: true, commandText: 'status', maxLines: 4 },
    };
    expect(MaxConfigSchema.safeParse({ streaming, accounts: { two: { streaming } } }).success).toBe(
      true,
    );
    expect(MaxConfigSchema.safeParse({ streaming: { mode: 'loud' } }).success).toBe(false);
    expect(MaxConfigSchema.safeParse({ streaming: { progress: { maxLines: 0 } } }).success).toBe(
      false,
    );
  });
});
