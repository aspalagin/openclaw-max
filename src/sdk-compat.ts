/**
 * Async SQLite migration: 2026.9.6 only has sync readers; from January 2027
 * only async readers are promised. Select by capability, never retry a failed
 * read through a different API. No named imports of version-specific exports.
 */
import * as commandSdk from 'openclaw/plugin-sdk/command-auth-native';
import type { SessionEntry } from 'openclaw/plugin-sdk/session-store-runtime';

type SessionTarget = { agentId: string; sessionKey: string };
type SessionReader = {
  getSessionEntryAsync?: (target: SessionTarget) => Promise<SessionEntry | undefined>;
  getSessionEntry?: (target: SessionTarget) => SessionEntry | undefined;
};
type TimestampTarget = { storePath: string; sessionKey: string };
type TimestampReader = {
  readSessionUpdatedAtAsync?: (target: TimestampTarget) => Promise<number | undefined>;
  readSessionUpdatedAt?: (target: TimestampTarget) => number | undefined;
};

export async function readMaxSessionUpdatedAt(session: TimestampReader, target: TimestampTarget) {
  if (session.readSessionUpdatedAtAsync) return session.readSessionUpdatedAtAsync(target);
  if (session.readSessionUpdatedAt) return session.readSessionUpdatedAt(target);
  throw new Error('OpenClaw session timestamp reader unavailable');
}

// Derive command contracts from whichever spelling the installed SDK ships.
type Command<Name extends string> = (typeof commandSdk)[Extract<
  keyof typeof commandSdk,
  Name | `${Name}Async`
>];
type Authorization = Command<'resolveCommandAuthorization'>;
type ArgMenu = Command<'resolveCommandArgMenu'>;
type Override = Command<'resolveStoredModelOverride'>;
type OverrideParams = Omit<Parameters<Override>[0], 'loadSessionEntry'>;
type OverrideResult = Pick<NonNullable<Awaited<ReturnType<Override>>>, 'provider' | 'model'> | null;

type AsyncReader<F extends (...args: never[]) => unknown> = (
  ...args: Parameters<F>
) => Promise<Awaited<ReturnType<F>>>;
type SyncReader<F extends (...args: never[]) => unknown> = (
  ...args: Parameters<F>
) => Awaited<ReturnType<F>>;

type Commands = {
  resolveCommandAuthorizationAsync?: AsyncReader<Authorization>;
  resolveCommandAuthorization?: SyncReader<Authorization>;
  resolveCommandArgMenuAsync?: AsyncReader<ArgMenu>;
  resolveCommandArgMenu?: SyncReader<ArgMenu>;
  resolveStoredModelOverrideAsync?: (
    params: OverrideParams & {
      loadSessionEntry: (key: string) => Promise<SessionEntry | undefined>;
    },
  ) => Promise<OverrideResult>;
  resolveStoredModelOverride?: (
    params: OverrideParams & {
      loadSessionEntry?: (key: string) => SessionEntry | undefined;
    },
  ) => OverrideResult;
};

export function createMaxCommandReaders(commands: Commands) {
  return {
    async authorize(params: Parameters<Authorization>[0]) {
      const authorize =
        commands.resolveCommandAuthorizationAsync ?? commands.resolveCommandAuthorization;
      if (!authorize) throw new Error('OpenClaw command authorization unavailable');
      return authorize(params);
    },
    async menu(params: Parameters<ArgMenu>[0]) {
      const menu = commands.resolveCommandArgMenuAsync ?? commands.resolveCommandArgMenu;
      if (!menu) throw new Error('OpenClaw command menu unavailable');
      return menu(params);
    },
    async session(
      session: SessionReader,
      target: SessionTarget,
      defaultProvider: OverrideParams['defaultProvider'],
    ) {
      const { agentId, sessionKey } = target;
      const load = async (key: string) => {
        const lookup = { agentId, sessionKey: key };
        if (session.getSessionEntryAsync) return session.getSessionEntryAsync(lookup);
        if (session.getSessionEntry) return session.getSessionEntry(lookup);
        throw new Error('OpenClaw session reader unavailable');
      };
      const entry = await load(sessionKey);
      // A temporary automatic fallback must not change the menu's model.
      if (entry?.modelOverrideSource === 'auto') return { entry, override: null };
      const params = { sessionEntry: entry, sessionKey, defaultProvider };
      if (commands.resolveStoredModelOverrideAsync) {
        const override = await commands.resolveStoredModelOverrideAsync({
          ...params,
          loadSessionEntry: load,
        });
        return { entry, override };
      }
      // A sync resolver cannot await parent lookups. Never pass it a Promise.
      const override = commands.resolveStoredModelOverride?.({
        ...params,
        loadSessionEntry: session.getSessionEntry
          ? (key) => session.getSessionEntry?.({ agentId, sessionKey: key })
          : undefined,
      });
      return { entry, override };
    },
  };
}

export const maxCommandReaders = createMaxCommandReaders(commandSdk);

/** Core may register both getters. Always prefer the live async one. */
export function createMaxVerboseVisibility() {
  let asyncGetter: (() => boolean | Promise<boolean>) | undefined;
  let syncGetter: (() => boolean) | undefined;
  return {
    callbacks: {
      onVerboseProgressVisibilityAsync(isActive: () => boolean | Promise<boolean>) {
        asyncGetter = isActive;
      },
      onVerboseProgressVisibility(isActive: () => boolean) {
        syncGetter = isActive;
      },
    },
    isActive: () => (asyncGetter ? asyncGetter() : (syncGetter?.() ?? false)),
  };
}
