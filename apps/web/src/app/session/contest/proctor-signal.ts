/**
 * How the contest room reports a proctoring signal.
 *
 * Two uploaders post to the same route (`/participant/sessions/{id}/events`):
 * the native spool, which ships everything recorded through the desktop
 * bridge, and the webview's own queue. A detector that wrote to both put the
 * same incident on the server twice, and the server counts every row.
 */

export type ProctorSignal = {
  kind: string;
  /** Present when the signal is a claim about the sitting, not a routine sample. */
  severity?: "info" | "warning" | "critical";
  detail: string;
  evidence: Record<string, unknown>;
};

import { bounded, type NativeBridge } from "../../../lib/native-events.ts";
export { flushNativeEvents, type NativeBridge } from "../../../lib/native-events.ts";

// The session whose native upload stream this room armed, or null. Until the
// room's `configure_event_stream` succeeds (or after it failed, or after the
// stream was disarmed) a native write would never be uploaded.
let nativeSession: string | null = null;
export function setNativeStreamSession(session: string | null): void {
  nativeSession = session;
}

/** How long a native write may take before the webview asks to take the signal. */
export const NATIVE_WRITE_TIMEOUT_MS = 3000;
/** How long that claim may take before the webview queues the signal anyway. */
export const NATIVE_CLAIM_TIMEOUT_MS = 1000;
/**
 * The last resort: a native write the recorder claimed but has not finished
 * this long after the signal was raised is treated as lost, and the webview
 * queues the signal. If the write completes later after all, that is the one
 * accepted duplicate (better than a signal lost to a hung write).
 */
export const NATIVE_WRITE_GIVE_UP_MS = 15_000;

const newEventId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * One incident, one record, one way to the server.
 *
 * The signal belongs to `deps.session`, the session running when it was
 * raised; with none (before the room knows its session, or after Finish)
 * nothing is recorded. In the desktop app, with that session's native stream
 * armed, the native spool is the way: it is durable across a crash and
 * already uploads every record, evidence and severity in the payload. The
 * webview queue takes the signal instead, for that same session, when there
 * is no armed native stream or when the native write fails.
 *
 * A native write still pending after `NATIVE_WRITE_TIMEOUT_MS` is settled by
 * a claim on the signal's `client_event_id` (`claim_for_webview`): if the
 * webview wins, it queues the signal and the recorder will not write it; if
 * the recorder already took it, the native copy stands and nothing is
 * queued (unless that write then fails, or has not finished by
 * `NATIVE_WRITE_GIVE_UP_MS`). When the claim itself fails or hangs, or at
 * that give-up deadline, the webview queues anyway: a possible duplicate (the
 * server does not de-duplicate) is better than a lost signal. Routine
 * samples (no severity) have no webview copy and are never claimed.
 */
export function recordProctorSignal(
  signal: ProctorSignal,
  deps: {
    bridge: NativeBridge | undefined;
    session: string | null;
    enqueue: (session: string, event: Required<ProctorSignal> & { occurred_at: string }) => void;
    now?: () => number;
    newId?: () => string;
    timeoutMs?: number;
    claimTimeoutMs?: number;
    giveUpMs?: number;
  }
): void {
  const { session } = deps;
  if (!session) return;
  const { kind, severity, detail } = signal;
  const evidence = { ...signal.evidence, client_event_id: (deps.newId ?? newEventId)() };
  // When it happened, not when a fallback got round to queueing it.
  const raisedAt = (deps.now ?? Date.now)();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const queue = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(giveUp);
    if (severity)
      deps.enqueue(session, {
        kind,
        severity,
        detail,
        evidence,
        occurred_at: new Date(raisedAt).toISOString(),
      });
  };
  // A routine sample (no severity) has no webview copy, so it is written
  // natively even before the room's own configure resolves: setup armed the
  // same session already, and an unbound write is refused, not uploaded.
  if (!deps.bridge || (severity && nativeSession !== session)) return queue();
  const bridge = deps.bridge;
  const write = () =>
    bridge.core.invoke("log_proctoring_event", {
      kind,
      detail,
      timestamp: raisedAt,
      payload: severity ? { ...evidence, severity } : evidence,
    });
  if (!severity) {
    // A routine sample has no webview copy: never claim it, or a slow write
    // would be claimed by the webview, queued nowhere, and then refused.
    try {
      void write().catch(() => {});
    } catch {
      // No bridge after all: a routine sample is not worth a fallback.
    }
    return;
  }
  giveUp = setTimeout(queue, deps.giveUpMs ?? NATIVE_WRITE_GIVE_UP_MS);
  timer = setTimeout(() => {
    if (settled) return;
    let answered = false;
    const unanswered = setTimeout(
      () => answered || ((answered = true), queue()),
      deps.claimTimeoutMs ?? NATIVE_CLAIM_TIMEOUT_MS
    );
    const answer = (won: unknown) => {
      if (answered) return;
      answered = true;
      clearTimeout(unanswered);
      // false: the recorder holds it, so wait for its write (a failure, or
      // no answer by the give-up deadline, still queues). Anything else: the
      // webview owns the signal now.
      if (won !== false) queue();
    };
    try {
      bridge.core
        .invoke("claim_for_webview", { id: evidence.client_event_id })
        .then(answer, () => answer(true));
    } catch {
      answer(true);
    }
  }, deps.timeoutMs ?? NATIVE_WRITE_TIMEOUT_MS);
  try {
    void write().then(() => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(giveUp);
    }, queue);
  } catch {
    queue();
  }
}

/**
 * The exit teardown has started: native watchers (focus, kiosk, sleep) stop
 * recording against the session before the window and lockdown are released,
 * so the release itself is not flagged. Explicit records, a failed cleanup
 * among them, are still written.
 */
export function endNativeWatchers(bridge: NativeBridge | undefined): Promise<void> {
  return bounded(() => bridge?.core.invoke("end_proctoring_watchers"), 1000);
}

/**
 * The sitting is over and the device is released: attribute nothing more to
 * this session. The native uploader keeps its credentials, so everything
 * recorded before this point is still delivered.
 */
export function stopNativeRecording(bridge: NativeBridge | undefined): void {
  try {
    void bridge?.core.invoke("stop_event_recording").catch(() => {});
  } catch {
    // No bridge to stop.
  }
}
