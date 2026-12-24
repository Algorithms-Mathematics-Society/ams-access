import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test, { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import {
  emptyStoppedVideo,
  returnCameraVideo,
  showCamera,
  takeCameraVideo,
} from "./camera-preview.ts";
import { CameraTimeoutError, startCameraPreview } from "./camera-readiness.ts";
import { createCameraSession } from "./camera-session.ts";
import "./fake-media-stream.mjs";

const onPlatform = (platform) =>
  Object.defineProperty(globalThis, "navigator", {
    value: { platform, userAgent: "AMS Access" },
    configurable: true,
  });

const track = (kind = "video") => ({
  kind,
  readyState: "live",
  muted: false,
  addEventListener() {},
  stop() {
    this.readyState = "ended";
  },
});

/** A <video> that complains about everything that can lock WebKitGTK up. */
class Video extends EventTarget {
  sources = [];
  source = null;
  playing = false;
  get srcObject() {
    return this.source;
  }
  set srcObject(value) {
    const old = this.source?.getVideoTracks()[0];
    if (old && navigator.platform.startsWith("Linux"))
      assert.equal(old.readyState, "ended", "a video lost its running camera");
    this.source = value;
    this.sources.push(value);
  }
  async play() {
    this.playing = true;
  }
  /** The media keys do this, and the browser when the element leaves the page. */
  pause() {
    this.playing = false;
    this.dispatchEvent(new Event("pause"));
  }
}
globalThis.document = { createElement: () => new Video() };

const OTHERS = ["MacIntel", "Win32"];

/** What a test takes is given back after it, also when it fails. */
let taken = [];
let cameras = [];
const take = () => {
  const video = takeCameraVideo();
  taken.push(video);
  return video;
};
const giveBack = (video) => {
  taken.splice(taken.indexOf(video), 1);
  returnCameraVideo(video);
};
const openCamera = () => {
  const camera = track();
  cameras.push(camera);
  return camera;
};
beforeEach(() => onPlatform("Linux x86_64"));
afterEach(() => {
  for (const camera of cameras) camera.stop();
  onPlatform("Linux x86_64");
  for (const video of [...taken]) giveBack(video);
  emptyStoppedVideo();
  taken = [];
  cameras = [];
});

test("on Linux everything that shows or reads a camera shares one video", () => {
  const stream = new MediaStream([openCamera()]);
  const preview = take();
  const detector = take();
  assert.equal(detector, preview);
  const before = preview.sources.length;
  showCamera(preview, stream);
  showCamera(detector, stream);
  assert.equal(preview.sources.length, before + 1, "and it gets the camera once");

  // The next step of the setup, and the contest after it.
  giveBack(preview);
  giveBack(detector);
  assert.equal(take(), preview);
});

test("macOS and Windows have a video for each user", () => {
  for (const platform of OTHERS) {
    onPlatform(platform);
    assert.notEqual(take(), take(), platform);
  }
});

test("a camera video has no controls and no sound", () => {
  const video = take();
  assert.deepEqual(
    [
      video.muted,
      video.playsInline,
      video.controls,
      video.disablePictureInPicture,
      video.disableRemotePlayback,
    ],
    [true, true, false, true, true]
  );
});

test("a video gets the picture and never the microphone", () => {
  const camera = openCamera();
  const video = take();
  showCamera(video, new MediaStream([camera, track("audio")]));
  assert.deepEqual(video.srcObject.getTracks(), [camera]);
});

test("showing the same camera again keeps the source", () => {
  const camera = openCamera();
  const video = take();
  showCamera(video, new MediaStream([camera]));
  const { length } = video.sources;
  showCamera(video, new MediaStream([camera, track("audio")]));
  assert.equal(video.sources.length, length);

  // A camera that was opened again is a new picture.
  camera.stop();
  const next = openCamera();
  showCamera(video, new MediaStream([next]));
  assert.deepEqual(video.srcObject.getTracks(), [next]);
});

test("a camera that comes back from a mute gets a new source on macOS and Windows", () => {
  for (const platform of OTHERS) {
    onPlatform(platform);
    const camera = openCamera();
    const video = take();
    const stream = new MediaStream([camera]);
    showCamera(video, stream);
    showCamera(video, stream);
    assert.equal(video.sources.length, 1, "the same stream is not started again");
    assert.equal(showCamera(video, new MediaStream([camera])), false);
    assert.equal(video.sources.length, 2, platform);
  }
});

test("on Linux it keeps its source and counts as ready only with a new frame", async () => {
  const camera = openCamera();
  const video = Object.assign(take(), {
    readyState: 4,
    videoWidth: 640,
    videoHeight: 480,
    currentTime: 7,
  });
  await startCameraPreview(video, new MediaStream([camera]), 20);
  const { length } = video.sources;
  const back = new MediaStream([camera]);
  await assert.rejects(startCameraPreview(video, back, 20), CameraTimeoutError);
  // Whoever asks next for the same stream is not told otherwise.
  await assert.rejects(startCameraPreview(video, back, 20), CameraTimeoutError);
  const moving = startCameraPreview(video, back, 500);
  video.currentTime = 7.1;
  await moving;
  await startCameraPreview(video, back, 20);
  assert.equal(video.sources.length, length);

  // Or the frame reports itself.
  let frame;
  let cancelled = 0;
  video.requestVideoFrameCallback = (callback) => ((frame = callback), 0);
  video.cancelVideoFrameCallback = () => cancelled++;
  const again = startCameraPreview(video, new MediaStream([camera]), 500);
  frame();
  await again;
  assert.equal(cancelled, 1);
  delete video.requestVideoFrameCallback;
});

test("a paused video plays on for as long as the camera runs", () => {
  for (const platform of ["Linux x86_64", ...OTHERS]) {
    onPlatform(platform);
    const camera = openCamera();
    const video = take();
    showCamera(video, new MediaStream([camera]));
    video.pause();
    assert.equal(video.playing, true, platform);
    camera.stop();
    video.pause();
    assert.equal(video.playing, false, platform);
    giveBack(video);
  }
});

test("macOS and Windows let go of a video at once", () => {
  for (const platform of OTHERS) {
    onPlatform(platform);
    const video = take();
    showCamera(video, new MediaStream([openCamera()]));
    giveBack(video);
    assert.equal(video.srcObject, null);
    video.pause();
    assert.equal(video.playing, false, platform);
  }
});

test("on Linux a video nobody uses plays on and is emptied once the camera has stopped", () => {
  const camera = openCamera();
  const video = take();
  showCamera(video, new MediaStream([camera]));
  giveBack(video);
  video.pause();
  assert.equal(video.playing, true);
  emptyStoppedVideo();
  assert.ok(video.srcObject, "kept while the camera runs");
  camera.stop();
  emptyStoppedVideo();
  assert.equal(video.srcObject, null);
});

test("a video in use is left to its user when the camera stops", () => {
  const camera = openCamera();
  const preview = take();
  const detector = take();
  showCamera(preview, new MediaStream([camera]));
  giveBack(detector);
  camera.stop();
  emptyStoppedVideo();
  assert.ok(preview.srcObject);
  giveBack(preview);
  assert.equal(preview.srcObject, null, "the last one empties it");
});

test("the camera session lets go of an unused video on every way a camera stops", async () => {
  const ways = {
    release: (session) => session.release(),
    releaseVideo: (session) => session.releaseVideo(),
    "another camera": (session) => session.setPreferredVideoDevice("other"),
  };
  for (const [name, stop] of Object.entries(ways)) {
    const session = createCameraSession({
      mediaDevices: {
        getUserMedia: async () => new MediaStream([track()]),
        addEventListener() {},
        removeEventListener() {},
      },
      createStream: (tracks) => new MediaStream(tracks),
    });
    const video = take();
    showCamera(video, await session.ensure());
    giveBack(video);
    assert.ok(video.srcObject);
    await stop(session);
    assert.equal(video.srcObject, null, name);
    session.release();
  }
});

const root = fileURLToPath(new URL("../", import.meta.url));
/** Every match in the app's source, as "file: group". */
const inSource = (pattern) =>
  globSync("**/*.{ts,tsx}", { cwd: root }).flatMap((file) =>
    [...readFileSync(root + file, "utf8").matchAll(pattern)].map((match) => `${file}: ${match[1]}`)
  );

test("no other file makes a video of its own", () => {
  assert.deepEqual(inSource(/(<video\b(?!>)|createElement\(\s*["'`]video)/g), [
    'lib/camera-preview.ts: createElement("video',
  ]);
});

test("no other file puts a camera into a video or takes it out", () => {
  const writes = inSource(/([\w.?]+)\.srcObject\s*=[^=]/g);
  assert.deepEqual([...new Set(writes)].sort(), [
    "lib/camera-preview.ts: shared",
    "lib/camera-preview.ts: video",
    // Sound of a team mate, not a camera.
    "lib/team-voice-engine.ts: audio",
    "lib/team-voice-engine.ts: p.audio",
  ]);
});
