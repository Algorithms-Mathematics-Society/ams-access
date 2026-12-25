import { STORAGE_KEYS } from "../../constants/storage-keys.ts";

type Store = Pick<Storage, "getItem" | "removeItem">;

/** The session this device remembers for the contest, and where it is kept. */
export function rememberedSession(
  store: Store,
  contestId: string
): { id: string; key: string } | null {
  for (const key of [STORAGE_KEYS.LAST_SESSION, STORAGE_KEYS.ACTIVE_SESSION]) {
    try {
      const raw = store.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { id?: string; contest_id?: string };
      if (parsed?.id && parsed.contest_id === contestId) return { id: parsed.id, key };
    } catch {
      /* Try the next entry if local storage is corrupt or unavailable. */
    }
  }
  return null;
}

/**
 * Load something for this participant's session in a contest.
 *
 * The remembered id saves a request, but it is only a hint: on a shared
 * machine it can be the session of whoever sat this contest here before, and
 * the server answers 404 for a session that is not the caller's. That record
 * is dropped and the server is asked which session is theirs. Resolves to
 * `null` when there is no session at all.
 */
export async function loadForSession<T>(deps: {
  store: Store;
  contestId: string;
  lookup: () => Promise<string | null | undefined>;
  load: (sessionId: string) => Promise<T>;
}): Promise<T | null> {
  const remembered = rememberedSession(deps.store, deps.contestId);
  if (remembered) {
    try {
      return await deps.load(remembered.id);
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 404) throw error;
      try {
        deps.store.removeItem(remembered.key);
      } catch {
        /* The server lookup below still decides. */
      }
    }
  }
  const sessionId = await deps.lookup();
  return sessionId ? deps.load(sessionId) : null;
}

/**
 * Only a request that never reached the server is a connection problem.
 * `resultsShown`: an earlier load is still on screen below the message.
 */
export function resultsErrorMessage(error: unknown, resultsShown = false): string {
  const status = (error as { status?: number } | null)?.status;
  return (
    (status
      ? "Could not load your submissions just now. Press Refresh to try again; if this keeps happening, ask an invigilator."
      : "Could not update your submissions. Check your connection and try again.") +
    (resultsShown ? " Any results below are from the last successful update." : "")
  );
}
