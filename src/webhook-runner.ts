/**
 * Webhook transport: secret resolution, MAX subscription lifecycle (sync on
 * start, periodic re-check), the gateway route/target registration and the
 * account-task consumer of the ack-first per-chat update queue.
 */

import { randomBytes } from 'node:crypto';

import type { ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';
import { channelReadyPatch } from 'openclaw/plugin-sdk/gateway-runtime';

import { readSecretFile, type ResolvedMaxAccount } from './accounts.js';
import type { MaxApi, MaxUpdate } from './api.js';
import { dispatchUpdate } from './dispatch.js';
import type { MaxMonitorOptions, MaxStatusPatch } from './monitor-types.js';
import { MaxStateStore } from './state.js';
import { checkMaxPeers, readMaxWebhook } from './subscription-guard.js';
import {
  createMaxSubscription,
  type MaxSubscriptionOwner,
  verifyMaxSubscriptionOwner,
} from './subscription-owner.js';
import { type MaxUpdateJournal, openMaxUpdateJournal } from './update-journal.js';
import {
  maxUpdateDedupeKey,
  type MaxWebhookTarget,
  registerMaxWebhookRoute,
  registerMaxWebhookTarget,
  resolveMaxWebhookPath,
} from './webhook.js';
import { createMaxWebhookUpdateQueue, resolveMaxEventMaxAgeMs } from './webhook-queue.js';

/** MAX secret format (SubscriptionRequestBody.secret): 5–256 of [A-Za-z0-9_-]. */
const MAX_WEBHOOK_SECRET_PATTERN = /^[\w-]{5,256}$/;

/**
 * Webhook secret: `webhookSecret`, else `webhookSecretFile`, else one generated
 * once and kept in the account state file so restarts re-subscribe with the
 * same value (a fresh secret per start would reject MAX retries of updates
 * sent before the restart).
 * @internal exported for testing.
 */
export async function resolveMaxWebhookSecret(
  account: ResolvedMaxAccount,
  state?: MaxStateStore,
  allowGenerate = true,
): Promise<string> {
  const validate = (secret: string, source: string): string => {
    if (!MAX_WEBHOOK_SECRET_PATTERN.test(secret)) {
      throw new Error(`MAX ${source} must be 5–256 characters of A-Z, a-z, 0-9, _ and -`);
    }
    return secret;
  };

  // A webhookSecret SecretRef that did not resolve never falls back to the
  // file or a generated secret.
  if (account.secretErrors?.webhookSecret) throw new Error(account.secretErrors.webhookSecret);
  const configured = account.config.webhookSecret?.trim();
  if (configured) return validate(configured, 'webhookSecret');

  const secretFile = account.config.webhookSecretFile?.trim();
  if (secretFile) {
    const fromFile = readSecretFile(secretFile);
    if (!fromFile)
      throw new Error(
        `MAX webhookSecretFile ${secretFile} is missing, empty or not a regular file`,
      );
    return validate(fromFile, 'webhookSecretFile');
  }

  const store = state ?? new MaxStateStore(account.accountId);
  const { webhookSecret: stored } = await store.load();
  const known = typeof stored === 'string' && MAX_WEBHOOK_SECRET_PATTERN.test(stored);
  if (!known && !allowGenerate)
    throw new Error(
      'MAX existing webhook has no known local secret; verify the subscription manually',
    );
  const secret = known ? stored : generateWebhookSecret();
  try {
    await store.ensureWebhookSecret(secret);
  } catch {
    throw new Error('MAX cannot persist or verify webhook secret; check the state directory');
  }
  return secret;
}

/** How often webhook mode re-checks that MAX still holds our subscription. */
export const MAX_SUBSCRIPTION_CHECK_INTERVAL_MS = 12 * 60 * 1000;

async function readVerifiedWebhook(owner: MaxSubscriptionOwner & { api: MaxApi }) {
  const item = await readMaxWebhook(owner.api, owner.webhookUrl);
  if (item) await verifyMaxSubscriptionOwner(owner, item, true);
  return item;
}

/** A tick may restore a dropped subscription, never replace another one. Drain
 * in-flight writes before releasing the account's exclusive consumer lease. */
export function startMaxSubscriptionWatch(
  params: MaxSubscriptionOwner & {
    api: MaxApi;
    abortSignal: AbortSignal;
    log?: ChannelLogSink;
    intervalMs?: number;
    checkPeers?: () => Promise<void>;
  },
): () => Promise<void> {
  const { accountId, abortSignal, log } = params;
  let pending: Promise<void> | undefined;
  let stopped = false;
  const check = async (): Promise<void> => {
    try {
      if (await readVerifiedWebhook(params)) return;
      if (stopped) return;
      await params.checkPeers?.();
      if (stopped || (await readVerifiedWebhook(params))) return;
      if (stopped) return;
    } catch (err) {
      log?.warn(`[${accountId}] MAX subscription check failed: ${String(err)}`);
      return;
    }
    log?.warn(`[${accountId}] MAX webhook subscription is gone; re-subscribing`);
    try {
      await createMaxSubscription(params);
      log?.info(`[${accountId}] MAX webhook re-subscribed`);
    } catch (err) {
      log?.error(`[${accountId}] MAX webhook re-subscribe failed: ${String(err)}`);
    }
  };
  const timer = setInterval(() => {
    if (!stopped && !pending)
      pending = check().finally(() => {
        pending = undefined;
      });
  }, params.intervalMs ?? MAX_SUBSCRIPTION_CHECK_INTERVAL_MS);
  timer.unref?.();
  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
    abortSignal.removeEventListener('abort', stop);
  };
  if (abortSignal.aborted) stop();
  else abortSignal.addEventListener('abort', stop, { once: true });
  return async () => {
    stop();
    await pending;
  };
}

export async function startMaxWebhook(
  opts: MaxMonitorOptions,
  botUserId: number,
  webhookUrl: string,
  registerCommands: () => Promise<void>,
): Promise<void> {
  const { api, account, config, abortSignal, log, statusSink } = opts;
  const existing = await readMaxWebhook(api, webhookUrl);
  if (abortSignal.aborted) return;
  const webhookPath = resolveMaxWebhookPath(account.config.webhookPath, webhookUrl);
  const webhookSecret = await resolveMaxWebhookSecret(account, opts.state, !existing);

  const subscription = {
    api,
    accountId: account.accountId,
    botUserId,
    webhookUrl,
    secret: webhookSecret,
    log,
  };
  // Reject conflicts before exposing a route, even while recovering the queue.
  if (existing) await verifyMaxSubscriptionOwner(subscription, existing, true);
  log?.info(`[${account.accountId}] MAX webhook mode`);

  // Like Telegram webhook mode: no transport-activity timestamp, so the health
  // policy never flags a quiet (but healthy) webhook as a stale socket.
  statusSink?.({
    mode: 'webhook',
    connected: false,
    lastConnectedAt: null,
    lastEventAt: null,
    lastTransportActivityAt: null,
  } as MaxStatusPatch);

  // MAX requires HTTP 200 within 30s while agent runs regularly take minutes.
  // The route handler records and enqueues before the ack; this account task
  // dispatches (see webhook-queue.ts: dispatching from the request context
  // fails with GatewayDrainingError once the request's work admission is
  // released).
  const journal = await openWebhookJournal(opts);
  opts.journal = journal;
  const queueConfig = account.config.webhookQueue;
  const queue = createMaxWebhookUpdateQueue({
    accountId: account.accountId,
    journal,
    pendingLimit: queueConfig?.maxPending,
    overflow: queueConfig?.overflow,
    maxAgeMs: resolveMaxEventMaxAgeMs(account.config.maxEventAgeMinutes),
    onWarn: (message) => log?.warn(message),
  });
  if (journal) {
    // Before the route exists: what an earlier process accepted goes first.
    try {
      const { recovered, stale, unreadable } = await queue.recover();
      if (recovered + stale + unreadable > 0) {
        log?.warn(
          `[${account.accountId}] MAX webhook queue: ${recovered} update(s) accepted before the restart queued again, ${stale} stale skipped (maxEventAgeMinutes), ${unreadable} unreadable dropped`,
        );
      }
    } catch (err) {
      log?.error(`[${account.accountId}] MAX webhook queue recovery failed: ${String(err)}`);
    }
  }
  let ready = false;
  const onUpdate = async (update: MaxUpdate): Promise<void> => {
    const at = Date.now();
    if (ready)
      statusSink?.(
        channelReadyPatch({
          lastConnectedAt: at,
          lastEventAt: at,
          mode: 'webhook',
        }) as MaxStatusPatch,
      );
    const result = await queue.admit(update, maxUpdateDedupeKey(update));
    if (result === 'duplicate') {
      log?.debug?.(`[${account.accountId}] MAX webhook: duplicate ${update.update_type} skipped`);
    }
  };

  const target: MaxWebhookTarget = {
    account,
    config,
    path: webhookPath,
    secret: webhookSecret,
    onUpdate,
    log: (msg) => log?.debug?.(msg),
    error: (msg) => log?.error(msg),
  };

  let unregisterTarget: (() => void) | undefined;
  let unregisterRoute: (() => void) | undefined;
  let stopWatch: (() => Promise<void>) | undefined;
  try {
    if (abortSignal.aborted) return;
    unregisterTarget = registerMaxWebhookTarget(target);
    // Route first: MAX may deliver the moment the subscription exists.
    unregisterRoute = registerMaxWebhookRoute({
      path: webhookPath,
      accountId: account.accountId,
      log: (msg) => log?.warn(`[${account.accountId}] ${msg}`),
      register: opts.registerWebhookRoute,
    });
    // A previous plugin version may have set up this exact webhook. Resume
    // with its known secret, without claiming or overwriting its subscription.
    const current = await readVerifiedWebhook(subscription);
    if (existing?.time !== current?.time)
      throw new Error('MAX subscription changed during startup');
    if (abortSignal.aborted) return;
    if (!current) await createMaxSubscription(subscription);
    if (abortSignal.aborted) return;
    await registerCommands();
    if (abortSignal.aborted) return;
    log?.info(`[${account.accountId}] MAX webhook subscribed`);
    ready = true;
    statusSink?.(channelReadyPatch({ mode: 'webhook' }) as MaxStatusPatch);
    stopWatch = startMaxSubscriptionWatch({
      ...subscription,
      abortSignal,
      checkPeers: async () => {
        await checkMaxPeers(opts, webhookUrl);
        if ((await resolveMaxWebhookSecret(account, opts.state, false)) !== webhookSecret)
          throw new Error('MAX webhook secret changed; restart before re-subscribing');
      },
    });

    // Runs until abort; every dispatch starts here, under the account task.
    await queue.consume({
      dispatch: (update) => dispatchUpdate(update, opts),
      abortSignal,
      onError: (err, update) =>
        log?.error(
          `[${account.accountId}] Webhook update dispatch failed (${update.update_type}): ${String(err)}`,
        ),
      onWarn: (message) => log?.warn(message),
      onInfo: (message) => log?.info(message),
    });
  } catch (err) {
    log?.error(`[${account.accountId}] MAX webhook failed: ${String(err)}`);
    statusSink?.({ mode: 'webhook', connected: false, lastError: String(err) } as MaxStatusPatch);
    throw err;
  } finally {
    // Keep the subscription so MAX can redeliver across a restart.
    ready = false;
    queue.close();
    unregisterTarget?.();
    try {
      unregisterRoute?.();
    } finally {
      await stopWatch?.();
    }
    statusSink?.({ mode: 'webhook', connected: false } as MaxStatusPatch);
  }
}

/**
 * The account's durable webhook journal, or undefined for the in-memory queue
 * (webhookQueue.mode "memory", or the state directory is not writable).
 */
async function openWebhookJournal(opts: MaxMonitorOptions): Promise<MaxUpdateJournal | undefined> {
  const { account, log } = opts;
  if (account.config.webhookQueue?.mode === 'memory') {
    log?.info(
      `[${account.accountId}] MAX webhook queue in memory (webhookQueue.mode "memory"): updates acknowledged but not yet handled are lost on restart`,
    );
    return undefined;
  }
  try {
    return await openMaxUpdateJournal({
      accountId: account.accountId,
      warn: (message) => log?.warn(`[${account.accountId}] ${message}`),
    });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    log?.warn(
      `[${account.accountId}] MAX webhook durable queue unavailable (${typeof code === 'string' ? code : String(err)}); using the in-memory queue — updates acknowledged but not yet handled are lost on restart`,
    );
    return undefined;
  }
}

/** MAX webhook secret: 5–256 chars of [A-Za-z0-9-]. */
function generateWebhookSecret(): string {
  return randomBytes(24).toString('base64url').replace(/_/g, '-');
}
