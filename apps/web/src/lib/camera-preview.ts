/**
 * How a camera gets into a <video> and out of it again.
 *
 * WebKitGTK can lock up for good, and with it the exam page, at the moment the
 * camera is stopped ("Finish and exit"). Three things lead to that, and each of
 * them can have happened long before, during setup:
 *
 *  - a <video> plays the camera together with the microphone. So a preview only
 *    ever gets the picture.
 *  - a <video> with a running camera is paused. The browser also does that by
 *    itself when the element leaves the page. So a preview goes on playing.
 *  - a <video> is emptied, or thrown away, while its camera runs. So a preview
 *    nobody needs any more is kept until the camera has stopped.
 *
 * The last two cost some work for each preview, so only WebKitGTK gets them.
 * macOS and Windows have other engines and never showed this.
 */

/** By the platform: the app's window calls itself "AMS Access" in the user agent. */
const isWebKitGtk = () =>
  typeof navigator !== "undefined" && /^Linux/.test(navigator.platform ?? "");

/** Every preview that was given a camera which may still be running. WebKitGTK only. */
const held = new Set<HTMLVideoElement>();
/** Those of them that nobody needs any more. */
const retired = new WeakSet<HTMLVideoElement>();

function cameraIn(video: HTMLVideoElement): MediaStreamTrack | undefined {
  return (video.srcObject as MediaStream | null)?.getVideoTracks()[0];
}

const isRunning = (video: HTMLVideoElement) => cameraIn(video)?.readyState === "live";

function play(video: HTMLVideoElement): void {
  try {
    // Never awaited: WebKit can leave it pending while no frames arrive.
    void video.play()?.catch(() => {});
  } catch {
    // Whether there is a picture is found out by waiting for a frame.
  }
}

function playOn(event: Event): void {
  const video = event.currentTarget as HTMLVideoElement;
  if (isRunning(video)) play(video);
}

/**
 * Show the stream's picture and keep it playing until the camera stops. A
 * preview that already shows this camera keeps its source.
 */
export function showCamera(video: HTMLVideoElement, stream: MediaStream): void {
  emptyStoppedPreviews();
  retired.delete(video);
  const tracks = stream.getVideoTracks();
  if (!isRunning(video) || cameraIn(video) !== tracks[0]) {
    video.srcObject = new MediaStream(tracks);
  }
  if (isWebKitGtk()) {
    held.add(video);
    video.addEventListener("pause", playOn); // The same listener counts once.
  }
  play(video);
}

/** The preview is not needed any more; its camera may still be. */
export function retirePreview(video: HTMLVideoElement): void {
  if (held.has(video) && isRunning(video)) {
    retired.add(video);
  } else {
    held.delete(video);
    video.srcObject = null;
  }
}

/** Let go of every preview whose camera has stopped. `cameraSession` calls it after a stop. */
export function emptyStoppedPreviews(): void {
  for (const video of held) {
    if (isRunning(video)) continue;
    held.delete(video);
    video.removeEventListener("pause", playOn);
    if (retired.has(video)) video.srcObject = null;
  }
}
