import type { CameraSession } from "../../../lib/camera-session.ts";

/** A camera that only pauses for a moment goes on by itself. */
const PAUSE_MS = 1500;

/**
 * Follows the camera while the face scan runs. Without it a camera that is
 * pulled out leaves its last picture, and the scan looks for a face in that.
 * `onBack` gets the stream of a camera that came back as a new one.
 */
export function watchScanCamera(
  session: Pick<CameraSession, "subscribe" | "current">,
  shown: () => MediaStreamTrack | undefined,
  on: { onLost(): void; onBack(stream: MediaStream): void }
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wasLost = false;
  const unsubscribe = session.subscribe((status) => {
    clearTimeout(timer);
    if (status === "lost") {
      wasLost = true;
      timer = setTimeout(on.onLost, PAUSE_MS);
      return;
    }
    const stream = wasLost && status === "live" ? session.current() : null;
    wasLost = false;
    if (stream && stream.getVideoTracks()[0] !== shown()) on.onBack(stream);
  });
  return () => {
    clearTimeout(timer);
    unsubscribe();
  };
}
