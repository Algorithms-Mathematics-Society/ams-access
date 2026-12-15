/**
 * Small native event-stream helpers shared by every screen that can disarm
 * the uploader (contest room, Home, launch gate, quit button). Kept apart
 * from the contest's signal code so those screens stay small.
 */
export type NativeBridge = {
  core: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
};

/** Settles after `ms` at most, whatever `work` does; never rejects. */
export function bounded(work: () => Promise<unknown> | undefined, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    try {
      Promise.resolve(work()).then(
        () => (clearTimeout(timer), resolve()),
        () => (clearTimeout(timer), resolve())
      );
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Send what the native spool holds now: the armed session's backlog and any
 * disarmed session's drain. Awaited before every disarm of the uploader
 * (Leave, sign-out) and before Quit: the background upload runs every few
 * seconds, and a disarm used to strand what was recorded since the last one.
 * Bounded at about three seconds; what is left keeps uploading after the
 * disarm (see `EventDrain` in lib.rs), and the app's own exit makes one more
 * bounded attempt.
 */
export function flushNativeEvents(bridge: NativeBridge | undefined): Promise<void> {
  return bounded(() => bridge?.core.invoke("flush_event_stream", { timeoutMs: 3000 }), 3500);
}
