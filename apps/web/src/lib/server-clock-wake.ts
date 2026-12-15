/**
 * Re-anchor the server clock after the machine slept.
 *
 * `serverNow()` advances on the monotonic clock, which stops while the machine
 * sleeps, so after a wake it runs behind until a server response re-anchors
 * it. The contest room re-anchors through its heartbeat when the native
 * `system_woke` lockdown event arrives. Screens that wait in silence (Home,
 * the pre-start wait) use the same rule here: on that event, ask the server.
 *
 * The native event is raised only under lockdown and only on macOS, so the
 * condition itself is also watched: the wall clock having moved further than
 * the monotonic clock, in either direction. The wall clock only decides when to ask. The answer,
 * and so every time gate, stays the server's.
 */
const TICK_MS = 5_000;
const GAP_MS = 5_000;

type WakeEvent = { kind?: string } | null | undefined;

export function watchClockAfterSleep(
  reanchor: () => Promise<unknown>,
  listenWake?: (handler: (event: WakeEvent) => void) => Promise<() => void>,
  /** Up to this long a random wait first, so a hall woken together does not ask at once. */
  jitterMs = 0,
  random = Math.random
): () => void {
  let wall = Date.now();
  let mono = performance.now();
  let busy = false;
  let stopped = false;
  let failures = 0;
  let skip = 0;
  const ask = () => {
    if (busy || stopped) return;
    busy = true;
    if (jitterMs) setTimeout(run, random() * jitterMs);
    else run();
  };
  const run = () => {
    if (stopped) return;
    reanchor()
      .then(
        () => {
          wall = Date.now();
          mono = performance.now();
          failures = 0;
        },
        (error) => {
          // Signed out: asking again cannot help. Leaving is not this watcher's job.
          if ((error as { status?: number } | null)?.status === 401) stopped = true;
          // The network is often not back yet right after a wake. Keep asking,
          // less often each time, for as long as the clocks still disagree.
          failures++;
          skip = Math.min(2 ** failures, 12);
        }
      )
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(() => {
    if (skip > 0) skip--;
    // Either direction (V-08): a fast clock corrected backward at wake moves
    // the wall clock back by more than the sleep added, hiding the sleep.
    else if (Math.abs(Date.now() - wall - (performance.now() - mono)) > GAP_MS) ask();
  }, TICK_MS);
  const unlisten = listenWake?.((event) => {
    if (event?.kind === "system_woke") ask();
  }).catch(() => () => {});
  return () => {
    stopped = true;
    clearInterval(timer);
    void unlisten?.then((stop) => stop());
  };
}
