import type { MaxSendResult, MaxSimpleResult } from './types.js';

/** An HTTP success is not a receipt. A caller must reconcile, not resend. */
export class MaxUnconfirmedDeliveryError extends Error {
  readonly outcome = 'unknown';

  constructor(reason: string) {
    super(`MAX delivery unknown: ${reason}; verify before resending`);
    this.name = 'MaxUnconfirmedDeliveryError';
  }
}

export function confirmedMaxMessageId(result: MaxSendResult): string {
  const mid = result?.message?.body?.mid;
  if (typeof mid !== 'string' || !mid.trim()) {
    throw new MaxUnconfirmedDeliveryError('missing message id (mid) or invalid JSON');
  }
  return mid.trim();
}

/** Unlike messages and comments, POST /answers has no message id. */
export function assertMaxCallbackConfirmed(result: MaxSimpleResult): void {
  if (result?.success !== true) {
    throw new MaxUnconfirmedDeliveryError('callback missing success=true or invalid JSON');
  }
}
