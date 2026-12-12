import { resolveMaxCommandMenu } from '../command-menu.js';
import { deliverMaxReply } from '../deliver.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import type { MaxInboundTurn } from './context.js';

/** True when the menu consumed the command. Do not record or start a turn in that case. */
export async function handleMaxInboundMenu(
  { target, ctx, agentId, sessionKey, slashCommand }: MaxInboundTurn,
  opts: MaxMonitorOptions,
): Promise<boolean> {
  if (!slashCommand || target.kind === 'comment') return false;
  const { account, config, log, statusSink } = opts;
  const { chatId, callbackId, replyToId, menuPress } = target;
  const menu = await resolveMaxCommandMenu({
    text: slashCommand,
    press: menuPress,
    ctx,
    cfg: config,
    agentId,
    sessionKey,
    botUsername: opts.botUsername,
  });
  if (menu.kind === 'dispatch') return false;
  if (menu.kind === 'menu') {
    await deliverMaxReply({
      payload: { text: menu.text, channelData: { max: { buttons: menu.buttons } } },
      account,
      chatId,
      replyToId,
      callbackId,
      config,
      log,
      statusSink,
    });
    return true;
  }
  // Refuse stale or unauthorized presses privately, not as messages to the chat.
  if (callbackId) {
    const notification =
      menu.kind === 'denied'
        ? 'You are not allowed to use this command.'
        : 'This menu is out of date. Send the command again.';
    await opts.api.answerCallback(callbackId, { notification }).catch((err: unknown) => {
      log?.debug?.(`[${account.accountId}] MAX callback answer failed: ${String(err)}`);
    });
  }
  log?.debug?.(`[${account.accountId}] Command menu press refused (${menu.kind})`);
  return true;
}
