import assert from "node:assert/strict";
import test from "node:test";
import { createPictureWatch, watchCameraFrameProgress } from "./camera-frame-progress.ts";

function fixture() {
  let now = 0;
  let tick = () => {};
  let cleared = false;
  const track = { muted: false, readyState: "live" };
  const video = {
    currentTime: 0,
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    srcObject: { getVideoTracks: () => [track] },
  };
  const seen = [];
  const stop = watchCameraFrameProgress(video, (value) => seen.push(value), {
    now: () => now,
    setInterval: (callback) => {
      tick = callback;
      return 7;
    },
    clearInterval: (timer) => {
      assert.equal(timer, 7);
      cleared = true;
    },
  });
  return {
    video,
    track,
    seen,
    advance(ms) {
      now += ms;
      tick();
    },
    stop,
    wasCleared: () => cleared,
  };
}

test("warns after five seconds without a decoded frame", () => {
  const f = fixture();
  f.advance(4999);
  assert.deepEqual(f.seen, []);
  f.advance(1);
  assert.deepEqual(f.seen, [true]);
});

test("decoded currentTime progress clears a sustained stall", () => {
  const f = fixture();
  f.advance(5000);
  f.video.readyState = 2;
  f.video.videoWidth = 640;
  f.video.videoHeight = 480;
  f.video.currentTime = 0.1;
  f.advance(500);
  assert.deepEqual(f.seen, [true, false]);
});

test("dimensions without advancing currentTime remain stalled", () => {
  const f = fixture();
  f.video.readyState = 2;
  f.video.videoWidth = 640;
  f.video.videoHeight = 480;
  f.advance(5000);
  assert.deepEqual(f.seen, [true]);
});

test("muted tracks do not count as frame progress", () => {
  const f = fixture();
  f.video.readyState = 2;
  f.video.videoWidth = 640;
  f.video.videoHeight = 480;
  f.track.muted = true;
  f.video.currentTime = 1;
  f.advance(5000);
  assert.deepEqual(f.seen, [true]);
});

test("cleanup cancels the watcher", () => {
  const f = fixture();
  f.stop();
  assert.equal(f.wasCleared(), true);
});

/** `count` null: a video that cannot count its pictures; 0: Safari's, which never does. */
function cameraVideo(count, clock = 1) {
  const video = { readyState: 4, videoWidth: 640, videoHeight: 480, currentTime: clock, count };
  if (count !== null) video.getVideoPlaybackQuality = () => ({ totalVideoFrames: video.count });
  return video;
}

function pictureWatch() {
  let at = 1_000_000;
  const come = createPictureWatch(() => at);
  return (video, ms = 0) => come(video, (at += ms));
}

test("a camera that hangs is seen, although the clock of its video runs on", () => {
  const look = pictureWatch();
  const video = cameraVideo(40);
  assert.equal(look(video), true);
  video.count = 41;
  assert.equal(look(video, 1000), true);
  for (let second = 1; second < 5; second++) {
    video.currentTime++;
    assert.equal(look(video, 1000), true);
  }
  assert.equal(look(video, 1000), false);
  video.count++;
  assert.equal(look(video, 1000), true);
});

test("a video that cannot count its pictures is judged by its clock", () => {
  for (const count of [null, 0]) {
    const look = pictureWatch();
    const video = cameraVideo(count);
    assert.equal(look(video), true);
    video.currentTime++;
    assert.equal(look(video, 6000), true);
    assert.equal(look(video, 6000), false);
  }
});

test("a new video, or a long time without a look, is no fault of the camera", () => {
  const look = pictureWatch();
  const video = cameraVideo(40);
  look(video);
  assert.equal(look(video, 60_000), true);
  assert.equal(look(video, 6_000), false);
  assert.equal(look(cameraVideo(40)), true);
});

test("the preview in Settings sees a camera that hangs, too", () => {
  const f = fixture();
  Object.assign(f.video, cameraVideo(40));
  f.advance(500);
  f.video.count++;
  f.advance(500);
  f.video.currentTime++;
  f.advance(5000);
  assert.deepEqual(f.seen, [false, true]);
});
