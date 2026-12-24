/**
 * The one place where a camera meets a <video>.
 *
 * WebKitGTK, the engine of the Linux app, needs four rules here. Without the
 * first three it can end the whole exam page:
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
 *  4. Its track is never disabled. WebKit then sends black frames of another
 *     format, and GStreamer before 1.24 stops playing for good: the picture
 *     would stay frozen after the camera is switched on again.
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

/** Cameras the candidate has switched off. WebKitGTK only (rule 4). */
const switchedOff = new WeakSet<MediaStreamTrack>();

/** The stream each video was last given. */
const given = new WeakMap<HTMLVideoElement, MediaStream>();

function cameraIn(video: HTMLVideoElement): MediaStreamTrack | undefined {
  return (video.srcObject as MediaStream | null)?.getVideoTracks()[0];
}

const isLive = (track: MediaStreamTrack | undefined) => track?.readyState === "live";
const isRunning = (video: HTMLVideoElement) => isLive(cameraIn(video));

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

function hideWhileOff(): void {
  const camera = shared && cameraIn(shared);
  if (shared) shared.style.visibility = camera && switchedOff.has(camera) ? "hidden" : "";
}

/**
 * The candidate switches the camera off or on; it goes on running either way.
 * On WebKitGTK only the picture is hidden, and what reads the video has to ask
 * first whether the camera is on. Elsewhere it would read black frames.
 */
export function switchCamera(stream: MediaStream, on: boolean): void {
  for (const track of stream.getVideoTracks()) {
    if (!isWebKitGtk()) track.enabled = on;
    else if (on) switchedOff.delete(track);
    else switchedOff.add(track);
  }
  hideWhileOff();
}

/** `cameraSession` calls it after a stop: the shared video may let go now. */
export function emptyStoppedVideo(): void {
  if (shared && !users.has(shared) && !isRunning(shared)) shared.srcObject = null;
}

/**
 * Show the stream's picture. True when the video goes on with the source it
 * has: what is on screen may then be an old picture, from an earlier step or
 * from before the camera hung, and only a new frame proves the camera.
 *
 * On WebKitGTK a running camera always stays in its video (rule 3). Elsewhere
 * it does for the same stream only, in the video of the user who asks again.
 * The same camera in a new stream has been away for a while (muted: another
 * application, sleep) and gets a new source.
 */
export function showCamera(video: HTMLVideoElement, stream: MediaStream): boolean {
  const tracks = stream.getVideoTracks();
  const sameCamera = isRunning(video) && cameraIn(video) === tracks[0];
  // A stream that has ended meanwhile must not push a running camera out.
  const stays = isWebKitGtk() && isRunning(video) && (sameCamera || !isLive(tracks[0]));
  if (!stays && !(sameCamera && given.get(video) === stream)) {
    video.srcObject = new MediaStream(tracks);
    given.set(video, stream);
  }
  hideWhileOff();
  play(video);
  return stays;
}
