/** MAX inbound pipeline shared by polling, webhooks, /start and button presses. */
import type { MaxMessage } from './api.js';
import { admitMaxInbound } from './inbound/access.js';
import { collectMaxInboundContent } from './inbound/attachments.js';
import { buildMaxInboundTurn } from './inbound/context.js';
import { handleMaxInboundMenu } from './inbound/menu.js';
import { normalizeMaxInbound } from './inbound/normalize.js';
import { resolveMaxInboundRoute } from './inbound/routing.js';
import { dispatchMaxInboundTurn } from './inbound/turn.js';
import type { MaxMonitorOptions } from './monitor-types.js';
import { getMaxRuntime } from './runtime.js';

export { isBotMentionedInMarkup } from './inbound/access.js';
export { buildSupplementalContext } from './inbound/linked.js';
export { describeMaxLogText } from './inbound/normalize.js';
export { completeMaxMessage, recoverMaxMessageByTimestamp } from './inbound/recovery.js';

export async function processIncomingMessage(
  message: MaxMessage,
  userLocale: string | null | undefined,
  opts: MaxMonitorOptions,
  commentPostId?: string,
): Promise<void> {
  const core = getMaxRuntime();
  const event = normalizeMaxInbound(message, opts, commentPostId);
  if (!event) return;

  // Resolve first for agent-specific mention patterns. Media needs an admitted sender.
  const route = resolveMaxInboundRoute(event, opts, core);
  const admitted = await admitMaxInbound(event, route.agentId, opts, core);
  if (!admitted) return;
  const content = await collectMaxInboundContent(admitted, opts);
  if (!content) return;

  const turn = await buildMaxInboundTurn(admitted, content, route, opts, core);
  if (await handleMaxInboundMenu(turn, opts)) return;
  await dispatchMaxInboundTurn(turn, opts, core);
}
