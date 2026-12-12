/**
 * Exclusive IPC names, not PID files: no expiry that might evict a live but
 * suspended consumer. Linux abstract sockets and Windows pipes disappear
 * with the process, including after SIGKILL. Other Unix systems may need a
 * stale socket removed after a crash; never unlink an unverified owner.
 * This guard is local to the IPC namespace, not a distributed lock.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';

function leaseName(key: string): string {
  const name = 'openclaw-max-' + createHash('sha256').update(key).digest('hex');
  if (process.platform === 'win32') return '\\\\.\\pipe\\' + name;
  if (process.platform === 'linux') return '\0' + name;
  return '/tmp/' + name + '.sock';
}

async function withLease(key: string, label: string, run: () => Promise<void>): Promise<void> {
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: leaseName(key), exclusive: true }, () => {
        server.off('error', reject);
        server.unref();
        resolve();
      });
    });
  } catch (cause) {
    throw new Error(`MAX ${label} consumer lock unavailable; check for another running gateway`, {
      cause,
    });
  }
  try {
    await run();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export function withMaxWebhookUrlLease(
  canonicalUrl: string,
  run: () => Promise<void>,
): Promise<void> {
  return withLease('url:' + canonicalUrl, 'webhook URL', run);
}

/** A bot cannot run two transports; two different bots cannot claim one public URL. */
export async function withMaxConsumerLease(
  botUserId: number,
  canonicalUrl: string | undefined,
  run: () => Promise<void>,
): Promise<void> {
  await withLease('bot:' + botUserId, 'bot', () =>
    canonicalUrl ? withMaxWebhookUrlLease(canonicalUrl, run) : run(),
  );
}
