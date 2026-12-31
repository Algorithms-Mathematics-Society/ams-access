import type { CameraSession } from "../../../lib/camera-session.ts";

/** Old computers and USB hubs pause a camera for some seconds. It goes on by itself. */
const PAUSE_MS = 3500;
/** A camera whose track ended does not. */
const ENDED_MS = 1500;

/**
 * Follows the camera while the face scan runs. `onBack` gets the stream of a
 * camera that came back as a new one, or after `onLost` as the same one.
 */
export function watchScanCamera(
  session: Pick<CameraSession, "subscribe" | "current" | "returning">,
  shown: () => MediaStreamTrack | undefined,
  on: { onLost(): void; onBack(stream: MediaStream): void }
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wasLost = false;
  let told = false;
  const unsubscribe = session.subscribe((status) => {
    clearTimeout(timer);
    if (status === "lost") {
      wasLost = true;
      // The chosen camera takes its place again. When that fails, "lost" comes again.
      if (session.returning()) return;
      const wait = shown()?.readyState === "ended" ? ENDED_MS : PAUSE_MS;
      timer = setTimeout(() => {
        told = true;
        on.onLost();
      }, wait);
      return;
    }
    const stream = wasLost && status === "live" ? session.current() : null;
    wasLost = false;
    if (!stream || (!told && stream.getVideoTracks()[0] === shown())) return;
    told = false;
    on.onBack(stream);
  });
  return () => {
    clearTimeout(timer);
    unsubscribe();
  };
}
