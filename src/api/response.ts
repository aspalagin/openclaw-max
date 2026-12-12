import { getMaxLogger } from '../runtime.js';
import { assertMaxCallbackConfirmed, confirmedMaxMessageId } from '../delivery-confirmation.js';
import type { MaxSimpleResult, MaxSendResult } from '../types.js';
import { describeMaxErrorBody, MaxApiError, MaxApiResultError } from './errors.js';
import type { MaxResponse } from './http.js';

/** Round trips slower than this are logged, to fingerprint a stalling path. */
const MAX_SLOW_REQUEST_MS = 5_000;

export async function readMaxResponse<T>(
  res: MaxResponse,
  method: string,
  path: string,
  startedAt: number,
  signal: AbortSignal,
  delivery: boolean,
): Promise<T> {
  const json = (await res.json().catch(() => {
    // Aborting a body read is not a successful empty response.
    signal.throwIfAborted();
    return null;
  })) as T;

  const elapsedMs = Date.now() - startedAt;
  // The long poll blocks server-side for its `timeout` seconds by design, so
  // it is excluded here; every other call reaching the server slowly is a
  // fingerprint that points away from a connect hang.
  if (elapsedMs > MAX_SLOW_REQUEST_MS && path !== '/updates') {
    getMaxLogger().error(`[MAX API] ${method} ${path} slow: ${elapsedMs}ms (status ${res.status})`);
  }

  const result = json as Partial<MaxSimpleResult> | null;
  const refused = res.ok && result?.success === false;
  if (!res.ok || refused) {
    // Never log the request body: it may carry the webhook secret (POST
    // /subscriptions) or private message text. Log only method+path+status
    // and the MAX error code (describeMaxErrorBody).
    const detail = describeMaxErrorBody(json);
    const status = refused ? `${res.status} success=false` : String(res.status);
    const summary = `${method} ${path} → ${status}${detail ? ` (${detail})` : ''}`;
    getMaxLogger().error(`[MAX API] ${summary}`);
    if (refused) {
      // Do not retain the free-form response message, even on the error object.
      const code =
        typeof result.code === 'string' || result.code === null ? result.code : undefined;
      throw new MaxApiResultError(`MAX API ${summary}`, res.status, code);
    }
    const error = new MaxApiError(`MAX API ${summary}`, res.status, json);
    const retryAfter = res.headers?.get?.('retry-after');
    if (retryAfter) {
      const delay = Number.isFinite(Number(retryAfter))
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(delay) && delay > 0) error.retryAfterMs = delay;
    }
    throw error;
  }

  if (delivery) {
    if (path === '/answers') assertMaxCallbackConfirmed(json as MaxSimpleResult);
    else confirmedMaxMessageId(json as MaxSendResult);
  }
  return json;
}
