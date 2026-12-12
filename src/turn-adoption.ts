/**
 * One hand-off to core for a polled update, a webhook row or a recovered row.
 * Adoption transfers crash recovery to core. Deferral does not: core may still
 * abandon that turn or drop it under the follow-up queue's capacity policy.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { isMaxGatewayDrainingError, waitForMaxDrainRetry } from './gateway-drain.js';
import type { MaxQueueDropReason } from './update-journal.js';

// Structural so the plugin also works with SDKs predating onDropped. Do not
// set admission or ownerKey: that would change core's follow-up grouping.
type MaxTurnLifecycle = {
  onAdopted: () => Promise<void>;
  onDeferred?: () => boolean;
  onAbandoned?: () => void;
  onDropped?: (reason: MaxQueueDropReason | 'queue-cap') => Promise<void>;
  onSettled?: () => void;
  abortSignal?: AbortSignal;
};

type Receipt = (reason?: MaxQueueDropReason) => Promise<void>;
type MaxTurnScope = {
  lifecycle: MaxTurnLifecycle;
  registerAlias?: (remember: Receipt) => void;
};
const adoption = new AsyncLocalStorage<MaxTurnScope>();

/** A message recovered by timestamp also has a real mid. Never consume that
 * second key while the update can still be retried or returned to the queue. */
export function deferMaxRecoveredReceipt(remember: Receipt): boolean {
  const register = adoption.getStore()?.registerAlias;
  if (!register) return false;
  register(remember);
  return true;
}

export function runWithMaxTurnAdoption<T>(
  lifecycle: MaxTurnLifecycle | MaxTurnLifecycle['onAdopted'],
  dispatch: () => Promise<T>,
): Promise<T> {
  return adoption.run(
    { lifecycle: typeof lifecycle === 'function' ? { onAdopted: lifecycle } : lifecycle },
    dispatch,
  );
}

/** Reply options fragment carrying the current update's lifecycle, if any. */
export function maxTurnAdoptionReplyOptions(): { turnAdoptionLifecycle?: MaxTurnLifecycle } {
  const turnAdoptionLifecycle = adoption.getStore()?.lifecycle;
  return turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {};
}

type MaxUpdateDispatch = {
  dispatch: () => Promise<void>;
  /** Absent in memory-only mode, where turn adoption cannot be observed. */
  complete?: (reason?: MaxQueueDropReason) => Promise<void>;
  abortSignal: AbortSignal;
  /** Account, transport and update type only. */
  label: string;
  onError: (err: unknown) => void;
  onWarn?: (message: string) => void;
  onInfo?: (message: string) => void;
};

type RetryReason = 'draining' | 'abandoned' | 'cancelled';

/**
 * The first disposition wins, even if dispatch later throws, or a stale SDK
 * callback runs during the next attempt. An ordinary return without a hand-off
 * still completes the row (commands, registry events, older SDKs).
 */
async function dispatchAttempt(
  opts: MaxUpdateDispatch,
): Promise<RetryReason | 'handled' | 'dropped'> {
  const { complete, abortSignal } = opts;
  let retry: RetryReason | undefined;
  let completion: Promise<void> | undefined;
  let rememberAlias: Receipt | undefined;
  let dropped = false;
  let deferred = false;
  let wake: (() => void) | undefined;

  const relinquish = (reason: RetryReason): void => {
    if (completion || retry) return;
    retry = reason;
    wake?.();
  };
  const finish = (reason?: MaxQueueDropReason): Promise<void> => {
    if (retry) return Promise.resolve();
    if (!completion) {
      completion = rememberAlias
        ? rememberAlias(reason).then(() => complete?.(reason))
        : (complete?.(reason) ?? Promise.resolve());
      if (reason) {
        dropped = true;
        opts.onWarn?.(`${opts.label} dropped by core (${reason}); not replayed`);
      }
      wake?.();
    }
    return completion;
  };
  const cancel = (): void => relinquish('cancelled');
  const lifecycle: MaxTurnLifecycle = {
    abortSignal,
    onAdopted: () => finish(),
    onDeferred: () => {
      if (abortSignal.aborted) cancel();
      if (retry || completion) return false;
      deferred = true;
      return true;
    },
    onAbandoned: () => relinquish('abandoned'),
    onDropped: async (reason) => {
      if (reason === 'queue-cap-old' || reason === 'queue-cap-new') await finish(reason);
      else relinquish('abandoned'); // all queued entries protected
    },
    onSettled: () => {
      // A follow-up consumed without a new agent run has no adoption callback.
      if (deferred && abortSignal.aborted) cancel();
      deferred = false;
      wake?.();
    },
  };

  try {
    if (complete) {
      await adoption.run(
        {
          lifecycle,
          registerAlias: (remember) => {
            rememberAlias = remember;
          },
        },
        opts.dispatch,
      );
    } else await opts.dispatch();
  } catch (err) {
    // Only explicit pre-adoption refusals are safe to replay. A normal return
    // racing a stop can be a completed non-agent command; do not replay it.
    if (complete && !completion) {
      if (isMaxGatewayDrainingError(err)) relinquish('draining');
      else if (
        abortSignal.aborted &&
        (err === abortSignal.reason || (err instanceof Error && err.name === 'AbortError'))
      ) {
        cancel();
      }
    }
    if (!retry) opts.onError(err);
  }

  // A deferred dispatch can return before the queue decides. Hold this lane
  // (or the poll marker), but never hang shutdown on a missing SDK callback.
  if (deferred && !completion && !retry) {
    if (abortSignal.aborted) cancel();
    else {
      await new Promise<void>((resolve) => {
        wake = resolve;
        abortSignal.addEventListener('abort', cancel, { once: true });
      });
      wake = undefined;
      abortSignal.removeEventListener('abort', cancel);
    }
  }
  if (retry) return retry;
  await finish();
  return dropped ? 'dropped' : 'handled';
}

/** Retry in place. False leaves the row or poll marker for the next start. */
export async function dispatchMaxUpdate(opts: MaxUpdateDispatch): Promise<boolean> {
  let refusals = 0;
  while (!opts.abortSignal.aborted) {
    const result = await dispatchAttempt(opts);
    if (result === 'dropped') return true;
    if (result === 'handled') {
      if (refusals > 0) opts.onInfo?.(`${opts.label} accepted after ${refusals} refusal(s)`);
      return true;
    }
    if (++refusals === 1) {
      opts.onWarn?.(`${opts.label} refused (${result}); kept for retry or restart`);
    }
    if (!(await waitForMaxDrainRetry(refusals, opts.abortSignal))) break;
  }
  return false;
}
