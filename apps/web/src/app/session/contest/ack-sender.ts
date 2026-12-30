/** What became of one report that an announcement was read. */
export type AckAnswer = "stored" | "refused" | "later";

/** The shortest wait before a report is sent again, and the longest time it doubles to. */
export const ACK_WAIT_MS = 60_000;
export const ACK_LONGEST_WAIT_MS = 8 * ACK_WAIT_MS;

/**
 * Tells the server which announcements were read: one at a time, and what did not arrive
 * again later.
 *
 * Nothing is sent again before the server has answered something else, and then not at
 * once: after an outage a whole hall comes back in the same seconds. The time is random
 * between one and two waits, and the wait doubles with each failure. A clear no is final.
 */
export function createAckSender({
  send,
  unsent,
  onStored,
  now = () => performance.now(),
  random = Math.random,
}: {
  send: (uid: string) => Promise<AckAnswer>;
  /** What was read here and is not known there, as far as the page knows. */
  unsent: () => string[];
  onStored: (uid: string) => void;
  now?: () => number;
  random?: () => number;
}) {
  const settled = new Set<string>();
  let failures = 0;
  let notBefore = 0;
  let sending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const next = () => unsent().find((uid) => !settled.has(uid));
  const wait = () => Math.min(ACK_WAIT_MS * 2 ** Math.max(0, failures - 1), ACK_LONGEST_WAIT_MS);
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  /** `uid`: just read, so it goes now. The others follow it. */
  async function sendAll(uid?: string) {
    if (sending) return;
    stop();
    sending = true;
    try {
      for (let one = uid ?? next(); one !== undefined; one = next()) {
        const answer = await send(one);
        if (answer === "later") {
          failures += 1;
          notBefore = now() + wait();
          return;
        }
        failures = 0;
        settled.add(one);
        if (answer === "stored") onStored(one);
      }
    } finally {
      sending = false;
    }
  }

  return {
    read: (uid: string) => void sendAll(uid),
    /** The server has answered, so it can be told what it has missed. */
    serverReached() {
      if (sending || timer !== null || next() === undefined) return;
      timer = setTimeout(() => void sendAll(), Math.max(0, notBefore - now()) + random() * wait());
    },
    stop,
  };
}
