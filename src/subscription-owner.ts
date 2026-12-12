/**
 * GET /subscriptions never returns the secret. Only issue a local ownership
 * receipt for our own successful create followed by an unambiguous read-back.
 * Merely finding our configured URL on a legacy install is not proof.
 */
import { createHmac } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ChannelLogSink } from 'openclaw/plugin-sdk/channel-contract';
import { writeJsonFileAtomically } from 'openclaw/plugin-sdk/json-store';
import { resolveStateDir } from 'openclaw/plugin-sdk/state-paths';

import type { MaxApi, MaxSubscription } from './api.js';
import { readMaxWebhook } from './subscription-guard.js';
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
  if (!item) {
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
