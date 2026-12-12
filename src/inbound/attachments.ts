import { echoMaxVoiceTranscript } from '../group-mention.js';
import {
  collectInboundAttachments,
  type MaxInboundAttachments,
  resolveInboundMediaMaxCount,
} from '../inbound-attachments.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import type { AdmittedMaxInbound } from './access.js';
import { formatForwardBlock } from './linked.js';

export interface MaxInboundContent {
  attachmentText: string;
  forwardBlock: string;
  mediaInputs: MaxInboundAttachments['mediaInputs'];
}

/** Collect only after admission. Preflight may already have consumed part of the budget. */
export async function collectMaxInboundContent(
  { event, voiceMention }: AdmittedMaxInbound,
  { account, config, api, log }: MaxMonitorOptions,
): Promise<MaxInboundContent | undefined> {
  const { messageId, chatId, chatIdStr, attachments, forward, rawText } = event;
  const common = { messageId, chatId, api, account, log };
  const own =
    voiceMention?.attachments ??
    (await collectInboundAttachments({
      ...common,
      attachments,
      contactSenderId: event.contactSenderId,
    }));
  if (voiceMention?.transcript) {
    // Core's transcript echo, deferred until the message passed the gate.
    echoMaxVoiceTranscript({
      cfg: config,
      accountId: account.accountId,
      chatId: chatIdStr,
      transcript: voiceMention.transcript,
    }).catch((err: unknown) => {
      log?.debug?.(`[${account.accountId}] Voice transcript echo failed: ${String(err)}`);
    });
  }
  // Forwarded attachments pass the same gates and download limits as the
  // sender's own (one media count budget per message); their descriptions
  // stay inside the forwarded block.
  const forwarded = forward
    ? await collectInboundAttachments({
        ...common,
        attachments: forward.attachments,
        mediaBudget: Math.max(0, resolveInboundMediaMaxCount(account) - own.mediaTaken),
      })
    : undefined;
  const mediaInputs = [...own.mediaInputs, ...(forwarded?.mediaInputs ?? [])];
  const forwardBlock =
    forward && forwarded
      ? formatForwardBlock(forward, forwarded.descriptions, forwarded.mediaInputs.length > 0)
      : '';

  const attachmentText = own.descriptions.join(' ');
  // A failed download (e.g. sticker) can leave no usable content.
  if (!rawText.trim() && !attachmentText && !forwardBlock && !mediaInputs.length) return;
  return { attachmentText, forwardBlock, mediaInputs };
}
