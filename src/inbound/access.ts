/** Only an admitted sender can reach voice preflight or attachment collection. */
import { matchesMentionPatterns } from 'openclaw/plugin-sdk/channel-inbound';
import type { PluginRuntime } from 'openclaw/plugin-sdk/core';

import { admitMaxDmUser, admitMaxGroupChat, admitMaxGroupSender } from '../access-policy.js';
import type { MaxAccountConfig } from '../accounts.js';
import {
  type MaxVoiceMention,
  resolveMaxMentionRegexes,
  resolveMaxVoiceMention,
} from '../group-mention.js';
import type { MaxMonitorOptions } from '../monitor-types.js';
import { sendMaxMessage } from '../send.js';
import type { MaxMarkupElement } from '../types.js';
import type { MaxInboundEvent } from './normalize.js';
import { rememberMaxDialog } from './recovery.js';

export interface AdmittedMaxInbound {
  event: MaxInboundEvent;
  wasMentioned?: boolean;
  voiceMention?: MaxVoiceMention;
  groupEntry?: NonNullable<MaxAccountConfig['groups']>[string];
}

export async function admitMaxInbound(
  event: MaxInboundEvent,
  agentId: string,
  opts: MaxMonitorOptions,
  core: PluginRuntime,
): Promise<AdmittedMaxInbound | undefined> {
  return event.isGroup ? admitGroup(event, agentId, opts) : admitDialog(event, opts, core);
}

async function admitDialog(
  event: MaxInboundEvent,
  opts: MaxMonitorOptions,
  core: PluginRuntime,
): Promise<AdmittedMaxInbound | undefined> {
  const { account, log } = opts;
  const { senderId, chatId } = event;
  const admission = await admitMaxDmUser(account, String(senderId));
  if (!admission.admitted) {
    const dmPolicy = account.config.dmPolicy ?? 'pairing';
    if (dmPolicy === 'disabled') {
      log?.debug?.(`[${account.accountId}] Blocked DM from ${senderId} (dmPolicy=disabled)`);
    } else if (dmPolicy === 'pairing') {
      await requestPairing(event, opts, core);
    }
    return;
  }
  // Only admitted dialogs are eligible for recovery by timestamp.
  if (chatId != null) rememberMaxDialog(opts.state, chatId);
  return { event };
}

async function requestPairing(
  event: MaxInboundEvent,
  { account, log, statusSink }: MaxMonitorOptions,
  core: PluginRuntime,
): Promise<void> {
  const senderStr = String(event.senderId);
  const { code, created } = await core.channel.pairing.upsertPairingRequest({
    channel: 'max',
    id: senderStr,
    accountId: account.accountId,
    meta: { name: event.senderName },
  });
  if (!created) return;
  log?.info(`[${account.accountId}] Pairing request from ${senderStr}`);
  try {
    const pairingReply = core.channel.pairing.buildPairingReply({
      channel: 'max',
      idLine: `Your MAX user id: ${senderStr}`,
      code,
    });
    await sendMaxMessage(event.chatIdStr, pairingReply, {
      token: account.token,
    });
    statusSink?.({ lastOutboundAt: Date.now() });
  } catch (err) {
    log?.error(`[${account.accountId}] Pairing reply failed: ${String(err)}`);
  }
}

async function admitGroup(
  event: MaxInboundEvent,
  agentId: string,
  opts: MaxMonitorOptions,
): Promise<AdmittedMaxInbound | undefined> {
  const { config, account, log } = opts;
  const { chatId, chatIdStr, senderId, attachments, messageId, rawText } = event;
  const admission = admitMaxGroupChat(account, config, chatId);
  if (!admission.admitted) {
    log?.debug?.(
      `[${account.accountId}] Blocked group message (${admission.reason}, chat=${String(chatId)})`,
    );
    return;
  }
  // Sender allowlist (groups.<id>.allowFrom / groupAllowFrom): messages,
  // button presses and commands alike; attachments are not downloaded.
  const senderAdmission = admitMaxGroupSender(account, chatId, senderId);
  if (!senderAdmission.admitted) {
    log?.debug?.(
      `[${account.accountId}] Blocked group message (${senderAdmission.reason}, chat=${String(chatId)}, sender=${String(senderId)})`,
    );
    return;
  }

  const mentionRegexes = resolveMaxMentionRegexes({
    cfg: config,
    agentId,
    account,
    chatId: chatIdStr,
  });
  const wasMentioned = checkGroupMention(event, opts, mentionRegexes);
  const groups = account.config.groups;
  // Access uses the actual chat_id, not a fallback user address. Prompt and
  // skill overrides follow the conversation address used by the SDK.
  const groupEntry = groups?.[chatIdStr] ?? groups?.['*'];
  const groupCfg = groups?.[String(chatId)] ?? groups?.['*'];
  if (wasMentioned || !(groupCfg?.requireMention ?? true)) {
    return { event, wasMentioned, groupEntry };
  }
  // Only the sender's own captionless audio can supply a missing mention.
  const voiceMention =
    mentionRegexes.length > 0 && !rawText.trim() && groupCfg?.disableAudioPreflight !== true
      ? await resolveMaxVoiceMention({
          attachments,
          messageId,
          chatId,
          chatIdStr,
          senderId: String(senderId),
          mentionRegexes,
          cfg: config,
          api: opts.api,
          account,
          log,
        })
      : undefined;
  if (!voiceMention) {
    log?.debug?.(`[${account.accountId}] Skipping group message (not mentioned)`);
    return;
  }
  return { event, wasMentioned: true, voiceMention, groupEntry };
}

function checkGroupMention(
  event: MaxInboundEvent,
  opts: MaxMonitorOptions,
  mentionRegexes: RegExp[],
): boolean | undefined {
  const { account, log } = opts;
  const { rawText, reply } = event;
  // The press on the bot's own keyboard is already addressed to the bot.
  if (event.isCallbackCommand) return true;
  if (!opts.botUsername && !opts.botUserId && !mentionRegexes.length) return undefined;
  if (isBotMentionedInMarkup(event.markup, opts.botUserId, opts.botUsername)) return true;
  if (opts.botUsername) {
    const mentionPattern = new RegExp(`@${escapeRegExp(opts.botUsername)}\\b`, 'i');
    if (mentionPattern.test(rawText)) return true;
  }
  if (mentionRegexes.length && matchesMentionPatterns(rawText, mentionRegexes)) return true;
  if (reply?.sender?.is_bot && reply.sender.user_id === opts.botUserId) {
    log?.debug?.(`[${account.accountId}] Reply to bot message treated as mention`);
    return true;
  }
  return false;
}

/**
 * Whether body.markup has a user_mention of this bot: by user_id (users
 * without a username) or by user_link `@username` (case-insensitive).
 * @internal exported for testing.
 */
export function isBotMentionedInMarkup(
  markup: MaxMarkupElement[] | null | undefined,
  botUserId?: number,
  botUsername?: string,
): boolean {
  if (!Array.isArray(markup)) return false;
  const username = botUsername?.replace(/^@/, '').toLowerCase();
  return markup.some((element) => {
    if (element?.type !== 'user_mention') return false;
    if (botUserId != null && element.user_id === botUserId) return true;
    const link =
      typeof element.user_link === 'string'
        ? element.user_link.replace(/^@/, '').toLowerCase()
        : '';
    return Boolean(username && link === username);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
