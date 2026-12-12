/**
 * MAX monitor — receives updates (long polling or webhook) and dispatches them
 * to OpenClaw.
 *
 * Uses the same inbound pipeline as other channel plugins:
 * finalizeInboundContext → dispatchReplyWithBufferedBlockDispatcher
 *
 * Roles: polling.ts / webhook-runner.ts (transports) → dispatch.ts (by
 * update_type) → inbound.ts (gates, context, agent run; attachments in
 * inbound-attachments.ts) / callbacks.ts (button presses) → deliver.ts and
 * stream-draft.ts (replies).
 */

import { withMaxConsumerLease } from './consumer-lease.js';
import type { MaxMonitorOptions } from './monitor-types.js';
import {
  assertMaxPollingAvailable,
  type MaxConsumerOptions,
  startMaxPollingLoop,
} from './polling.js';
import { MaxStateStore } from './state.js';
import { checkMaxPeers, maxWebhookUrl, requireMaxBotId } from './subscription-guard.js';
import { startMaxWebhook } from './webhook-runner.js';

export {
  MAX_SUBSCRIBED_UPDATE_TYPES,
  MAX_WEBHOOK_UPDATE_TYPES,
  type MaxMonitorOptions,
  type MaxStatusPatch,
  type MaxTransport,
  resolveMaxTransport,
} from './monitor-types.js';

export async function startMaxPolling(opts: MaxConsumerOptions): Promise<void> {
  const { account, api, abortSignal, log } = opts;
  if (abortSignal.aborted) return;
  const url = maxWebhookUrl(opts);
  if (opts.botUserId == null) {
    const me = await api.getMe();
    opts.botUserId = requireMaxBotId(me?.user_id);
    opts.botUsername = me.username ?? undefined;
    if (me.username) log?.info(`[${account.accountId}] MAX bot @${me.username}`);
  }
  const botId = requireMaxBotId(opts.botUserId);
  await withMaxConsumerLease(botId, url, async () => {
    if (abortSignal.aborted) return;
    await checkMaxPeers(opts, url);
    opts.state ??= new MaxStateStore(account.accountId, (err) => {
      log?.error(`[${account.accountId}] MAX state persist failed: ${String(err)}`);
    });
    try {
      await opts.state.load();
    } catch (err) {
      log?.error(`[${account.accountId}] MAX state load failed: ${String(err)}`);
    }
    if (abortSignal.aborted) return;
    if (url) {
      await startMaxWebhook(opts, botId, url, () => registerCommands(opts));
    } else {
      await assertMaxPollingAvailable(opts, botId);
      await registerCommands(opts);
      if (!abortSignal.aborted) await startMaxPollingLoop(opts);
    }
  });
}

/** Even PATCH /me must wait until the transport checks have succeeded. */
async function registerCommands(opts: MaxMonitorOptions): Promise<void> {
  const { account, api, config, log, abortSignal } = opts;
  const commands = config.channels?.max?.commands as
    Array<{ name: string; description?: string }> | undefined;
  if (!commands?.length || abortSignal.aborted) return;
  try {
    await api.setMyCommands(commands);
    log?.info(`[${account.accountId}] Registered ${commands.length} bot commands`);
  } catch (err) {
    log?.error(`[${account.accountId}] Failed to register commands: ${String(err)}`);
  }
}
