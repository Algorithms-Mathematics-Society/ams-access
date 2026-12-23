/**
 * Tells the native side that setup is open, so no update can start under it.
 *
 * Everything here is sent without waiting. Setup must open at once and keep
 * working when the app is older than these commands, or when a command fails
 * or never answers.
 */
import { bounded, type NativeBridge } from "./native-events.ts";

/** How long one unanswered `set_setup_open` may hold back the next. */
const ANSWER_MS = 2_000;

const listeners = new Set<() => void>();

/** The updater's own way to hear that setup opened: it drops what it was doing. */
export function onSetupOpen(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// One at a time, so "closed" can never overtake the "open" sent before it.
let last: Promise<void> = Promise.resolve();
function report(bridge: NativeBridge, open: boolean) {
  last = last.then(() => bounded(() => bridge.core.invoke("set_setup_open", { open }), ANSWER_MS));
}

/** An update that is waiting would make the native side refuse lockdown. */
export function cancelWaitingUpdate(bridge: NativeBridge | undefined) {
  for (const listener of listeners) listener();
  if (bridge) void bounded(() => bridge.core.invoke("update_cancel"), ANSWER_MS);
}

/** Call when the setup page opens; call the returned function when it is left. */
export function enterSetup(bridge: NativeBridge | undefined): () => void {
  cancelWaitingUpdate(bridge);
  if (!bridge) return () => {};
  report(bridge, true);
  let left = false;
  return () => {
    if (left) return;
    left = true;
    report(bridge, false);
  };
}
