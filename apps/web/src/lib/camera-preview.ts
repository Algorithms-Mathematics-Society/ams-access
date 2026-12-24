/**
 * The one place where a camera meets a <video>.
 *
 * WebKitGTK, the engine of the Linux app, needs three rules here. It can end
 * the whole exam page without them:
 *
 *  1. One playing <video> for each camera, shared by everything that shows or
 *     reads it. GStreamer before 1.24 keeps the graphics image of a frame on
 *     the frame itself, and every <video> of a camera gets the same frames. Two
 *     of them make and destroy that image under each other's hands, which
 *     damages the memory of the page.
 *  2. It gets only the picture. A <video> that plays the camera together with
 *     the microphone can lock the page up when the camera stops.
 *  3. It plays on, with its source, until the camera has stopped. A paused or
 *     emptied one locks the page up in the same way.
 *
 * Other engines never showed any of this. There every user has a <video> of
 * its own and lets go of it at once.
 */

/** By the platform: the app's window calls itself "AMS Access" in the user agent. */
const isWebKitGtk = () =>
  typeof navigator !== "undefined" && /^Linux/.test(navigator.platform ?? "");

/** How many use each video now. */
const users = new Map<HTMLVideoElement, number>();
/** The video of rule 1. WebKitGTK only. */
let shared: HTMLVideoElement | null = null;

/** The stream each video was last given. */
const given = new WeakMap<HTMLVideoElement, MediaStream>();
/** Videos whose camera came back and has not shown a new frame yet. */
const unproven = new WeakSet<HTMLVideoElement>();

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

/**
 * The camera is proctoring, not media. A pause, by the media keys or by the
 * browser when the element leaves the page, would freeze the picture that the
 * checks look at. So there are no controls, and a pause is undone at once.
 */
function createCameraVideo(): HTMLVideoElement {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.controls = false;
  video.disablePictureInPicture = true;
  video.disableRemotePlayback = true;
  video.addEventListener("pause", () => {
    if (isRunning(video)) play(video);
  });
  return video;
}

/** A video for one more user. Each call needs its `returnCameraVideo`. */
export function takeCameraVideo(): HTMLVideoElement {
  const video = isWebKitGtk() ? (shared ??= createCameraVideo()) : createCameraVideo();
  users.set(video, (users.get(video) ?? 0) + 1);
  return video;
}

/** This user is done with the video; others, and its camera, may not be. */
export function returnCameraVideo(video: HTMLVideoElement): void {
  const left = (users.get(video) ?? 0) - 1;
  if (left > 0) {
    users.set(video, left);
    return;
  }
  users.delete(video);
  if (video !== shared || !isRunning(video)) video.srcObject = null;
}

/** `cameraSession` calls it after a stop: the shared video may let go now. */
export function emptyStoppedVideo(): void {
  if (shared && !users.has(shared) && !isRunning(shared)) shared.srcObject = null;
}

/**
 * Show the stream's picture. A video that already shows it keeps its source.
 *
 * The same camera in a new stream has been away for a while (muted: another
 * application, sleep). It gets a new source, except on WebKitGTK (rule 3).
 * True there until `frameArrived`: the picture on screen may be the last one
 * from before.
 */
export function showCamera(video: HTMLVideoElement, stream: MediaStream): boolean {
  const tracks = stream.getVideoTracks();
  const sameCamera = isRunning(video) && cameraIn(video) === tracks[0];
  const cameBack = sameCamera && given.get(video) !== stream;
  given.set(video, stream);
  if (!sameCamera || (cameBack && !isWebKitGtk())) {
    video.srcObject = new MediaStream(tracks);
    unproven.delete(video);
  } else if (cameBack) unproven.add(video);
  play(video);
  return unproven.has(video);
}

/** The picture on screen is from this stream. */
export function frameArrived(video: HTMLVideoElement): void {
  unproven.delete(video);
}
