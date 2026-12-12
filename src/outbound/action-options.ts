import type { ChannelMessageToolSchemaContribution } from 'openclaw/plugin-sdk/channel-contract';

import type { MaxAttachment } from '../api.js';
import { mediaSourceParams } from './action-params.js';
import { MAX_SEND_BUTTON_TYPES, readMaxSendButtons } from './buttons.js';
import { isPublicMaxUrl } from './media-source.js';

// Core's attachments[].type only accepts media, and another channel may own
// `buttons`. Use distinct optional fields, including in cross-channel tools.
export const MAX_MEDIA_TOOL_SCHEMA = {
  visibility: 'all-configured',
  actions: ['send', 'sendAttachment', 'edit'],
  properties: {
    maxFormat: {
      type: 'string',
      enum: ['markdown', 'html'],
      description: 'MAX text or caption format. HTML is literal markup, one message only.',
    },
    maxShareUrl: {
      type: 'string',
      description:
        'MAX: native link preview for a public HTTP(S) URL, not a file. Use sendAttachment for a card without text.',
    },
    maxButtons: {
      type: 'array',
      description:
        'MAX inline keyboard rows. On edit: [] removes the keyboard; attachments:[] removes all attachments. Explicit media replaces the entire set.',
      items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string', minLength: 1 },
            type: { type: 'string', enum: [...MAX_SEND_BUTTON_TYPES] },
            payload: { type: 'string' },
            url: { type: 'string' },
            webApp: { type: 'string' },
            quick: {
              type: 'boolean',
              description:
                'request_geo_location only: true skips location confirmation. Default false.',
            },
          },
        },
      },
    },
  },
} satisfies ChannelMessageToolSchemaContribution;

export function readMaxFormat(params: Record<string, unknown>): 'markdown' | 'html' | undefined {
  const format = params.maxFormat ?? params.format;
  if (format == null) return undefined;
  if (
    (format !== 'markdown' && format !== 'html') ||
    (params.format != null && params.format !== format)
  ) {
    throw new Error('MAX maxFormat must be markdown or html');
  }
  return format;
}

const BUTTON_FIELDS = new Set([
  ...Object.keys(MAX_MEDIA_TOOL_SCHEMA.properties.maxButtons.items.items.properties),
  'label',
  'callback_data',
  'web_app',
]);

/** A malformed replacement must never become an empty keyboard or a callback. */
export function readMaxToolButtons(params: Record<string, unknown>, mode: 'send' | 'edit') {
  if (params.quick != null) throw new Error('MAX quick belongs on a request_geo_location button');
  // Legacy send rows tolerate missing items. Never drop one in an edit.
  if (mode === 'send' && params.maxButtons == null) return readMaxSendButtons(params.buttons);
  if (params.maxButtons != null && params.buttons != null)
    throw new Error('Specify only maxButtons or buttons');
  const rows = params.maxButtons ?? params.buttons;
  if (rows == null) return undefined;
  if (!Array.isArray(rows)) throw new Error('Invalid MAX button rows');
  for (const row of rows) {
    const items = Array.isArray(row) ? row : [row];
    if (!items.length) throw new Error('Empty MAX button row');
    for (const button of items) {
      const text = button?.text ?? button?.label;
      if (
        typeof text !== 'string' ||
        !text.trim() ||
        Object.keys(button).some((key) => !BUTTON_FIELDS.has(key)) ||
        (button.type != null && !MAX_SEND_BUTTON_TYPES.has(button.type)) ||
        (button.type === 'link' && !button.url) ||
        (button.type === 'open_app' && !(button.webApp || button.web_app || button.url))
      ) {
        throw new Error('Invalid MAX button');
      }
    }
  }
  return readMaxSendButtons(rows) ?? [];
}

/** Called also by prepareSendPayload, before core can take over delivery. */
export function assertMaxPresentationOptions(params: Record<string, unknown>) {
  if (
    params.maxButtons != null ||
    params.buttons != null ||
    params.maxShareUrl != null ||
    params.type === 'share' ||
    readMaxFormat(params) === 'html'
  ) {
    throw new Error('MAX presentation cannot be combined with native buttons, share or HTML');
  }
}

export async function maxShareAttachment(
  params: Record<string, unknown>,
): Promise<MaxAttachment | undefined> {
  if (
    Array.isArray(params.attachments) &&
    params.attachments.some((item) => item?.type === 'share')
  ) {
    throw new Error('Use maxShareUrl, not attachments[], for a MAX share');
  }
  const type = params.type ?? params.attachmentType;
  if (params.maxShareUrl == null && type !== 'share') return undefined;
  const url = params.maxShareUrl ?? params.url;
  if (
    (type != null && type !== 'share') ||
    (params.maxShareUrl != null && params.url != null) ||
    ['forceDocument', 'asDocument', 'gifPlayback', 'videoAsNote', 'asVideoNote'].some(
      (key) => params[key] === true,
    ) ||
    (Array.isArray(params.mediaUrls) && params.mediaUrls.length > 0) ||
    [
      ...mediaSourceParams.filter((key) => key !== 'url'),
      'buffer',
      'mediaUrl',
      'stickerId',
      'fileId',
      'location',
      'latitude',
      'longitude',
      'contactName',
      'contactId',
      'presentation',
    ].some((key) => params[key] != null) ||
    (params.attachments != null &&
      (!Array.isArray(params.attachments) || params.attachments.length))
  ) {
    throw new Error('MAX share cannot be combined with other media or cards');
  }
  if (
    typeof url !== 'string' ||
    !/^https?:\/\/[^\s\\]+$/i.test(url) ||
    !(await isPublicMaxUrl(url))
  ) {
    throw new Error('MAX share requires a public HTTP(S) URL without credentials');
  }
  return { type: 'share', payload: { url } };
}
