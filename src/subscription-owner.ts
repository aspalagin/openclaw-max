/**
 * GET /subscriptions never returns the secret. Only issue a local ownership
 * receipt for our own successful create followed by an unambiguous read-back.
 * Merely finding our configured URL on a legacy install is not proof.
 */
import { createHmac } from 'node:crypto';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';
import { writeJsonFileAtomically } from 'openclaw/plugin-sdk/json-store';
import { resolveStateDir } from 'openclaw/plugin-sdk/state-paths';

import type { MaxApi, MaxSubscription } from './api.js';
import { MAX_WEBHOOK_UPDATE_TYPES } from './monitor-types.js';
import { readMaxSubscriptions, readMaxWebhook } from './subscription-guard.js';
import { canonicalMaxWebhookUrl, subscribeMaxWebhook } from './webhook.js';

export type MaxSubscriptionOwner = {
  botUserId: number;
  accountId: string;
  webhookUrl: string;
  secret: string;
};

function receiptPath(botId: number): string {
  return join(resolveStateDir(), 'max', 'subscription-' + botId + '.json');
}

/** No token, webhook secret or full URL (which may contain secrets) on disk. */
function proof(owner: MaxSubscriptionOwner, item: MaxSubscription): string {
  return createHmac('sha256', owner.secret)
    .update(
      JSON.stringify([
        owner.botUserId,
        owner.accountId,
        canonicalMaxWebhookUrl(item.url),
        item.time,
        item.update_types?.slice().sort() ?? null,
      ]),
    )
    .digest('hex');
}

export async function createMaxSubscription(
  params: MaxSubscriptionOwner & { api: MaxApi; log?: ChannelLogSink },
): Promise<void> {
  const { api, webhookUrl, secret, log, accountId, botUserId } = params;
  await subscribeMaxWebhook({ api, webhookUrl, secret });
  const item = await readMaxWebhook(api, webhookUrl);
  if (
    !item ||
    (item.update_types &&
      JSON.stringify([...item.update_types].sort()) !==
        JSON.stringify([...MAX_WEBHOOK_UPDATE_TYPES].sort()))
  ) {
    throw new Error(
      'MAX did not confirm the requested webhook subscription; inspect GET /subscriptions',
    );
  }
  const path = receiptPath(botUserId);
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeJsonFileAtomically(path, { version: 1, proof: proof(params, item) });
  } catch {
    // As with the in-memory queue, a read-only state directory must not take
    // down a working webhook. It can never authorize a later removal.
    log?.warn(
      `[${accountId}] MAX subscription receipt not saved; switching to polling requires manual verification`,
    );
  }
}

/** A legacy install can resume without a receipt, but must never override a conflicting one. */
export async function verifyMaxSubscriptionOwner(
  owner: MaxSubscriptionOwner,
  item: MaxSubscription,
  allowLegacy = false,
): Promise<boolean> {
  let receipt: { version?: unknown; proof?: unknown } | null;
  try {
    receipt = JSON.parse(await readFile(receiptPath(owner.botUserId), 'utf8'));
  } catch (error) {
    if (allowLegacy && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error('MAX subscription receipt missing or unreadable; verify ownership manually');
  }
  if (
    receipt?.version !== 1 ||
    receipt.proof !== proof(owner, item) ||
    canonicalMaxWebhookUrl(item.url) !== owner.webhookUrl
  ) {
    throw new Error('MAX subscription ownership not confirmed; verify the URL, account and secret');
  }
  return true;
}

/**
 * MAX has no conditional DELETE. Hold both leases, bind the expected URL and
 * creation time to our receipt, and re-read immediately before consuming it.
 * Disarm before sending: neither an ambiguous response nor a crash authorizes
 * a second DELETE on restart. Never attempt a compensating POST.
 */
export async function removeOwnedMaxSubscription(
  params: MaxSubscriptionOwner & {
    api: MaxApi;
    previous: MaxSubscription;
    abortSignal: AbortSignal;
    unsubscribeOnce: MaxApi['unsubscribe'];
  },
): Promise<void> {
  const { api, previous, abortSignal, webhookUrl } = params;
  const path = receiptPath(params.botUserId);
  await verifyMaxSubscriptionOwner(params, previous);
  const current = await readMaxWebhook(api, webhookUrl);
  if (!current || proof(params, previous) !== proof(params, current)) {
    throw new Error('MAX subscription changed during switch; verify ownership manually');
  }
  if (abortSignal.aborted) return;
  await unlink(path);
  if (abortSignal.aborted) return;
  try {
    const result = await params.unsubscribeOnce(current.url);
    if (result?.success !== true || (await readMaxSubscriptions(api)).length !== 0) {
      throw new Error('MAX webhook removal not confirmed');
    }
  } catch (cause) {
    throw new Error(
      'MAX webhook removal unconfirmed; inspect GET /subscriptions before proceeding',
      { cause },
    );
  }
}
