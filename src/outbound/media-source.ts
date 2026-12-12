import {
  buildOutboundMediaLoadOptions,
  type OutboundMediaAccess,
} from 'openclaw/plugin-sdk/media-runtime';
import {
  isBlockedHostnameOrIp,
  resolvePinnedHostnameWithPolicy,
} from 'openclaw/plugin-sdk/ssrf-runtime';
import { loadWebMediaRaw } from 'openclaw/plugin-sdk/web-media';

import type { MaxApi } from '../api.js';
import { downloadMaxRemoteMedia, type MaxLoadedMedia, sanitizeMaxFileName } from '../media-temp.js';
import type { MaxSendOptions } from './body.js';

// Extension → upload type routing. Everything else goes as a generic file.
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'heic', 'tif', 'tiff', 'bmp'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm'];
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus'];

export function detectMaxMediaType(mediaPath: string): 'image' | 'video' | 'audio' | 'file' {
  const ext = mediaPath.split('.').pop()?.toLowerCase() ?? '';
  if (IMAGE_EXTENSIONS.includes(ext)) return 'image';
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video';
  if (AUDIO_EXTENSIONS.includes(ext)) return 'audio';
  return 'file';
}

/** Images and videos per message (docs «Медиафайлы»: up to 12 in total). */
export const MAX_VISUAL_MEDIA_PER_MESSAGE = 12;

export const DEFAULT_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Host media access for local files, as core hands it to message actions and
 * the outbound adapter (ChannelMessageActionContext / ChannelOutboundContext).
 */
export interface MaxLocalMediaAccess {
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
}

export interface MaxMediaSendOptions extends MaxSendOptions {
  /** Only a known active dialog/group, never inferred from a user id. */
  showUploadAction?: boolean;
  /** Size cap for media that has to be uploaded (default 20 MB). */
  mediaMaxBytes?: number;
  /**
   * Allowed roots and host reader for local paths. A local path is read only
   * through core's guarded loader under these roots (realpath containment, so
   * `..` and symlinks cannot escape); without them the gateway's default
   * media roots apply.
   */
  localMedia?: MaxLocalMediaAccess;
  /**
   * Voice delivery (reply `audioAsVoice`, message tool `asVoice`): a single
   * audio source goes as MAX's audio attachment even when only its MIME type
   * says audio. MAX has no separate voice type: its clients show that
   * attachment as a voice message.
   */
  asVoice?: boolean;
}

/**
 * Media handed over as content (message tool `buffer`), not as a path or URL:
 * the name and type come from the call; the bytes never touch the filesystem.
 */
export interface MaxInlineMedia {
  buffer: Buffer;
  /** Sanitized file name (see sanitizeMaxFileName); its extension picks the MAX type. */
  fileName: string;
  contentType?: string;
}

/** A local path (guarded loader), a URL (guarded download) or inline content. */
export type MaxMediaSource = string | MaxInlineMedia;

/** Readable label of a source for errors and logs (never the content). */
export function describeMaxMediaSource(source: MaxMediaSource): string {
  return typeof source === 'string' ? source : `${source.fileName} (inline)`;
}

/** Any case: core's local-file loader would fetch such a URL itself, past the proxy. */
function isRemoteUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

/** https link whose path looks like an image: MAX can fetch it itself (image.payload.url). */
function isImageLink(source: string): boolean {
  if (!source.startsWith('https://')) return false;
  try {
    return detectMaxMediaType(new URL(source).pathname) === 'image';
  } catch {
    return false;
  }
}

/**
 * An image link handed to MAX by URL must point to a public host: not a
 * private, loopback, link-local or metadata address, also after DNS
 * resolution. Anything else is downloaded through the guarded fetcher (which
 * refuses such hosts as well) and uploaded.
 */
export async function isPublicImageLink(source: MaxMediaSource): Promise<boolean> {
  if (typeof source !== 'string' || !isImageLink(source)) return false;
  return isPublicMaxUrl(source);
}

/** Never hand a private URL or embedded credentials to the preview service. */
export async function isPublicMaxUrl(source: string): Promise<boolean> {
  try {
    const { protocol, hostname, username, password } = new URL(source);
    if (
      !['http:', 'https:'].includes(protocol) ||
      username ||
      password ||
      isBlockedHostnameOrIp(hostname)
    )
      return false;
    await resolvePinnedHostnameWithPolicy(hostname);
    return true;
  } catch {
    return false;
  }
}

function mediaKind(source: MaxMediaSource): 'image' | 'video' | 'audio' | 'file' {
  if (typeof source !== 'string') return detectMaxMediaType(source.fileName);
  if (!isRemoteUrl(source)) return detectMaxMediaType(source);
  try {
    return detectMaxMediaType(new URL(source).pathname);
  } catch {
    return 'file';
  }
}

/**
 * A local media file through core's guarded loader (loadWebMediaRaw): only
 * under the allowed roots, through the host reader when core passed one,
 * capped at the media size limit. A path outside the roots fails with
 * LocalMediaAccessError ("Local media path is not under an allowed
 * directory") before any byte is read.
 */
async function loadLocalMaxMedia(
  source: string,
  opts: MaxMediaSendOptions,
): Promise<MaxLoadedMedia> {
  const loaded = await loadWebMediaRaw(
    source,
    buildOutboundMediaLoadOptions({
      maxBytes: opts.mediaMaxBytes ?? DEFAULT_MEDIA_MAX_BYTES,
      mediaAccess: opts.localMedia?.mediaAccess,
      mediaLocalRoots: opts.localMedia?.mediaLocalRoots,
      mediaReadFile: opts.localMedia?.mediaReadFile,
      optimizeImages: false,
    }),
  );
  return {
    buffer: loaded.buffer,
    contentType: loaded.contentType,
    fileName: sanitizeMaxFileName(loaded.fileName, loaded.contentType),
  };
}

/**
 * Inline content within the media size limit, as an upload-ready file. The
 * caller decodes it; the limit is checked again here for every path in.
 */
function loadInlineMaxMedia(source: MaxInlineMedia, opts: MaxMediaSendOptions): MaxLoadedMedia {
  const maxBytes = opts.mediaMaxBytes ?? DEFAULT_MEDIA_MAX_BYTES;
  if (source.buffer.byteLength > maxBytes) {
    throw new Error(
      `Inline media ${source.fileName} is ${source.buffer.byteLength} bytes, over the ${maxBytes}-byte limit (mediaMaxMb)`,
    );
  }
  return {
    buffer: source.buffer,
    contentType: source.contentType,
    fileName: sanitizeMaxFileName(source.fileName, source.contentType),
  };
}

/**
 * Load a local path (guarded loader), a remote URL (SSRF-guarded download)
 * or inline content (size-checked).
 */
export async function loadMaxMediaSource(
  api: MaxApi,
  source: MaxMediaSource,
  opts: MaxMediaSendOptions,
): Promise<MaxLoadedMedia> {
  return typeof source !== 'string'
    ? loadInlineMaxMedia(source, opts)
    : isRemoteUrl(source)
      ? await downloadMaxRemoteMedia(
          source,
          opts.mediaMaxBytes ?? DEFAULT_MEDIA_MAX_BYTES,
          api.mediaProxyUrl(),
        )
      : await loadLocalMaxMedia(source, opts);
}

type MaxUploadType = ReturnType<typeof detectMaxMediaType>;

/**
 * Upload type by file name; a voice send also takes audio known only by its
 * MIME type (.oga, audio/webm) as audio.
 */
export function maxUploadType(media: MaxLoadedMedia, asVoice: boolean): MaxUploadType {
  const type = detectMaxMediaType(media.fileName);
  if (asVoice && media.contentType?.toLowerCase().startsWith('audio/')) return 'audio';
  return type;
}

/**
 * Split media into messages MAX accepts: consecutive images/videos go together
 * (up to 12 per message, an album), audio and files one per message. Order is
 * kept.
 */
export function groupMaxMedia<T extends MaxMediaSource>(sources: T[]): T[][] {
  const groups: T[][] = [];
  let album: T[] = [];
  const flush = () => {
    if (album.length) groups.push(album);
    album = [];
  };
  for (const source of sources) {
    const kind = mediaKind(source);
    if (kind === 'image' || kind === 'video') {
      if (album.length >= MAX_VISUAL_MEDIA_PER_MESSAGE) flush();
      album.push(source);
    } else {
      flush();
      groups.push([source]);
    }
  }
  flush();
  return groups;
}
