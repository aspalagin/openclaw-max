import { randomBytes } from 'node:crypto';

import type { MaxUploadUrlResponse } from '../types.js';
import { describeMaxErrorBody, MaxApiError } from './errors.js';
import type { MaxTransport } from './transport.js';

function escapeMultipartHeaderValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]/g, '_');
}

function buildMultipartFileBody(
  fieldName: string,
  fileName: string,
  mimeType: string,
  fileBuffer: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----openclaw-max-${randomBytes(12).toString('hex')}`;
  const escapedField = escapeMultipartHeaderValue(fieldName);
  const escapedFile = escapeMultipartHeaderValue(fileName);
  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${escapedField}"; filename="${escapedFile}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
  );
  const closing = Buffer.from(`\r\n--${boundary}--\r\n`);

  return {
    body: Buffer.concat([preamble, fileBuffer, closing]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export async function uploadToMax(
  uploadInfo: MaxUploadUrlResponse,
  transport: MaxTransport,
  data: Buffer | Uint8Array,
  contentType: string | undefined,
  fileName: string,
): Promise<{ token: string; url?: string }> {
  const uploadUrl = uploadInfo.url;

  const fileBuffer = Buffer.from(data);
  const mimeType = contentType ?? 'application/octet-stream';

  // Step 2: POST file as multipart/form-data to upload URL. MAX upload hosts
  // reject Node's native FormData in some cases with 412, while curl-style
  // multipart with a known Content-Length is accepted.
  const multipart = buildMultipartFileBody('data', fileName, mimeType, fileBuffer);

  const uploadRes = await transport.upload(uploadUrl, multipart);

  if (!uploadRes.ok) {
    const text = await uploadRes.text().catch(() => null);
    const detail = describeMaxErrorBody(text);
    throw new MaxApiError(
      `MAX media upload failed: ${uploadRes.status}${detail ? ` (${detail})` : ''}`,
      uploadRes.status,
      text,
    );
  }

  // Step 3: Parse response to extract token
  // Image response: { photos: { "<id>": { token: "...", url: "..." } } }
  // Video/audio/file may respond with a top-level token or a similar nested map
  const result = (await uploadRes.json().catch(() => ({}))) as Record<string, unknown>;

  // Try to find token from nested response structure
  let token = typeof uploadInfo.token === 'string' ? uploadInfo.token : '';
  let url: string | undefined;

  let foundNested = false;
  const nestedContainers = ['photos', 'videos', 'audios', 'files'] as const;
  for (const key of nestedContainers) {
    const container = result[key];
    if (container && typeof container === 'object' && !Array.isArray(container)) {
      const first = Object.values(container as Record<string, { token?: string; url?: string }>)[0];
      if (first?.token) {
        token = first.token;
        url = first.url;
        foundNested = true;
        break;
      }
    }
  }
  if (!foundNested && result.token && typeof result.token === 'string') {
    token = result.token;
    url = (result.url as string) ?? undefined;
  }

  if (!token) {
    throw new MaxApiError('MAX media upload: no token in response', 200, result);
  }

  return { token, url };
}
