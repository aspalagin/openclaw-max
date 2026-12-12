/**
 * Persistent per-account MAX state: long-polling marker, chat registry and the
 * auto-generated webhook secret.
 *
 * The marker survives gateway restarts so updates are neither replayed nor
 * lost past the server-side retention window. The chat registry replaces the
 * deprecated GET /chats (June 2026): chats are collected from bot_added /
 * bot_started / chat_title_changed updates and passively from group messages
 * and from dialogs with admitted senders.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { writeJsonFileAtomically } from 'openclaw/plugin-sdk/json-store';

import { readJsonFileWithFallback } from './json-store-compat.js';
import { resolveStateDir } from 'openclaw/plugin-sdk/state-paths';

export interface MaxChatRegistryEntry {
  chatId: number;
  /** "chat" | "channel" | "dialog" */
  type?: string;
  title?: string;
  addedAt?: number;
  /** Set when bot_removed / dialog_removed arrives; cleared on re-add */
  removedAt?: number;
  /** bot_stopped in a dialog: user halted the bot */
  stopped?: boolean;
  /** Last dialog_muted.muted_until reported by MAX; cleared by dialog_unmuted. */
  mutedUntil?: number;
  /** Dialogs: last message of an admitted sender (to the minute) */
  lastInboundAt?: number;
}

export interface MaxAccountState {
  marker?: number | null;
  chats?: Record<string, MaxChatRegistryEntry>;
  /** Auto-generated webhook secret, kept so a restart re-subscribes with the same one */
  webhookSecret?: string;
}

export function resolveMaxStatePath(accountId: string): string {
  const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(resolveStateDir(), 'max', `state-${safeId}.json`);
}

export async function loadMaxAccountState(accountId: string): Promise<MaxAccountState> {
  const { value } = await readJsonFileWithFallback<MaxAccountState>(
    resolveMaxStatePath(accountId),
    {},
  );
  return value && typeof value === 'object' ? value : {};
}

export async function saveMaxAccountState(
  accountId: string,
  state: MaxAccountState,
): Promise<void> {
  const filePath = resolveMaxStatePath(accountId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeJsonFileAtomically(filePath, state);
}

/**
 * In-memory handle over the persisted state with coalesced writes.
 * Mutations mark the state dirty; flushes are serialized and best-effort.
 */
export class MaxStateStore {
  private state: MaxAccountState = {};
  private dirty = false;
  private flushing: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(
    private accountId: string,
    private onError?: (err: unknown) => void,
  ) {}

  async load(): Promise<MaxAccountState> {
    if (!this.loaded) {
      this.state = await loadMaxAccountState(this.accountId);
      this.loaded = true;
    }
    return this.state;
  }

  get marker(): number | null | undefined {
    return this.state.marker;
  }

  setMarker(marker: number | null): void {
    if (this.state.marker === marker) return;
    this.state.marker = marker;
    this.scheduleFlush();
  }

  get webhookSecret(): string | undefined {
    return this.state.webhookSecret;
  }

  /** Unlike marker/chat flushes this must succeed before POST. Never publish a
   * candidate to other writes or a restarted monitor until it reads back. */
  ensureWebhookSecret(secret: string): Promise<void> {
    const saved = this.flushing.then(async () => {
      if (this.state.webhookSecret !== secret) {
        await saveMaxAccountState(this.accountId, { ...this.state, webhookSecret: secret });
      }
      if ((await loadMaxAccountState(this.accountId)).webhookSecret !== secret) {
        throw new Error('MAX webhook secret not confirmed on disk');
      }
      this.state.webhookSecret = secret;
    });
    this.flushing = saved.catch((err) => this.onError?.(err));
    return saved;
  }

  get chats(): Record<string, MaxChatRegistryEntry> {
    if (!this.state.chats) this.state.chats = {};
    return this.state.chats;
  }

  upsertChat(chatId: number, patch: Partial<MaxChatRegistryEntry>): void {
    const key = String(chatId);
    const existing = this.chats[key];
    const next: MaxChatRegistryEntry = { ...existing, ...patch, chatId };
    // A re-appearing chat is no longer removed/stopped unless the patch says so
    if (
      patch.removedAt === undefined &&
      existing?.removedAt !== undefined &&
      patch.addedAt !== undefined
    ) {
      delete next.removedAt;
    }
    this.chats[key] = next;
    this.scheduleFlush();
  }

  hasChat(chatId: number): boolean {
    return String(chatId) in this.chats;
  }

  /** True only if the chat is known AND not marked removed. */
  hasActiveChat(chatId: number): boolean {
    const entry = this.chats[String(chatId)];
    return Boolean(entry) && entry.removedAt == null;
  }

  private scheduleFlush(): void {
    this.dirty = true;
    this.flushing = this.flushing.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await saveMaxAccountState(this.accountId, this.state);
      } catch (err) {
        this.onError?.(err);
      }
    });
  }

  /** Wait for pending writes (used on shutdown/tests). */
  async flush(): Promise<void> {
    await this.flushing;
  }
}
