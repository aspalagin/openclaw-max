import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import { getAgentScopedMediaLocalRoots } from 'openclaw/plugin-sdk/media-local-roots';

import type { ResolvedMaxAccount } from '../accounts.js';
import { DEFAULT_MEDIA_MAX_BYTES, type MaxLocalMediaAccess } from './media-source.js';

/** Never widen host-provided access. Only the tool may know the agent workspace. */
export function resolveMaxLocalMedia(
  cfg: OpenClawConfig,
  ctx: MaxLocalMediaAccess,
  agentId?: string | null,
): MaxLocalMediaAccess {
  if (ctx.mediaAccess || ctx.mediaLocalRoots?.length || ctx.mediaReadFile) {
    return {
      mediaAccess: ctx.mediaAccess,
      mediaLocalRoots: ctx.mediaLocalRoots,
      mediaReadFile: ctx.mediaReadFile,
    };
  }
  return { mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, agentId ?? undefined) };
}

export function maxMediaBytes(account: ResolvedMaxAccount): number {
  const mb = account.config.mediaMaxMb;
  return mb == null ? DEFAULT_MEDIA_MAX_BYTES : mb * 1024 * 1024;
}

/** A media URL selected by core means it is dispatching this item, not the entire album. */
export function maxMediaUrls(
  payload: { mediaUrl?: string; mediaUrls?: string[] },
  selected?: string,
) {
  if (selected) return [selected];
  if (payload.mediaUrls?.length) return payload.mediaUrls;
  return payload.mediaUrl ? [payload.mediaUrl] : [];
}
