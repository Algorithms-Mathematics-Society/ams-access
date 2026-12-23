import { isBufferKey, draftSessionId, PENDING_PREFIX, RECORDS_PREFIX } from "./draft-keys.ts";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Where Submit keeps the request of an attempt until the server has answered
 * for it. On the device's disk; when that is full, in this window's own
 * storage, which outlives a reload, and else in memory. A full device must not
 * stop a submission, and every try of one press still sends the same key.
 */
export type RetryStore = {
  /** Throws, as `localStorage` does, when the device's records cannot be read. */
  getItem(key: string): string | null;
  /** False when the disk took no copy, so that a restarted app will not find it. */
  setItem(key: string, value: string): boolean;
  removeItem(key: string): void;
};

const keyIn = (record: string | null): unknown => {
  try {
    return JSON.parse(record ?? "null")?.idempotencyKey;
  } catch {
    return undefined;
  }
};

export function createRetryStore(
  disk: () => Store = () => localStorage,
  inWindow: () => Store = () => sessionStorage
): RetryStore {
  const memory = new Map<string, string>();
  const readWindow = (key: string) => {
    try {
      return inWindow().getItem(key);
    } catch {
      return null;
    }
  };
  const forget = (key: string) => {
    memory.delete(key);
    try {
      inWindow().removeItem(key);
    } catch {
      // Nothing could be written there either.
    }
  };
  return {
    // A copy off the disk exists only when it is newer than the one on it.
    getItem: (key) => memory.get(key) ?? readWindow(key) ?? disk().getItem(key),
    setItem(key, value) {
      const write = () => {
        disk().setItem(key, value);
        forget(key);
        return true;
      };
      try {
        return write();
      } catch {
        // Below.
      }
      try {
        // An earlier attempt's record is settled once another takes its place.
        if (keyIn(disk().getItem(key)) !== keyIn(value)) disk().removeItem(key);
        makeRoom(disk() as Storage);
        return write();
      } catch {
        // Still no room.
      }
      memory.set(key, value);
      try {
        inWindow().setItem(key, value);
        memory.delete(key);
      } catch {
        // In memory only.
      }
      return false;
    },
    removeItem(key) {
      forget(key);
      disk().removeItem(key);
    },
  };
}

const FINISHED_PREFIX = "ams_finished_contest:";
const NOTE_PREFIXES = ["ams_contest_marks:", "ams_contest_ack:"];

/**
 * Removes small records nobody needs any more: Submits the server has answered,
 * and the question marks, read announcements and backup records of sessions
 * confirmed as finished. Never code, nor the records of code still here.
 */
export function makeRoom(store: Storage): void {
  const keys = Object.keys(store);
  const read = (key: string) => {
    try {
      return JSON.parse(store.getItem(key) ?? "null");
    } catch {
      return null;
    }
  };
  const finished = new Set(
    keys.filter((key) => key.startsWith(FINISHED_PREFIX)).map((key) => read(key)?.id)
  );
  const withCode = new Set(keys.filter(isBufferKey).map(draftSessionId));
  for (const key of keys) {
    const note = NOTE_PREFIXES.find((prefix) => key.startsWith(prefix));
    const session = draftSessionId(key);
    if (
      (key.startsWith(`${PENDING_PREFIX}:`) && read(key)?.acknowledged === true) ||
      (note && finished.has(key.slice(note.length).split(":")[0])) ||
      (key.startsWith(`${RECORDS_PREFIX}:`) && finished.has(session) && !withCode.has(session))
    )
      store.removeItem(key);
  }
}
