import type { ReadinessState } from "./types";

export const CHECKING_ROWS: ReadinessState = {
  camera: "checking",
  mic: "checking",
  network: "checking",
  networkLockdown: "checking",
  keyboard: "checking",
  restrictedApps: "checking",
  platform: "checking",
};

/**
 * What a device scan found, on the rows as they are now.
 *
 * Settings can test the camera and the microphone while a scan runs. Such a
 * result is newer than the scan's and stays. Every other row is the scan's: a
 * telemetry scan only fills those, and must not hide the real keyboard result.
 */
export function mergeScanRows(
  /** The rows when the scan started. */
  before: ReadinessState,
  now: ReadinessState,
  scanned: ReadinessState
): ReadinessState {
  return {
    ...scanned,
    camera: now.camera === before.camera ? scanned.camera : now.camera,
    // No scan opens the microphone, so it has nothing to say about a tested one.
    mic: now.mic === "checking" ? scanned.mic : now.mic,
  };
}
