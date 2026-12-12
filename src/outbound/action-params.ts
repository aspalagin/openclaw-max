import { readStringParam } from 'openclaw/plugin-sdk/param-readers';

import { sanitizeMaxFileName } from '../media-temp.js';
import type { MaxMediaSource } from '../send.js';

const mediaSourceKeys = ['media', 'filePath', 'path', 'fileUrl', 'url', 'buffer', 'image'] as const;
/**
 * Params that carry a media path or URL, per action: core normalizes them for
 * the sandbox and scopes outbound media access to them. `buffer` is base64
 * content for core, not a path, so it is not declared.
 */
export const mediaSourceParams = mediaSourceKeys.filter((key) => key !== 'buffer');

/** `data:<type>;base64,<data>` — a data URL in `buffer`. */
const DATA_URL_RE = /^data:([^;,]*)(?:;[^,]*)?;base64,/i;

/**
 * Inline content from `buffer` (base64 or a base64 data URL) with `filename`
 * and `contentType` (aliases fileName, mimeType) of the same object. The size
 * limit is checked before decoding, so an oversized payload is refused
 * without allocating it.
 */
function readInlineMedia(
  source: Record<string, unknown>,
  maxBytes: number,
): MaxMediaSource | undefined {
  const raw = typeof source.buffer === 'string' ? source.buffer : undefined;
  if (!raw?.trim()) return undefined;
  const dataUrl = DATA_URL_RE.exec(raw);
  const base64 = (dataUrl ? raw.slice(dataUrl[0].length) : raw).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(base64)) {
    throw new Error('buffer is not valid base64 content');
  }
  const decodedBytes = Math.floor((base64.replace(/=+$/, '').length * 3) / 4);
  if (decodedBytes > maxBytes) {
    throw new Error(
      `buffer is ${decodedBytes} bytes, over the ${maxBytes}-byte media limit (mediaMaxMb)`,
    );
  }
  const buffer = Buffer.from(
    base64,
    base64.includes('-') || base64.includes('_') ? 'base64url' : 'base64',
  );
  if (buffer.byteLength === 0) throw new Error('buffer is empty');
  const pick = (...keys: string[]) =>
    keys
      .map((key) => source[key])
      .find((value): value is string => typeof value === 'string' && value.trim() !== '')
      ?.trim();
  const contentType = pick('contentType', 'mimeType') ?? (dataUrl?.[1] || undefined);
  return {
    buffer,
    fileName: sanitizeMaxFileName(pick('filename', 'fileName'), contentType),
    contentType,
  };
}

export function readTargetParam(
  params: Record<string, unknown>,
  required = true,
): string | undefined {
  return (
    readStringParam(params, 'to') ??
    readStringParam(params, 'target') ??
    readStringParam(params, 'chatId') ??
    readStringParam(params, 'channelId', { required })
  );
}

/**
 * Media sources in order: the direct media field first, then every
 * structured `attachments[]` item (one source per item). Duplicates dropped.
 * A path or URL wins over `buffer` (core may fill both; the path goes through
 * the guarded loader); `buffer` alone is sent as inline content.
 */
export function readMediaSources(
  params: Record<string, unknown>,
  maxBytes: number,
): MaxMediaSource[] {
  const sources: MaxMediaSource[] = [];
  const add = (value: MaxMediaSource | undefined) => {
    if (value && !sources.includes(value)) sources.push(value);
  };
  const readPath = (source: Record<string, unknown>): string | undefined => {
    for (const key of mediaSourceParams) {
      const value = readStringParam(source, key, { trim: false });
      if (value) return value;
    }
    return undefined;
  };

  add(readPath(params) ?? readInlineMedia(params, maxBytes));

  if (Array.isArray(params.attachments)) {
    for (const item of params.attachments) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const attachment = item as Record<string, unknown>;
      add(readPath(attachment) ?? readInlineMedia(attachment, maxBytes));
    }
  }

  return sources;
}

/**
 * Coordinates from `latitude`+`longitude` (both required) or a
 * `location: "LAT,LNG"` / "LAT LNG" string; undefined when absent or not
 * numeric.
 */
export function readLocationParams(
  params: Record<string, unknown>,
): { latitude: number; longitude: number } | undefined {
  let lat: number | undefined;
  let lng: number | undefined;
  if (params.latitude != null && params.longitude != null) {
    lat = parseFloat(String(params.latitude));
    lng = parseFloat(String(params.longitude));
  } else {
    const locationStr = readStringParam(params, 'location');
    const m = locationStr?.match(/(-?\d+\.?\d*)[,\s]+(-?\d+\.?\d*)/);
    if (m) {
      lat = parseFloat(m[1]);
      lng = parseFloat(m[2]);
    }
  }
  if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) return undefined;
  return { latitude: lat, longitude: lng };
}

/** Voice delivery of audio: core's `asVoice` (or its `audioAsVoice` alias), boolean or "true". */
export function readAsVoiceParam(params: Record<string, unknown>): boolean {
  return [params.asVoice, params.audioAsVoice].some(
    (value) => value === true || (typeof value === 'string' && value.trim() === 'true'),
  );
}

/** Contact card fields: contactId (MAX user id) and vcfPhone/phone next to the given name. */
export function readContactParams(
  params: Record<string, unknown>,
  name: string,
): { name: string; contactId?: number; vcfPhone?: string } {
  const contactId = params.contactId != null ? Number(params.contactId) : undefined;
  const vcfPhone = readStringParam(params, 'vcfPhone') ?? readStringParam(params, 'phone');
  return {
    name,
    contactId: contactId && !isNaN(contactId) ? contactId : undefined,
    vcfPhone: vcfPhone ?? undefined,
  };
}
