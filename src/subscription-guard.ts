/** Read-only checks shared by startup and webhook repair. Never infer an empty list from an error. */
import {
  isMaxAccountConfigured,
  listMaxAccountIds,
  readMaxAccount,
  readSecretFile,
  type ResolvedMaxAccount,
  resolveMaxAccountNetwork,
} from './accounts.js';
import { MaxApi, type MaxSubscription } from './api.js';
import {
  MAX_PREVIOUS_WEBHOOK_TYPES,
  MAX_WEBHOOK_UPDATE_TYPES,
  type MaxMonitorOptions,
  resolveMaxTransport,
} from './monitor-types.js';
import { canonicalMaxWebhookUrl, resolveMaxWebhookPath } from './webhook.js';

export function maxWebhookUrl(opts: MaxMonitorOptions): string | undefined {
  const { config } = opts.account;
  if (resolveMaxTransport(config) !== 'webhook') return undefined;
  const raw = config.webhookUrl?.trim();
  if (!raw) throw new Error('MAX transport "webhook" requires webhookUrl');
  return canonicalMaxWebhookUrl(raw);
}

export async function readMaxSubscriptions(api: MaxApi): Promise<MaxSubscription[]> {
  const response = await api.getSubscriptions();
  if (
    !Array.isArray(response?.subscriptions) ||
    ('success' in response && response.success !== true)
  ) {
    throw new Error('MAX invalid GET /subscriptions response; cannot verify ownership');
  }
  for (const item of response.subscriptions) {
    if (
      !Number.isSafeInteger(item?.time) ||
      item.time <= 0 ||
      (item.update_types != null &&
        (!Array.isArray(item.update_types) ||
          !item.update_types.every((type) => typeof type === 'string')))
    ) {
      throw new Error('MAX invalid subscription; cannot verify ownership');
    }
    canonicalMaxWebhookUrl(item.url);
  }
  return response.subscriptions;
}

/** No other URL, not even alongside the expected one. */
export async function readMaxWebhook(
  api: MaxApi,
  url: string,
  { allowPreviousFilter = false } = {},
): Promise<MaxSubscription | undefined> {
  const expected = canonicalMaxWebhookUrl(url);
  const subscriptions = await readMaxSubscriptions(api);
  if (
    subscriptions.length > 1 ||
    subscriptions.some((item) => canonicalMaxWebhookUrl(item.url) !== expected)
  ) {
    throw new Error('MAX conflicting webhook subscription; verify ownership before switching URLs');
  }
  // An omitted filter can mean all events. Never accept a previous filter as
  // confirmation of a new POST; only resume the exact previous set in place.
  const types = subscriptions[0]?.update_types;
  const matches = (expected: string[]) =>
    types?.length === expected.length && expected.every((type) => types.includes(type));
  if (
    types != null &&
    !matches(MAX_WEBHOOK_UPDATE_TYPES) &&
    !(allowPreviousFilter && matches(MAX_PREVIOUS_WEBHOOK_TYPES))
  ) {
    throw new Error('MAX webhook update_types mismatch; inspect GET /subscriptions');
  }
  return subscriptions[0];
}

export function requireMaxBotId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error('MAX GET /me did not confirm the bot identity');
  return id;
}

function configuredSecret(account: ResolvedMaxAccount): string | undefined {
  const { webhookSecret, webhookSecretFile } = account.config;
  return (
    webhookSecret?.trim() ||
    (webhookSecretFile ? readSecretFile(webhookSecretFile.trim()) : undefined)
  );
}

/**
 * The subscriptions API is scoped to one bot. Check configured peers too:
 * a different token may name the same bot, and a peer may still subscribe
 * to an old URL that is no longer in its config. No global lookup exists.
 */
export async function checkMaxPeers(opts: MaxMonitorOptions, url?: string): Promise<void> {
  const { account, config: cfg } = opts;
  const peers = listMaxAccountIds(cfg)
    .filter((id) => id !== account.accountId)
    .map((accountId) => readMaxAccount({ cfg, accountId }))
    .filter((peer) => peer.enabled);
  for (const peer of peers) {
    if (peer.token && peer.token.trim() === account.token.trim()) {
      throw new Error('MAX duplicate bot token in account ' + peer.accountId);
    }
    const otherUrl = peer.config.webhookUrl?.trim();
    if (url && otherUrl && resolveMaxTransport(peer.config) === 'webhook') {
      if (canonicalMaxWebhookUrl(otherUrl) === url) {
        throw new Error('MAX duplicate webhook URL in account ' + peer.accountId);
      }
      if (
        resolveMaxWebhookPath(peer.config.webhookPath, otherUrl) ===
        resolveMaxWebhookPath(account.config.webhookPath, url)
      ) {
        const secret = configuredSecret(account);
        if (secret && secret === configuredSecret(peer))
          throw new Error('MAX accounts sharing a webhook path require distinct secrets');
      }
    }
  }
  for (const peer of peers) {
    if (!isMaxAccountConfigured(peer)) continue;
    if (!peer.token)
      throw new Error('MAX cannot verify bot identity for account ' + peer.accountId);
    const api = new MaxApi({ token: peer.token, network: resolveMaxAccountNetwork(peer) });
    if (requireMaxBotId((await api.getMe()).user_id) === opts.botUserId) {
      throw new Error('MAX duplicate bot identity in account ' + peer.accountId);
    }
    if (
      url &&
      (await readMaxSubscriptions(api)).some((item) => canonicalMaxWebhookUrl(item.url) === url)
    ) {
      throw new Error('MAX webhook URL occupied by account ' + peer.accountId);
    }
  }
}
