type FrameVideo = Pick<
  HTMLVideoElement,
  "currentTime" | "readyState" | "videoWidth" | "videoHeight"
> & {
  srcObject?: HTMLVideoElement["srcObject"];
  getVideoPlaybackQuality?: () => Pick<VideoPlaybackQuality, "totalVideoFrames">;
};

const STALL_AFTER_MS = 5000;

/**
 * Changes with every picture. The clock of the video does too, but in WebKit it
 * also runs on while a camera hangs, so it is only the second choice: for a
 * video that cannot count its pictures, or, like Safari's, always says 0.
 */
export const pictureProgress = (
  video: Pick<FrameVideo, "currentTime" | "getVideoPlaybackQuality">
): number => video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime;

/**
 * For a check that looks now and then: do pictures still come? A camera can hang
 * with its last picture on screen and its track live, and nothing else tells.
 * After a new video or a long time without a look nothing is known yet, which
 * is no fault of the camera.
 */
export function createPictureWatch(
  now: () => number = () => performance.now(),
  stallAfterMs = STALL_AFTER_MS
): (video: FrameVideo) => boolean {
  let watched: FrameVideo | null = null;
  let progress = 0;
  let movedAt = 0;
  let lookedAt = 0;
  return (video) => {
    const at = now();
    const seen = pictureProgress(video);
    if (video !== watched || seen !== progress || at - lookedAt > 4 * stallAfterMs) movedAt = at;
    watched = video;
    progress = seen;
    lookedAt = at;
    return at - movedAt < stallAfterMs;
  };
}

export type FrameProgressOptions = {
  now?: () => number;
  setInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
  intervalMs?: number;
  stallAfterMs?: number;
};

/**
 * Watches decoded-frame progress only. It never samples pixels or judges image
 * content; a dark room is still a progressing camera.
 */
export function watchCameraFrameProgress(
  video: FrameVideo,
  onStalled: (stalled: boolean) => void,
  options: FrameProgressOptions = {}
): () => void {
  const now = options.now ?? performance.now.bind(performance);
  const schedule = options.setInterval ?? ((callback, delay) => setInterval(callback, delay));
  const cancel = options.clearInterval ?? ((timer) => clearInterval(timer));
  const intervalMs = options.intervalMs ?? 500;
  const stallAfterMs = options.stallAfterMs ?? STALL_AFTER_MS;
  let last = pictureProgress(video);
  let lastProgressAt = now();
  let reported: boolean | null = null;

  const report = (stalled: boolean) => {
    if (reported === stalled) return;
    reported = stalled;
    onStalled(stalled);
  };

  const check = () => {
    const source = video.srcObject;
    const track =
      source && typeof (source as { getVideoTracks?: unknown }).getVideoTracks === "function"
        ? (source as MediaStream).getVideoTracks()[0]
        : undefined;
    const hasFrame =
      video.readyState >= 2 &&
      video.videoWidth > 0 &&
      video.videoHeight > 0 &&
      track?.muted !== true &&
      track?.readyState !== "ended";
    const progress = pictureProgress(video);
    if (hasFrame && progress !== last) {
      last = progress;
      lastProgressAt = now();
      report(false);
      return;
    }
    if (now() - lastProgressAt >= stallAfterMs) report(true);
  };

  const timer = schedule(check, intervalMs);
  check();
  return () => cancel(timer);
}
