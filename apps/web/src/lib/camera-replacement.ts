import { withCameraTimeout } from "./camera-readiness.ts";

type Chosen = { id: string; name: string | null };
/** `sameName`: not the chosen id, only the name is the same. */
export type FoundCamera = { id: string; sameName: boolean };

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

async function listCameras(
  devices: Partial<Pick<MediaDevices, "enumerateDevices">>
): Promise<MediaDeviceInfo[]> {
  if (!devices.enumerateDevices) return [];
  const all = await withCameraTimeout(devices.enumerateDevices(), 2000, "No list").catch(() => []);
  return all.filter(({ kind }) => kind === "videoinput");
}

/** The chosen camera as it is in the list: by its id, or the only one with its name. */
function findChosen(cameras: MediaDeviceInfo[], { id, name }: Chosen): FoundCamera | null {
  if (cameras.some(({ deviceId }) => deviceId === id)) return { id, sameName: false };
  const same = name ? cameras.filter(({ label }) => label === name) : [];
  return same.length === 1 ? { id: same[0].deviceId, sameName: true } : null;
}

/** The chosen camera when it can be used again, also at another port. */
export const chosenCamera = async (
  devices: Partial<Pick<MediaDevices, "enumerateDevices">>,
  chosen: Chosen
): Promise<FoundCamera | null> => findChosen(await listCameras(devices), chosen);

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
  chosen: Chosen,
  error: unknown
): Promise<OtherCamera | null> {
  if (REFUSED.includes(nameOf(error))) return null;
  const cameras = await listCameras(devices);
  if (cameras.length === 0) return null;
  if (!cameras.some(({ deviceId }) => deviceId))
    return NOT_THERE.includes(nameOf(error)) ? { id: null, sameName: false, hidden: true } : null;
  const found = findChosen(cameras, chosen);
  if (found) return found.sameName ? { ...found, hidden: false } : null;
  return { id: null, sameName: false, hidden: false };
}
