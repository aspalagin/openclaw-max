import { createHash } from 'node:crypto';

import { lookupMaxNetwork, type MaxNetwork } from '../network.js';
import { getMaxLogger } from '../runtime.js';
import { MaxApiError, MaxApiResultError, MaxRequestTimeoutError } from './errors.js';
import { maxFetch, type MaxResponse } from './http.js';
import { type MaxChatSendLimiter, scheduleMaxRequest } from './limits.js';
import { readMaxResponse } from './response.js';
import { retryMaxRequest } from './retry.js';

/**
 * Default per-request deadline. Raised from 10s after an intermittent in-process
 * stall aborted sends at exactly 10s ("This operation was aborted") while the
 * same request from a fresh process completed in <300ms. The long poll sets its
 * own (longer) timeout, so this only bounds one-shot calls like send/edit/get.
 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Provided only by the host, never by message payloads. */
export interface MaxDispatch {
  signal?: AbortSignal;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
}

export interface MaxApiOptions {
  dispatch?: MaxDispatch;
  token: string;
  /** Overrides the API base URL of the network settings (tests). */
  baseUrl?: string;
  /**
   * Network settings for this client; default: those bound to the token by
   * resolveMaxAccount (network.ts), else the public endpoint, direct.
   */
  network?: MaxNetwork;
  timeoutMs?: number;
  /** Retry attempts for transient errors (429 / 502-504 / network). 0 disables. Default 3. */
  retryAttempts?: number;
  /** Per-chat send limiter for POST /messages; defaults to the process-wide one, null disables. */
  sendLimiter?: MaxChatSendLimiter | null;
}

type RequestOptions = {
  timeoutMs?: number;
  retryAttempts?: number;
  signal?: AbortSignal;
  chat?: string;
  answer?: boolean;
};

export class MaxTransport {
  private readonly dispatch?: MaxDispatch;
  private token: string;
  private baseUrl: string | undefined;
  private explicitNetwork: MaxNetwork | undefined;
  private timeoutMs: number;
  private retryAttempts: number;
  private readonly sendLimiter?: MaxChatSendLimiter | null;
  /** Limiter key prefix: the same chat under two bots has two budgets. */
  readonly tokenKey: string;

  constructor(opts: MaxApiOptions) {
    this.token = opts.token;
    this.dispatch = opts.dispatch;
    this.sendLimiter = opts.sendLimiter;
    this.tokenKey = createHash('sha256').update(opts.token).digest('hex').slice(0, 12);
    this.baseUrl = opts.baseUrl?.replace(/\/+$/, '');
    this.explicitNetwork = opts.network;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const envAttempts = Number(process.env.OPENCLAW_MAX_RETRY_ATTEMPTS);
    this.retryAttempts =
      opts.retryAttempts ?? (Number.isFinite(envAttempts) && envAttempts >= 0 ? envAttempts : 3);
  }

  // ── HTTP helpers ──

  /**
   * Current network settings, read per request so a config reload applies to
   * long-lived clients too. Throws MaxNetworkConfigError for a bad config.
   */
  private network(): MaxNetwork {
    const network = this.explicitNetwork ?? lookupMaxNetwork(this.token);
    return this.baseUrl ? { ...network, apiBaseUrl: this.baseUrl } : network;
  }

  /** Proxy for media downloads of this account (runtime media fetch), if any. */
  mediaProxyUrl(): string | undefined {
    return this.network().proxyUrl;
  }

  /** Upload hosts get multipart bytes and the account's network policy, never the bot token. */
  upload(
    uploadUrl: string,
    multipart: { body: Buffer; contentType: string },
  ): Promise<MaxResponse> {
    const signal = this.dispatch?.signal;
    return scheduleMaxRequest(
      this.tokenKey,
      () => {
        signal?.throwIfAborted();
        this.dispatch?.assertDirectAdapterHandoff?.();
        return maxFetch(
          uploadUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': multipart.contentType,
              'Content-Length': String(multipart.body.byteLength),
            },
            body: multipart.body,
            signal,
          },
          this.mediaProxyUrl(),
        );
      },
      { signal },
    );
  }

  private async requestOnce<T>(
    method: string,
    path: string,
    url: string,
    body: string | undefined,
    proxyUrl: string | undefined,
    { timeoutMs, signal: externalSignal }: RequestOptions,
  ): Promise<T> {
    const delivery =
      method === 'POST' &&
      (path === '/messages' || path === '/answers' || path.endsWith('/comments'));
    // A 307/308 can replay a mutation inside fetch, even with a single attempt.
    const subscriptionMutation =
      path === '/subscriptions' && (method === 'POST' || method === 'DELETE');
    externalSignal?.throwIfAborted();
    if (delivery && this.dispatch?.onPlatformSendDispatch)
      await this.dispatch.onPlatformSendDispatch();
    externalSignal?.throwIfAborted();
    this.dispatch?.assertDirectAdapterHandoff?.();
    const controller = new AbortController();
    let timedOutByUs = false;
    let gotResponse = false;
    const startedAt = Date.now();
    const timeout = setTimeout(() => {
      timedOutByUs = true;
      controller.abort();
    }, timeoutMs ?? this.timeoutMs);
    // A caller-supplied signal (the channel stop) must cancel the in-flight
    // request, not just be polled between requests: a 35s long poll otherwise
    // keeps running long after the gateway asked the channel to stop.
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;

    try {
      const res = await maxFetch(
        url,
        {
          method,
          ...(delivery || subscriptionMutation ? { redirect: 'error' } : {}),
          headers: {
            Authorization: this.token,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body,
          signal,
        },
        proxyUrl,
      );
      gotResponse = true;

      return await readMaxResponse<T>(res, method, path, startedAt, signal, delivery);
    } catch (err) {
      externalSignal?.throwIfAborted();
      const elapsedMs = Date.now() - startedAt;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (timedOutByUs && isAbort) {
        // Our own deadline fired (not the caller's stop signal). Convert the
        // opaque "This operation was aborted" into a typed, loggable timeout
        // that records whether a response had started.
        const phase = gotResponse ? 'reading-body' : 'awaiting-response';
        getMaxLogger().error(
          `[MAX API] ${method} ${path} timed out after ${elapsedMs}ms (phase=${phase})`,
        );
        throw new MaxRequestTimeoutError(method, path, elapsedMs, phase);
      }
      if (!isAbort && !(err instanceof MaxApiError) && !(err instanceof MaxApiResultError)) {
        // Network-level failure (DNS/TCP/TLS/reset): record timing so a connect
        // stall is distinguishable from a response-wait stall in the log.
        getMaxLogger().error(
          `[MAX API] ${method} ${path} failed after ${elapsedMs}ms: ${(err as Error).name}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  async request<T>(
    method: string,
    path: string,
    params?: Record<string, string | number | boolean | undefined | null>,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const dispatchSignal = this.dispatch?.signal;
    const opts = dispatchSignal
      ? {
          ...options,
          signal: options.signal
            ? AbortSignal.any([options.signal, dispatchSignal])
            : dispatchSignal,
        }
      : options;
    const attempt = () => {
      const network = this.network();
      // Appended, not resolved: a base URL may carry a path prefix.
      const url = new URL(`${network.apiBaseUrl}${path}`);
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          if (v != null) url.searchParams.set(k, String(v));
        }
      }

      const payload = body ? JSON.stringify(body) : undefined;
      // Queue each wire attempt, including retries. Local configuration and
      // serialization errors don't spend quota; deadlines start at dispatch.
      return scheduleMaxRequest(
        this.tokenKey,
        () => this.requestOnce<T>(method, path, url.toString(), payload, network.proxyUrl, opts),
        {
          chat: opts.chat,
          sendLimiter: this.sendLimiter,
          answer: opts.answer,
          signal: opts.signal,
        },
      );
    };
    return retryMaxRequest(method, opts.retryAttempts ?? this.retryAttempts, attempt, opts.signal);
  }
}
