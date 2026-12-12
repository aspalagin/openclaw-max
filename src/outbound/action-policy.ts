import { createActionGate } from 'openclaw/plugin-sdk/channel-actions';

import type { ResolvedMaxAccount } from '../accounts.js';
import { isMaxPinEnabled, MAX_PIN_DISABLED, readMaxDeliveryPin } from '../presentation.js';

export function assertMaxActionEnabled(account: ResolvedMaxAccount, action: string) {
  if (!createActionGate(account.config.actions)(action)) {
    throw new Error(`MAX action "${action}" is disabled by channels.max.actions`);
  }
}

/** A tool must not send anything if the pin it requests is disabled. */
export function checkedDeliveryPin(
  account: ResolvedMaxAccount,
  delivery: unknown,
  pinFlag?: unknown,
) {
  const pin = readMaxDeliveryPin(delivery, pinFlag);
  if (pin && !isMaxPinEnabled(account.config.actions)) {
    throw new Error(`${MAX_PIN_DISABLED}: send without pin=true / delivery.pin`);
  }
  return pin;
}
