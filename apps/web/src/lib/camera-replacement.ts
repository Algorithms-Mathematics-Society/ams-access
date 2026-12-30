import { withCameraTimeout } from "./camera-readiness.ts";

/** Which camera to open in place of the chosen one. */
export type OtherCamera = {
  /** Null: the one the system gives. */
  id: string | null;
  /** The same webcam at another port, by its name. */
  sameName: boolean;
  /** The list does not name its cameras before the first picture. */
  hidden: boolean;
};

const nameOf = (error: unknown) => (error as { name?: string } | null)?.name ?? "";
const NOT_THERE = ["OverconstrainedError", "NotFoundError"];
/** Another camera is refused as well, and the system could ask twice. */
const REFUSED = ["NotAllowedError", "SecurityError"];

/**
 * A webcam that is plugged into another port can have another id, so the one
 * that was chosen in the list is gone although it is connected.
 *
 * Null as long as the list may still have the chosen one (it is only slow or
 * busy), when there is no other camera or no access, and without an answer from
 * the list.
 */
export async function otherCamera(
  devices: Partial<Pick<MediaDevices, "enumerateDevices">>,
  chosen: { id: string; name: string | null },
  error: unknown
): Promise<OtherCamera | null> {
  if (!devices.enumerateDevices || REFUSED.includes(nameOf(error))) return null;
  const all = await withCameraTimeout(devices.enumerateDevices(), 2000, "No list").catch(() => []);
  const cameras = all.filter(({ kind }) => kind === "videoinput");
  if (cameras.length === 0) return null;
  if (!cameras.some(({ deviceId }) => deviceId))
    return NOT_THERE.includes(nameOf(error)) ? { id: null, sameName: false, hidden: true } : null;
  if (cameras.some(({ deviceId }) => deviceId === chosen.id)) return null;
  const same = chosen.name && cameras.find(({ label }) => label === chosen.name);
  return same
    ? { id: same.deviceId, sameName: true, hidden: false }
    : { id: null, sameName: false, hidden: false };
}
