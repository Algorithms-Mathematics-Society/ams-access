/**
 * The bell's automatic finish (`AUTO_FINISH_AFTER_BELL_MS` after the bell).
 *
 * Finish refuses to start while a solution request is still in flight, so a
 * timer that fired once at that moment left the machine locked for good. When
 * the room is busy at the mark, this checks again every `retryMs`, and
 * finishes as soon as the request has settled (at most `maxChecks` times).
 * Returns the cancel function for the effect cleanup.
 */
export function scheduleAutoFinish(deps: {
  finish: () => void;
  busy: () => boolean;
  delayMs: number;
  retryMs?: number;
  maxChecks?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}): () => void {
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let checks = 0;
  let id = setTimer(function due() {
    if (deps.busy() && checks++ < (deps.maxChecks ?? 120)) {
      id = setTimer(due, deps.retryMs ?? 5_000);
      return;
    }
    deps.finish();
  }, deps.delayMs);
  return () => clearTimer(id);
}
