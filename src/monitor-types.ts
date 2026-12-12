/**
 * Shared monitor contracts: options every transport and handler receives,
 * the gateway status patch shape, and the update types this channel consumes.
 */

import type { ChannelAccountSnapshot, ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';
import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import type { registerPluginHttpRoute } from 'openclaw/plugin-sdk/webhook-ingress';

import type { MaxAccountConfig, ResolvedMaxAccount } from './accounts.js';
import type { MaxApi, MaxUpdateType } from './api.js';
import type { MaxStateStore } from './state.js';
import type { MaxUpdateJournal } from './update-journal.js';

/**
 * Runtime status patches published to the gateway. Activity timestamps are not
 * enough: the gateway leaves an account in `lifecycle: "starting"` until the
 * transport reports `connected`, and its health policy can only detect a dead
 * socket from `lastTransportActivityAt`.
 */
export type MaxStatusPatch = Partial<ChannelAccountSnapshot>;

export interface MaxMonitorOptions {
  api: MaxApi;
  account: ResolvedMaxAccount;
  config: OpenClawConfig;
  abortSignal: AbortSignal;
  botUserId?: number;
  botUsername?: string;
  log?: ChannelLogSink;
  statusSink?: (patch: MaxStatusPatch) => void;
  /** Persistent marker + chat registry (created by startMaxPolling when absent) */
  state?: MaxStateStore;
  /** The transport's durable update journal (dedupe keys of handled updates), if any */
  journal?: MaxUpdateJournal;
  /** Gateway route registration; defaults to plugin-sdk registerPluginHttpRoute (tests inject a mock) */
  registerWebhookRoute?: typeof registerPluginHttpRoute;
}

const PREVIOUS_POLLING_TYPES: MaxUpdateType[] = [
  'message_created',
  'message_callback',
  'message_edited',
  'message_removed',
  'comment_created',
  'comment_edited',
  'comment_removed',
  'bot_started',
  'bot_stopped',
  'bot_added',
  'bot_removed',
  'dialog_cleared',
  'dialog_removed',
  'chat_title_changed',
];

/** Existing 0.11 webhooks can resume read-only with their original filter. */
export const MAX_PREVIOUS_WEBHOOK_TYPES: MaxUpdateType[] = [
  ...PREVIOUS_POLLING_TYPES,
  'bot_admin_permissions_changed',
];

/** Shared by long polling (types filter) and new webhook subscriptions (update_types). */
export const MAX_SUBSCRIBED_UPDATE_TYPES: MaxUpdateType[] = [
  ...PREVIOUS_POLLING_TYPES,
  'user_added',
  'user_removed',
  'dialog_muted',
  'dialog_unmuted',
];

/** MAX delivers changes to the bot's admin rights via webhook only. */
export const MAX_WEBHOOK_UPDATE_TYPES: MaxUpdateType[] = [
  ...MAX_SUBSCRIBED_UPDATE_TYPES,
  'bot_admin_permissions_changed',
];

export type MaxTransport = 'polling' | 'webhook';

/** Explicit `transport` wins; otherwise a configured webhookUrl selects webhook mode. */
export function resolveMaxTransport(config: MaxAccountConfig): MaxTransport {
  if (config.transport === 'polling' || config.transport === 'webhook') return config.transport;
  return config.webhookUrl?.trim() ? 'webhook' : 'polling';
}
