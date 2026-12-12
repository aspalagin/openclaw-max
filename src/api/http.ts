/**
 * MAX Bot API client — thin wrapper around platform-api2.max.ru
 *
 * API docs: https://dev.max.ru/docs-api
 * Auth: Authorization header with bot token
 * Rate limit: 30 rps
 *
 * TLS: platform-api2.max.ru serves a certificate issued by the Russian Trusted
 * (Минцифры) CA, which is not in the default Node trust store. Requests go
 * through a dedicated undici dispatcher whose CA set = system roots + Russian
 * Trusted Root/Sub CA. Trust is scoped to this client only, never process-wide.
 * With an account proxy (httpProxy) the same CA set verifies MAX inside the
 * CONNECT tunnel; the base URL and proxy come from network.ts.
 */

import * as tls from 'node:tls';

import { Agent, buildConnector, fetch as undiciFetch, ProxyAgent } from 'undici';

import { bypassesProxy, scrubProxyCredentials } from '../network.js';
import { getMaxLogger } from '../runtime.js';
import { RUSSIAN_TRUSTED_ROOT_CA, RUSSIAN_TRUSTED_SUB_CA } from '../russian-trusted-ca.js';

/** New connections whose DNS+TCP+TLS exceeds this are logged. */
const MAX_SLOW_CONNECT_MS = 2_000;

type FetchLike = (
  url: string,
  init?: Record<string, unknown>,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

let testFetchOverride: FetchLike | undefined;

/**
 * Test seam: route all MAX HTTP through the given fetch (e.g. a vi.fn or a
 * passthrough to a mocked globalThis.fetch). Pass undefined to restore.
 */
export function setMaxFetchForTests(fetchImpl: FetchLike | undefined): void {
  testFetchOverride = fetchImpl;
}

let cachedDispatcher: Agent | undefined;
const proxyDispatchers = new Map<string, ProxyAgent>();

/** CA set for MAX hosts: system roots (with NODE_EXTRA_CA_CERTS) + Russian Trusted CA. */
function maxCaList(): string[] {
  const tlsWithCaList = tls as unknown as {
    getCACertificates?: (type: string) => readonly string[];
  };
  // getCACertificates("default") includes NODE_EXTRA_CA_CERTS additions when available
  const systemCas = tlsWithCaList.getCACertificates?.('default') ?? tls.rootCertificates;
  return [...systemCas, RUSSIAN_TRUSTED_ROOT_CA, RUSSIAN_TRUSTED_SUB_CA];
}

/**
 * Dispatcher for one MAX request: through the account proxy (one ProxyAgent
 * per proxy URL; the MAX CA set goes to requestTls — the TLS session with MAX
 * runs inside the tunnel), or direct. Loopback targets (a local test stand)
 * never use the proxy: over plain http the proxy would see the bot token.
 */
export function getMaxDispatcher(url: string, proxyUrl?: string): Agent | ProxyAgent {
  if (proxyUrl && !bypassesProxy(url)) {
    let proxied = proxyDispatchers.get(proxyUrl);
    if (!proxied) {
      proxied = new ProxyAgent({ uri: proxyUrl, requestTls: { ca: maxCaList() } });
      proxyDispatchers.set(proxyUrl, proxied);
    }
    return proxied;
  }
  return getDirectMaxDispatcher();
}

function getDirectMaxDispatcher(): Agent {
  if (!cachedDispatcher) {
    const ca = maxCaList();
    // Wrap the TLS connector to time the DNS+TCP+TLS phase, scoped to this
    // dispatcher only (never process-wide). Diagnosing the intermittent
    // "This operation was aborted" needs to separate a connect stall from a
    // response-wait stall; a slow or failed connect leaves a fingerprint here.
    const connect = buildConnector({ ca });
    type Connect = typeof connect;
    const timedConnect: Connect = (options, callback) => {
      const startedAt = Date.now();
      connect(options, (...args: Parameters<Parameters<Connect>[1]>) => {
        const err = args[0];
        const elapsedMs = Date.now() - startedAt;
        if (err || elapsedMs > MAX_SLOW_CONNECT_MS) {
          getMaxLogger().error(
            `[MAX API] connect ${options.hostname} ${err ? 'failed' : 'slow'} dns+tcp+tls=${elapsedMs}ms` +
              (err ? ` (${err.name})` : ''),
          );
        }
        callback(...args);
      });
    };
    cachedDispatcher = new Agent({ connect: timedConnect });
  }
  return cachedDispatcher;
}

export async function maxFetch(
  url: string,
  init: Record<string, unknown>,
  proxyUrl?: string,
): ReturnType<FetchLike> {
  try {
    if (testFetchOverride) return await testFetchOverride(url, init);
    return (await undiciFetch(url, {
      ...init,
      dispatcher: getMaxDispatcher(url, proxyUrl),
    } as Parameters<typeof undiciFetch>[1])) as unknown as Awaited<ReturnType<FetchLike>>;
  } catch (err) {
    // Proxy failures may quote the proxy URL; its credentials never leave here.
    throw scrubProxyCredentials(err, proxyUrl);
  }
}

export type MaxResponse = Awaited<ReturnType<FetchLike>>;
