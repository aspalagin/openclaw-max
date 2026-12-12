/** Production documentation can change independently of the OpenAPI snapshot. */
import { describe, expect, it, vi } from 'vitest';
import { MaxApi, MaxApiError, type MaxUpdate, type MaxUser } from './api.js';
import { dispatchUpdate } from './dispatch.js';
import {
  MAX_SUBSCRIBED_UPDATE_TYPES,
  MAX_WEBHOOK_UPDATE_TYPES,
  type MaxMonitorOptions,
} from './monitor-types.js';
import { maxUpdateDedupeKey } from './webhook.js';

describe('dev.max.ru documentation deltas from schema 0.0.34', () => {
  const human: MaxUser = { user_id: 14, first_name: 'Guest', is_bot: false };
  for (const [mode, types] of [
    ['polling', MAX_SUBSCRIBED_UPDATE_TYPES],
    ['webhook', MAX_WEBHOOK_UPDATE_TYPES],
  ] as const) {
    it.each([true, false])(
      mode + ' admits bot_added without a user, and the previous shape (is_channel=%s)',
      async (is_channel) => {
        expect(types).toContain('bot_added');
        const update: MaxUpdate = {
          update_type: 'bot_added',
          timestamp: 12000,
          chat_id: -70,
          is_channel,
        };
        const old = { ...update, user: human };
        expect(maxUpdateDedupeKey(update)).toEqual(maxUpdateDedupeKey(old));
        for (const body of [update, old]) {
          const upsertChat = vi.fn();
          await dispatchUpdate(body, {
            account: { accountId: 'default' },
            state: { upsertChat },
          } as unknown as MaxMonitorOptions);
          expect(upsertChat).toHaveBeenCalledExactlyOnceWith(-70, {
            type: is_channel ? 'channel' : 'chat',
            addedAt: expect.any(Number),
          });
        }
      },
    );
  }
  it('does not reissue a POST after a 403, even with retry budget left', async () => {
    const response = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ code: 'chat.denied', message: 'not allowed' }), {
          status: 403,
        }),
      );
    vi.stubGlobal('fetch', response);
    try {
      const api = new MaxApi({ token: 'test-only', retryAttempts: 3 });
      const result = api.sendMessage({ text: 'example' }, { chat_id: -7 });
      await expect(result).rejects.toBeInstanceOf(MaxApiError);
      await expect(result).rejects.toMatchObject({ status: 403, code: 'chat.denied' });
      expect(response).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
