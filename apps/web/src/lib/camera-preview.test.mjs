import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import {
  emptyStoppedPreviews,
  retirePreview,
  reusablePreview,
  showCamera,
} from "./camera-preview.ts";
import { CameraTimeoutError, startCameraPreview } from "./camera-readiness.ts";
import { createCameraSession } from "./camera-session.ts";
import "./fake-media-stream.mjs";

const onPlatform = (platform) =>
  Object.defineProperty(globalThis, "navigator", {
    value: { platform, userAgent: "AMS Access" },
    configurable: true,
  });
beforeEach(() => onPlatform("Linux x86_64"));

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
class Preview extends EventTarget {
  sources = [];
  source = null;
  playing = false;
  get srcObject() {
    return this.source;
  }
  set srcObject(value) {
    const old = this.source?.getVideoTracks()[0];
    if (old && navigator.platform.startsWith("Linux"))
      assert.equal(old.readyState, "ended", "a preview lost its running camera");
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
const preview = () => new Preview();

test("a preview gets the picture and never the microphone", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera, track("audio")]));
  assert.deepEqual(video.srcObject.getTracks(), [camera]);
  camera.stop();
});

test("showing the same camera again keeps the source", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera]));
  showCamera(video, new MediaStream([camera, track("audio")]));
  assert.equal(video.sources.length, 1);

  // A camera that was opened again is a new picture.
  camera.stop();
  const next = track();
  showCamera(video, new MediaStream([next]));
  assert.deepEqual(video.srcObject.getTracks(), [next]);
  next.stop();
});

test("a camera that comes back from a mute gets a new source on macOS and Windows", () => {
  for (const platform of ["MacIntel", "Win32"]) {
    onPlatform(platform);
    const camera = track();
    const video = preview();
    const stream = new MediaStream([camera]);
    showCamera(video, stream);
    showCamera(video, stream);
    assert.equal(video.sources.length, 1, "the same stream is not started again");
    assert.equal(showCamera(video, new MediaStream([camera])), false);
    assert.equal(video.sources.length, 2, platform);
  }
});

test("on Linux it keeps its source and counts as ready only with a new frame", async () => {
  const camera = track();
  const video = Object.assign(preview(), {
    readyState: 4,
    videoWidth: 640,
    videoHeight: 480,
    currentTime: 7,
  });
  await startCameraPreview(video, new MediaStream([camera]), 20);
  const back = new MediaStream([camera]);
  await assert.rejects(startCameraPreview(video, back, 20), CameraTimeoutError);
  // Whoever asks next for the same stream is not told otherwise.
  await assert.rejects(startCameraPreview(video, back, 20), CameraTimeoutError);
  const moving = startCameraPreview(video, back, 500);
  video.currentTime = 7.1;
  await moving;
  await startCameraPreview(video, back, 20);
  assert.equal(video.sources.length, 1);

  // Or the frame reports itself.
  let frame;
  let cancelled = 0;
  video.requestVideoFrameCallback = (callback) => ((frame = callback), 0);
  video.cancelVideoFrameCallback = () => cancelled++;
  const again = startCameraPreview(video, new MediaStream([camera]), 500);
  frame();
  await again;
  assert.equal(cancelled, 1);
  camera.stop();
});

test("a detached preview is used again unless another camera runs in it", () => {
  const camera = track();
  const video = preview();
  const stream = new MediaStream([camera]);
  assert.equal(reusablePreview(null, stream), null);
  showCamera(video, stream);
  retirePreview(video);
  assert.equal(reusablePreview(video, new MediaStream([camera])), video);
  assert.equal(reusablePreview(video, new MediaStream([track()])), null);
  camera.stop();
  assert.equal(reusablePreview(video, new MediaStream([track()])), video);
});

test("a paused preview plays on for as long as the camera runs, also after it left the page", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera]));
  video.pause();
  assert.equal(video.playing, true);
  retirePreview(video);
  video.pause();
  assert.equal(video.playing, true);
  camera.stop();
  video.pause();
  assert.equal(video.playing, false);
});

test("macOS and Windows let go of a preview at once, as before", () => {
  for (const platform of ["MacIntel", "Win32"]) {
    onPlatform(platform);
    const camera = track();
    const video = preview();
    showCamera(video, new MediaStream([camera]));
    video.pause();
    assert.equal(video.playing, false);
    retirePreview(video);
    assert.equal(video.srcObject, null, platform);
  }
});

test("a preview nobody needs is emptied only once the camera has stopped", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera]));
  retirePreview(video);
  assert.equal(video.playing, true);
  emptyStoppedPreviews();
  assert.ok(video.srcObject, "kept while the camera runs");
  camera.stop();
  emptyStoppedPreviews();
  assert.equal(video.srcObject, null);
});

test("a retired preview can be used again", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera]));
  retirePreview(video);
  showCamera(video, new MediaStream([camera]));
  camera.stop();
  emptyStoppedPreviews();
  assert.ok(video.srcObject, "a preview in use is left to its owner");
});

test("a preview whose camera is already gone is emptied at once", () => {
  const camera = track();
  const video = preview();
  showCamera(video, new MediaStream([camera]));
  camera.stop();
  retirePreview(video);
  assert.equal(video.srcObject, null);
});

test("the camera session lets go of retired previews on every way a camera stops", async () => {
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
    const video = preview();
    showCamera(video, await session.ensure());
    retirePreview(video);
    assert.ok(video.srcObject);
    await stop(session);
    assert.equal(video.srcObject, null, name);
    session.release();
  }
});

test("no other file puts a camera into a video or takes it out", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const writes = globSync("**/*.{ts,tsx}", { cwd: root }).flatMap((file) =>
    [...readFileSync(root + file, "utf8").matchAll(/([\w.?]+)\.srcObject\s*=[^=]/g)].map(
      (match) => `${file}: ${match[1]}`
    )
  );
  assert.deepEqual([...new Set(writes)].sort(), [
    "lib/camera-preview.ts: video",
    // Sound of a team mate, not a camera.
    "lib/team-voice-engine.ts: audio",
    "lib/team-voice-engine.ts: p.audio",
  ]);
});
