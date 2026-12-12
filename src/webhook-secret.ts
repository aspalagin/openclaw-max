import { randomBytes } from 'node:crypto';

import { readSecretFile, type ResolvedMaxAccount } from './accounts.js';
import { MaxStateStore } from './state.js';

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

/** MAX webhook secret: 5–256 chars of [A-Za-z0-9-]. */
function generateWebhookSecret(): string {
  return randomBytes(24).toString('base64url').replace(/_/g, '-');
}
