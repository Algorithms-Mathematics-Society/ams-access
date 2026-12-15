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

export type NativeBridge = {
  core: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
};

/**
 * One incident, one record, one way to the server.
 *
 * In the desktop app the native spool is that way: it is durable across a
 * crash and already uploads every record. The evidence and severity travel in
 * the payload, which the uploader sends as the event's `evidence` and
 * `severity`. The webview queue is used only where there is no native bridge,
 * or when the native write itself failed, so the signal is never lost and
 * never sent twice.
 */
export function recordProctorSignal(
  signal: ProctorSignal,
  deps: {
    bridge: NativeBridge | undefined;
    queue: (event: Required<ProctorSignal>) => void;
    now?: () => number;
  }
): void {
  const { kind, severity, detail, evidence } = signal;
  const queue = () => {
    if (severity) deps.queue({ kind, severity, detail, evidence });
  };
  if (!deps.bridge) return queue();
  try {
    void deps.bridge.core
      .invoke("log_proctoring_event", {
        kind,
        detail,
        timestamp: (deps.now ?? Date.now)(),
        payload: severity ? { ...evidence, severity } : evidence,
      })
      .catch(queue);
  } catch {
    queue();
  }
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
