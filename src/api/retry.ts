import { MaxNetworkConfigError } from '../network.js';
import { MaxApiError, MaxApiResultError, MaxRequestTimeoutError } from './errors.js';

/**
 * Whether an error is safe to retry. `idempotent` gates the ambiguous cases:
 * for non-idempotent calls (POST /messages, POST /answers) a 5xx or network
 * failure may mean the request WAS applied server-side, so retrying would
 * duplicate the message — only a definite 429 (never applied) is retried.
 */
function isRetryableError(err: unknown, idempotent: boolean): boolean {
  if (err instanceof MaxNetworkConfigError || err instanceof MaxApiResultError) return false;
  // Neither timeout phase proves the server rejected the write.
  if (err instanceof MaxRequestTimeoutError) return idempotent;
  if (err instanceof MaxApiError) {
    if (err.status === 429) return true; // rate-limited: request was rejected, safe to retry
    // 500 excluded everywhere: the request may have been applied.
    if (err.status === 502 || err.status === 503 || err.status === 504) return idempotent;
    return false;
  }
  if (err instanceof Error && err.name === 'AbortError') return false;
  // undici network-level failure (fetch failed, ECONNRESET, socket hang up…):
  // ambiguous — the request may have reached the server, so retry only if idempotent.
  return idempotent && (err instanceof TypeError || err instanceof Error);
}

const IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE']);

const MIN_DELAY_MS = 500;
const MAX_DELAY_MS = 5_000;

function waitToRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Keep MAX's bounded exponential backoff independent of the host SDK. The
 * configured count includes the first attempt; zero means no retries. */
export async function retryMaxRequest<T>(
  method: string,
  attempts: number,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const maxAttempts = Number.isFinite(attempts) ? Math.max(1, Math.round(attempts)) : 3;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (err) {
      signal?.throwIfAborted();
      if (attempt >= maxAttempts || !isRetryableError(err, IDEMPOTENT_METHODS.has(method)))
        throw err;
      const retryAfter = err instanceof MaxApiError ? err.retryAfterMs : undefined;
      if (retryAfter !== undefined && retryAfter > MAX_DELAY_MS) throw err;
      const delay = retryAfter ?? MIN_DELAY_MS * 2 ** (attempt - 1);
      await waitToRetry(Math.min(MAX_DELAY_MS, Math.max(delay, MIN_DELAY_MS)), signal);
    }
  }
}
