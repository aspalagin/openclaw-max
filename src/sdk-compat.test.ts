import { describe, expect, it, vi } from 'vitest';

import { createMaxCommandReaders, readMaxSessionUpdatedAt } from './sdk-compat.js';

const session = { agentId: 'main', sessionKey: 'child' };
const timestamp = { storePath: '/store', sessionKey: session.sessionKey };
const entry = { sessionId: 'example', updatedAt: 123 };
const authParams = { ctx: { Body: '/think' }, cfg: {}, commandAuthorized: false };
const auth = { ownerList: [], senderIsOwner: false, isAuthorizedSender: false };
const menuParams = {
  command: { key: 'think', description: 'Level', textAliases: ['/think'], scope: 'text' as const },
  session,
};

describe('OpenClaw session and command readers', () => {
  it('uses async-only APIs, including the parent lookup for a model override', async () => {
    const getSessionEntryAsync = vi.fn(async () => entry);
    const readSessionUpdatedAtAsync = vi.fn(async () => entry.updatedAt);
    const readers = createMaxCommandReaders({
      resolveCommandAuthorizationAsync: async () => auth,
      resolveCommandArgMenuAsync: async () => null,
      resolveStoredModelOverrideAsync: async ({ loadSessionEntry }) => {
        expect(await loadSessionEntry('parent')).toEqual(entry);
        return { provider: 'example', model: 'parent-model' };
      },
    });
    await expect(readMaxSessionUpdatedAt({ readSessionUpdatedAtAsync }, timestamp)).resolves.toBe(
      123,
    );
    expect(readSessionUpdatedAtAsync).toHaveBeenCalledWith(timestamp);
    await expect(readers.authorize(authParams)).resolves.toEqual(auth);
    await expect(readers.menu(menuParams)).resolves.toBeNull();
    const context = await readers.session({ getSessionEntryAsync }, session, 'example');
    expect(context).toEqual({ entry, override: { provider: 'example', model: 'parent-model' } });
    expect(getSessionEntryAsync).toHaveBeenNthCalledWith(1, session);
    expect(getSessionEntryAsync).toHaveBeenNthCalledWith(2, { ...session, sessionKey: 'parent' });
  });

  it('supports sync-only hosts and never hands a Promise to the old model resolver', async () => {
    const getSessionEntry = vi.fn(() => entry);
    const readers = createMaxCommandReaders({
      resolveCommandAuthorization: () => auth,
      resolveCommandArgMenu: () => null,
      resolveStoredModelOverride: ({ loadSessionEntry }) => {
        expect(loadSessionEntry?.('parent')).toEqual(entry);
        return { provider: 'example', model: 'legacy' };
      },
    });
    await expect(
      readMaxSessionUpdatedAt({ readSessionUpdatedAt: () => 123 }, timestamp),
    ).resolves.toBe(123);
    await expect(readers.authorize(authParams)).resolves.toEqual(auth);
    await expect(readers.menu(menuParams)).resolves.toBeNull();
    const context = await readers.session({ getSessionEntry }, session, 'example');
    expect(context.override?.model).toBe('legacy');
    expect(getSessionEntry).toHaveBeenLastCalledWith({ ...session, sessionKey: 'parent' });
  });

  it('does not retry async failures or empty results through legacy readers', async () => {
    const unavailable = new Error('SDK unavailable');
    const fail = async (): Promise<never> => {
      throw unavailable;
    };
    const legacy = vi.fn((): never => {
      throw new Error('unexpected fallback');
    });
    const readers = createMaxCommandReaders({
      resolveCommandAuthorizationAsync: fail,
      resolveCommandAuthorization: legacy,
      resolveCommandArgMenuAsync: async () => null,
      resolveCommandArgMenu: legacy,
      resolveStoredModelOverrideAsync: fail,
      resolveStoredModelOverride: legacy,
    });
    await expect(readers.authorize(authParams)).rejects.toBe(unavailable);
    await expect(readers.menu(menuParams)).resolves.toBeNull();
    await expect(
      readers.session({ getSessionEntryAsync: async () => entry }, session, 'example'),
    ).rejects.toBe(unavailable);
    await expect(
      readMaxSessionUpdatedAt(
        { readSessionUpdatedAtAsync: fail, readSessionUpdatedAt: legacy },
        timestamp,
      ),
    ).rejects.toBe(unavailable);
    expect(legacy).not.toHaveBeenCalled();
  });
});
