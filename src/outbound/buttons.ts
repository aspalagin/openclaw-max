import type { MaxInlineKeyboardAttachment, MaxInlineKeyboardButton } from '../api.js';

export type MaxSendButton = {
  text: string;
  /** Button type; default: "link" when url is set, otherwise "callback" */
  type?:
    | 'callback'
    | 'link'
    | 'message'
    | 'clipboard'
    | 'open_app'
    | 'request_contact'
    | 'request_geo_location';
  payload?: string;
  callback_data?: string;
  /** Only request_geo_location; never inferred from a truthy value. */
  quick?: boolean;
  url?: string;
  /** open_app: public name of the bot wired to the mini app (falls back to `url`) */
  webApp?: string;
};

/** Button types the plugin builds (schema.yaml Button.discriminator). */
export const MAX_SEND_BUTTON_TYPES: ReadonlySet<string> = new Set([
  'callback',
  'link',
  'message',
  'clipboard',
  'open_app',
  'request_contact',
  'request_geo_location',
]);

/**
 * Parse loosely typed button rows (`channelData.max.buttons`, the message
 * tool's `buttons` param): [[{text|label, type?, payload?, callback_data?,
 * url?, webApp|web_app?}]]. A bare button in place of a row is one row;
 * non-object items and buttons without text are dropped.
 */
export function readMaxSendButtons(rawButtons: unknown): MaxSendButton[][] | undefined {
  if (!Array.isArray(rawButtons)) return undefined;

  const rows = rawButtons
    .map((row) => {
      const items = Array.isArray(row) ? row : [row];
      return items
        .filter(
          (button): button is Record<string, unknown> =>
            Boolean(button) && typeof button === 'object' && !Array.isArray(button),
        )
        .map((button) => {
          if (
            button.quick != null &&
            (button.type !== 'request_geo_location' || typeof button.quick !== 'boolean')
          ) {
            throw new Error('MAX quick must be a boolean on request_geo_location only');
          }
          return {
            ...(typeof button.quick === 'boolean' ? { quick: button.quick } : {}),
            text: String(button.text ?? button.label ?? ''),
            type: MAX_SEND_BUTTON_TYPES.has(String(button.type))
              ? (String(button.type) as MaxSendButton['type'])
              : undefined,
            payload: button.payload != null ? String(button.payload) : undefined,
            callback_data: button.callback_data != null ? String(button.callback_data) : undefined,
            url: button.url != null ? String(button.url) : undefined,
            webApp:
              button.webApp != null
                ? String(button.webApp)
                : button.web_app != null
                  ? String(button.web_app)
                  : undefined,
          };
        })
        .filter((button) => button.text.trim().length > 0);
    })
    .filter((row) => row.length > 0);

  return rows.length > 0 ? rows : undefined;
}

export function readMaxChannelButtons(channelData: unknown): MaxSendButton[][] | undefined {
  if (!channelData || typeof channelData !== 'object' || Array.isArray(channelData))
    return undefined;
  const maxData = (channelData as Record<string, unknown>).max;
  if (!maxData || typeof maxData !== 'object' || Array.isArray(maxData)) return undefined;
  return readMaxSendButtons((maxData as Record<string, unknown>).buttons);
}

function buildMaxButton(btn: MaxSendButton): MaxInlineKeyboardButton {
  const type = btn.type ?? (btn.url ? 'link' : 'callback');
  const payload = btn.payload ?? btn.callback_data;
  switch (type) {
    case 'link':
      return { type: 'link', text: btn.text, url: btn.url ?? '' };
    case 'message':
      return { type: 'message', text: btn.text, ...(payload ? { payload } : {}) };
    case 'clipboard':
      return { type: 'clipboard', text: btn.text, payload: payload ?? btn.text };
    case 'open_app': {
      // OpenAppButton has no `url`: the mini app is addressed by `web_app`
      // (the wired bot's public name). A legacy `url` is carried over there.
      const webApp = btn.webApp ?? btn.url;
      return {
        type: 'open_app',
        text: btn.text,
        ...(webApp ? { web_app: webApp } : {}),
        ...(payload ? { payload } : {}),
      };
    }
    case 'request_contact':
      return { type: 'request_contact', text: btn.text };
    case 'request_geo_location':
      return {
        type: 'request_geo_location',
        text: btn.text,
        ...(typeof btn.quick === 'boolean' ? { quick: btn.quick } : {}),
      };
    case 'callback':
    default:
      return {
        type: 'callback',
        text: btn.text,
        payload: payload ?? btn.text,
      };
  }
}

export function buildInlineKeyboard(buttons: MaxSendButton[][]): MaxInlineKeyboardAttachment {
  return {
    type: 'inline_keyboard',
    payload: {
      buttons: buttons.map((row) => row.map((btn) => buildMaxButton(btn))),
    },
  };
}
