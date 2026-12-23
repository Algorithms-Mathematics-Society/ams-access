import { serverNow } from "./proctor-api.ts";

/**
 * Where in each period this session's periodic request falls.
 *
 * Taken from the end of the session's random id, so it is spread evenly over
 * a hall and is the same again after a restart.
 */
export function slotMs(sessionId: string, periodMs: number): number {
  const share = parseInt(sessionId.slice(-8), 16) / 2 ** 32;
  return Math.floor((Number.isFinite(share) ? share : Math.random()) * periodMs);
}

/**
 * `setInterval`, but at this session's own moment of every period instead of
 * counting from whenever the room opened, which for a whole hall is the same
 * few seconds. The first run is at most one period away, never later.
 * Returns stop().
 */
export function repeatInSlot(sessionId: string, periodMs: number, run: () => void): () => void {
  const past = (serverNow() - slotMs(sessionId, periodMs)) % periodMs;
  let every: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    every = setInterval(run, periodMs);
    run();
  }, periodMs - past);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
