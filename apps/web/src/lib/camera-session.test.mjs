import assert from "node:assert/strict";
import test from "node:test";

import { createCameraSession, isTrackDelivering, isTrackUsable } from "./camera-session.ts";

function makeTrack(kind) {
  const handlers = {};
  return {
    kind,
    readyState: "live",
    muted: false,
    stopped: false,
    stop() {
      this.stopped = true;
      this.readyState = "ended";
    },
    addEventListener(name, fn) {
      (handlers[name] ??= []).push(fn);
    },
    /** Simulate the device disappearing. */
    end() {
      this.readyState = "ended";
      for (const fn of handlers.ended ?? []) fn();
    },
    /** Claimed by another app, lid closed, privacy shutter: still "live". */
    mute() {
      this.muted = true;
      for (const fn of handlers.mute ?? []) fn();
    },
    unmute() {
      this.muted = false;
      for (const fn of handlers.unmute ?? []) fn();
    },
  };
}

function makeDeps() {
  const opens = [];
  const deviceListeners = [];
  const tracks = { video: [], audio: [] };
  const deps = {
    opens,
    tracks,
    fireDeviceChange() {
      for (const fn of deviceListeners) fn();
    },
    deviceListeners,
    /** Set to an Error to make the next getUserMedia reject. */
    failWith: null,
    mediaDevices: {
      async getUserMedia(constraints) {
        opens.push(constraints);
        if (deps.failWith) throw deps.failWith;
        const kind = constraints.audio ? "audio" : "video";
        const track = makeTrack(kind);
        tracks[kind].push(track);
        return {
          getTracks: () => [track],
          getVideoTracks: () => (kind === "video" ? [track] : []),
          getAudioTracks: () => (kind === "audio" ? [track] : []),
        };
      },
      addEventListener(name, fn) {
        if (name === "devicechange") deviceListeners.push(fn);
      },
      removeEventListener(name, fn) {
        const i = deviceListeners.indexOf(fn);
        if (i >= 0) deviceListeners.splice(i, 1);
      },
    },
    createStream: (t) => ({ tracks: t }),
  };
  return deps;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function controlledDeps() {
  const deps = makeDeps();
  const grants = [];
  deps.mediaDevices.getUserMedia = (constraints) => {
    deps.opens.push(constraints);
    const grant = deferred();
    grants.push(grant);
    return grant.promise;
  };
  return { deps, grants };
}

function granted(...tracks) {
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
  };
}

test("a live track is usable and an ended one is not", () => {
  assert.equal(isTrackUsable({ readyState: "live" }), true);
  assert.equal(isTrackUsable({ readyState: "ended" }), false);
  assert.equal(isTrackUsable(undefined), false);
});

test("the camera is opened once and reused across the route change", async () => {
  // The whole point. Onboarding opens it, the contest room asks again, and
  // the device is never re-opened, which is what used to fail on webcams
  // that are slow to hand the handle back.
  const deps = makeDeps();
  const session = createCameraSession(deps);

  await session.ensure();
  await session.ensure();

  assert.equal(deps.opens.length, 1);
});

test("asking for audio later adds a track without reopening the camera", async () => {
  // Onboarding wants video only, the microphone has its own stage, with its
  // own prompt, later on. The contest room wants both. Merging the two into
  // one getUserMedia would move the microphone permission prompt forward.
  const deps = makeDeps();
  const session = createCameraSession(deps);

  await session.ensure();
  const stream = await session.ensure({ audio: true });

  assert.equal(deps.opens.length, 2);
  assert.ok(deps.opens[0].video, "the first open is the camera");
  assert.equal(deps.opens[0].audio, undefined, "the camera open must not ask for the microphone");
  assert.equal(deps.opens[1].audio, true, "the second open is the microphone alone");
  assert.equal(stream.tracks.length, 2);
  assert.equal(deps.tracks.video.length, 1, "the camera was not reopened");
});

test("concurrent callers share the video open in either order", async () => {
  for (const audioFirst of [false, true]) {
    const { deps, grants } = controlledDeps();
    const session = createCameraSession(deps);
    const first = session.ensure({ audio: audioFirst });
    const second = session.ensure({ audio: !audioFirst });
    assert.equal(deps.opens.length, 1);
    assert.equal(deps.opens[0].audio, undefined);
    const video = makeTrack("video");
    grants[0].resolve(granted(video));
    await new Promise(setImmediate);
    assert.equal(deps.opens.length, 2, "only the audio caller requests a microphone");
    assert.equal(deps.opens[1].audio, true);
    const audio = makeTrack("audio");
    grants[1].resolve(granted(audio));
    const [one, two] = await Promise.all([first, second]);
    assert.deepEqual(one.tracks, audioFirst ? [video, audio] : [video]);
    assert.deepEqual(two.tracks, audioFirst ? [video] : [video, audio]);
    assert.equal(video.stopped, false);
  }
});

test("concurrent audio callers share one microphone open", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const video = makeTrack("video");

  const first = session.ensure({ audio: true });
  const second = session.ensure({ audio: true });
  grants[0].resolve(granted(video));
  await new Promise(setImmediate);
  assert.equal(deps.opens.length, 2);
  const audio = makeTrack("audio");
  grants[1].resolve(granted(audio));
  const streams = await Promise.all([first, second]);
  assert.deepEqual(
    streams.map((stream) => stream.tracks),
    [
      [video, audio],
      [video, audio],
    ]
  );
  assert.equal(deps.opens.length, 2);
});

test("a refused microphone does not cost the candidate their camera", async () => {
  // The microphone stage warns rather than blocks, so a denied prompt here
  // must leave the video stream intact.
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();

  deps.failWith = new Error("NotAllowedError");
  const stream = await session.ensure({ audio: true });

  assert.equal(stream.tracks.length, 1);
  assert.equal(session.status(), "live");
});

test("release before video grant stops old tracks without disturbing a new open", async () => {
  for (const oldFirst of [false, true]) {
    const { deps, grants } = controlledDeps();
    const session = createCameraSession(deps);
    const old = session.ensure();
    session.release();
    const next = session.ensure();
    assert.equal(deps.opens.length, 2);
    assert.equal(deps.deviceListeners.length, 1);
    const stale = makeTrack("video");
    const extra = makeTrack("audio");
    const fresh = makeTrack("video");
    if (oldFirst) grants[0].resolve(granted(stale, extra));
    else grants[1].resolve(granted(fresh));
    if (oldFirst) grants[1].resolve(granted(fresh));
    else grants[0].resolve(granted(stale, extra));
    await assert.rejects(old, /released/);
    assert.deepEqual((await next).tracks, [fresh]);
    assert.equal(stale.stopped, true);
    assert.equal(extra.stopped, true);
    assert.equal(fresh.stopped, false);
    assert.deepEqual(session.current().tracks, [fresh]);
    session.release();
    assert.equal(deps.deviceListeners.length, 0);
  }
});

test("release before audio grant stops it without affecting a new generation", async () => {
  for (const oldFirst of [false, true]) {
    const { deps, grants } = controlledDeps();
    const session = createCameraSession(deps);
    const first = session.ensure({ audio: true });
    const oldVideo = makeTrack("video");
    grants[0].resolve(granted(oldVideo));
    await new Promise(setImmediate);
    session.release();
    const next = session.ensure({ audio: true });
    const newVideo = makeTrack("video");
    grants[2].resolve(granted(newVideo));
    await new Promise(setImmediate);
    const oldAudio = makeTrack("audio");
    const newAudio = makeTrack("audio");
    if (oldFirst) grants[1].resolve(granted(oldAudio));
    else grants[3].resolve(granted(newAudio));
    if (oldFirst) grants[3].resolve(granted(newAudio));
    else grants[1].resolve(granted(oldAudio));
    await assert.rejects(first, /released/);
    assert.deepEqual((await next).tracks, [newVideo, newAudio]);
    assert.equal(oldVideo.stopped, true);
    assert.equal(oldAudio.stopped, true);
    assert.equal(newAudio.stopped, false);
  }
});

test("failed opens can be retried, including advisory audio", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const first = session.ensure();
  const second = session.ensure();
  grants[0].reject(new Error("NotReadableError"));
  await assert.rejects(first, /NotReadableError/);
  await assert.rejects(second, /NotReadableError/);
  const retry = session.ensure({ audio: true });
  const video = makeTrack("video");
  grants[1].resolve(granted(video));
  await new Promise(setImmediate);
  grants[2].reject(new Error("NotAllowedError"));
  assert.deepEqual((await retry).tracks, [video]);
  const audioRetry = session.ensure({ audio: true });
  const audio = makeTrack("audio");
  grants[3].resolve(granted(audio));
  assert.deepEqual((await audioRetry).tracks, [video, audio]);
  assert.equal(deps.opens.length, 4);
});

test("missing tracks and unexpected tracks are stopped", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const first = session.ensure();
  const unexpected = makeTrack("audio");
  grants[0].resolve(granted(unexpected));
  await assert.rejects(first, /without a video track/);
  assert.equal(unexpected.stopped, true);
  const retry = session.ensure({ audio: true });
  const video = makeTrack("video");
  const extra = makeTrack("video");
  grants[1].resolve(granted(video, extra));
  await new Promise(setImmediate);
  const wrong = makeTrack("video");
  grants[2].resolve(granted(wrong));
  assert.deepEqual((await retry).tracks, [video]);
  assert.equal(extra.stopped, true);
  assert.equal(wrong.stopped, true);
});

test("an unplugged camera is reported as lost", async () => {
  // Nothing handled `ended` before, so a webcam pulled out mid-scan left the
  // candidate staring at a preview that would never produce another frame.
  const deps = makeDeps();
  const session = createCameraSession(deps);
  const seen = [];
  session.subscribe((s) => seen.push(s));

  await session.ensure();
  deps.tracks.video[0].end();

  assert.deepEqual(seen, ["live", "lost"]);
  assert.equal(session.status(), "lost");
});

test("a lost camera reports no current stream", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();
  assert.notEqual(session.current(), null);

  deps.tracks.video[0].end();
  assert.equal(session.current(), null);
});

test("ensure() reopens the device after a loss", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();
  deps.tracks.video[0].end();

  await session.ensure();

  assert.equal(deps.tracks.video.length, 2);
  assert.equal(session.status(), "live");
});

test("a device list change notices a track that died quietly", async () => {
  // A track can stay nominally "live" while its device is gone, so the
  // devicechange event is the more reliable signal of the two.
  const deps = makeDeps();
  const session = createCameraSession(deps);
  const seen = [];
  session.subscribe((s) => seen.push(s));
  await session.ensure();

  deps.tracks.video[0].readyState = "ended"; // died without firing `ended`
  deps.fireDeviceChange();

  assert.equal(session.status(), "lost");
  assert.deepEqual(seen, ["live", "lost"]);
});

test("current() never triggers a permission prompt", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);

  assert.equal(session.current(), null);
  assert.equal(deps.opens.length, 0);
});

test("release stops every track and detaches the device listener", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure({ audio: true });

  session.release();

  assert.equal(deps.tracks.video[0].stopped, true);
  assert.equal(deps.tracks.audio[0].stopped, true);
  assert.equal(session.status(), "idle");
  assert.equal(session.current(), null);
});

test("a throwing subscriber does not stop the others hearing about a loss", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  session.subscribe(() => {
    throw new Error("badly behaved panel");
  });
  const seen = [];
  session.subscribe((s) => seen.push(s));

  await session.ensure();
  deps.tracks.video[0].end();

  assert.deepEqual(seen, ["live", "lost"]);
});

test("unsubscribing stops delivery", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  const seen = [];
  const off = session.subscribe((s) => seen.push(s));

  await session.ensure();
  off();
  deps.tracks.video[0].end();

  assert.deepEqual(seen, ["live"]);
});

test("with no mediaDevices at all, ensure fails rather than hanging", async () => {
  const session = createCameraSession({ mediaDevices: null, createStream: (t) => ({ tracks: t }) });
  await assert.rejects(() => session.ensure(), /not available/i);
});

// ── #113: replug, and a camera that stops delivering ──────────────────────

test("a muted track is not a working camera", () => {
  // `readyState` alone said yes to this, which is the whole bug: the device
  // was claimed by another application and every check agreed it was fine.
  assert.equal(isTrackUsable({ readyState: "live", muted: true }), true);
  assert.equal(isTrackDelivering({ readyState: "live", muted: true }), false);
  assert.equal(isTrackDelivering({ readyState: "live", muted: false }), true);
  assert.equal(isTrackDelivering({ readyState: "ended", muted: false }), false);
  assert.equal(isTrackDelivering(undefined), false);
});

test("muting the camera is announced as a loss, and unmuting as a recovery", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  const seen = [];
  session.subscribe((status) => seen.push(status));

  await session.ensure();
  assert.equal(session.status(), "live");

  deps.tracks.video[0].mute();
  assert.equal(session.status(), "lost", "a frozen picture is not a healthy camera");
  assert.equal(session.current(), null, "nothing should be handed out while muted");

  deps.tracks.video[0].unmute();
  assert.equal(session.status(), "live");
  assert.deepEqual(seen, ["live", "lost", "live"]);
});

test("replugging the camera brings monitoring back without a reload", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();

  // Unplugged. The track ends and is cleared, which is what left the old
  // `reassess` with nothing to look at.
  deps.tracks.video[0].end();
  assert.equal(session.status(), "lost");

  // Plugged back in: the device list changes.
  deps.fireDeviceChange();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(session.status(), "live", "the camera came back on its own");
  assert.equal(deps.opens.length, 2, "exactly one reopen, not a storm");
});

test("a device change while the camera is still absent leaves it lost", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();
  deps.tracks.video[0].end();

  deps.failWith = new Error("NotFoundError");
  deps.fireDeviceChange();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(session.status(), "lost", "a failed reopen changes nothing");
});

test(
  "a hung camera open expires, can be retried, and stops a late grant",
  { timeout: 500 },
  async () => {
    const { deps, grants } = controlledDeps();
    deps.requestTimeoutMs = 10;
    const session = createCameraSession(deps);
    const first = session.ensure();
    const shared = session.ensure();
    await Promise.all([
      assert.rejects(first, /Camera request timed out/),
      assert.rejects(shared, /Camera request timed out/),
    ]);
    const retry = session.ensure();
    assert.equal(deps.opens.length, 2);
    const fresh = makeTrack("video");
    grants[1].resolve(granted(fresh));
    assert.deepEqual((await retry).tracks, [fresh]);
    const stale = makeTrack("video");
    const extra = makeTrack("audio");
    grants[0].resolve(granted(stale, extra));
    await new Promise(setImmediate);
    assert.equal(stale.stopped, true);
    assert.equal(extra.stopped, true);
    assert.equal(fresh.stopped, false);
    assert.deepEqual(session.current().tracks, [fresh]);
  }
);

test("a hung advisory microphone expires without losing video; late audio is stopped", async () => {
  const { deps, grants } = controlledDeps();
  deps.requestTimeoutMs = 10;
  const session = createCameraSession(deps);
  const open = session.ensure({ audio: true });
  const video = makeTrack("video");
  grants[0].resolve(granted(video));
  assert.deepEqual((await open).tracks, [video]);
  const audio = makeTrack("audio");
  grants[1].resolve(granted(audio));
  await new Promise(setImmediate);
  assert.equal(audio.stopped, true);
  assert.equal(video.stopped, false);
  assert.equal(session.status(), "live");
});

import {
  startCameraPreview,
  waitForVideoReady,
  withCameraTimeout,
  CameraTimeoutError,
} from "./camera-readiness.ts";
import "./fake-media-stream.mjs";

function fakeVideo() {
  const handlers = new Map();
  return {
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    srcObject: null,
    play: () => new Promise(() => {}),
    addEventListener(event, callback) {
      const listeners = handlers.get(event) ?? new Set();
      listeners.add(callback);
      handlers.set(event, listeners);
    },
    removeEventListener(event, callback) {
      handlers.get(event)?.delete(callback);
    },
    fire(event) {
      for (const callback of handlers.get(event) ?? []) callback();
    },
    listenerCount() {
      // Without the one that keeps a preview playing (see `camera-preview.ts`).
      return [...handlers].reduce(
        (count, [event, listeners]) => count + (event === "pause" ? 0 : listeners.size),
        0
      );
    },
  };
}

test("preview deadline runs even when WebKit play never settles", async () => {
  const video = fakeVideo();
  const stream = granted(makeTrack("video"));
  await assert.rejects(startCameraPreview(video, stream, 10), /Camera preview timed out/);
  assert.deepEqual(video.srcObject.getTracks(), stream.getVideoTracks());
  assert.equal(video.muted, true);
  assert.equal(video.playsInline, true);
  assert.equal(video.listenerCount(), 0, "timeout removes all readiness listeners");
});

test("readiness events alone cannot pass a zero-dimension or undecodable preview", async () => {
  const video = fakeVideo();
  const ready = waitForVideoReady(video, 10);
  video.readyState = 2;
  video.videoWidth = 640;
  video.fire("canplay");
  video.fire("loadeddata");
  await assert.rejects(ready, /preview timed out/);
  assert.equal(video.listenerCount(), 0);
});

test("a real frame completes preview despite a pending play promise", async () => {
  const video = fakeVideo();
  const ready = startCameraPreview(video, granted(makeTrack("video")), 100);
  video.readyState = 2;
  video.videoWidth = 640;
  video.videoHeight = 480;
  video.fire("playing");
  await ready;
  assert.equal(video.listenerCount(), 0);
});

test("dimensions updated without an event are still observed at the deadline", async () => {
  const video = fakeVideo();
  video.play = () => Promise.reject(new Error("play rejected before metadata"));
  const ready = startCameraPreview(video, granted(makeTrack("video")), 10);
  video.readyState = 2;
  video.videoWidth = 640;
  video.videoHeight = 480;
  await ready;
  assert.equal(video.listenerCount(), 0);
});

test("a timed-out detector load disposes its eventual model exactly once", async () => {
  const load = deferred();
  let disposed = 0;
  await assert.rejects(
    withCameraTimeout(load.promise, 10, "Face detector startup timed out", (late) =>
      late.dispose()
    ),
    CameraTimeoutError
  );
  load.resolve({
    dispose: () => {
      disposed++;
    },
  });
  await new Promise(setImmediate);
  assert.equal(disposed, 1);
});

test("inference that never settles fails within its deadline", async () => {
  await assert.rejects(
    withCameraTimeout(new Promise(() => {}), 10, "Face detector inference timed out"),
    /inference timed out/
  );
});

test("original permission errors survive the deadline wrapper", async () => {
  const denied = new Error("NotAllowedError");
  await assert.rejects(
    withCameraTimeout(Promise.reject(denied), 10, "timeout"),
    (error) => error === denied
  );
});

test("preferred camera uses exact constraints and survives session recreation", async () => {
  let saved = null;
  const store = {
    read: () => saved,
    write: (value) => {
      saved = value;
    },
  };
  const deps = makeDeps();
  deps.preferenceStore = store;
  const first = createCameraSession(deps);
  await first.setPreferredVideoDevice("camera-b");
  assert.deepEqual(deps.opens[0].video.deviceId, { exact: "camera-b" });
  assert.equal(first.preferredVideoDevice(), "camera-b");

  const nextDeps = makeDeps();
  nextDeps.preferenceStore = store;
  const next = createCameraSession(nextDeps);
  await next.ensure();
  assert.deepEqual(nextDeps.opens[0].video.deviceId, { exact: "camera-b" });
});

test("switching video preserves audio and same-id selection forces recovery", async () => {
  const deps = makeDeps();
  deps.preferenceStore = { read: () => null, write() {} };
  const session = createCameraSession(deps);
  await session.ensure({ audio: true });
  const originalVideo = deps.tracks.video[0];
  const audio = deps.tracks.audio[0];

  let stream = await session.setPreferredVideoDevice("camera-b");
  assert.equal(originalVideo.stopped, true);
  assert.equal(audio.stopped, false);
  assert.deepEqual(stream.tracks, [deps.tracks.video[1], audio]);

  const selected = deps.tracks.video[1];
  stream = await session.setPreferredVideoDevice("camera-b");
  assert.equal(selected.stopped, true, "same-id selection is an explicit recovery restart");
  assert.deepEqual(stream.tracks, [deps.tracks.video[2], audio]);
});

test("failed exact selection preserves the working camera and preference", async () => {
  const deps = makeDeps();
  const writes = [];
  deps.preferenceStore = { read: () => "camera-a", write: (value) => writes.push(value) };
  const session = createCameraSession(deps);
  await session.ensure();
  const original = deps.tracks.video[0];
  deps.failWith = Object.assign(new Error("selected camera missing"), { name: "NotFoundError" });

  await assert.rejects(session.setPreferredVideoDevice("stale-id"), /selected camera missing/);
  assert.equal(session.preferredVideoDevice(), "camera-a");
  assert.equal(session.status(), "live");
  assert.equal(original.stopped, false);
  assert.deepEqual(writes, []);
  assert.deepEqual(deps.opens.at(-1).video.deviceId, { exact: "stale-id" });
});

test("preference write failure discards the replacement and preserves the working camera", async () => {
  const deps = makeDeps();
  deps.preferenceStore = {
    read: () => "camera-a",
    write() {
      throw new Error("storage full");
    },
  };
  const session = createCameraSession(deps);
  await session.ensure();
  const original = deps.tracks.video[0];

  await assert.rejects(session.setPreferredVideoDevice("camera-b"), /storage full/);
  assert.equal(session.preferredVideoDevice(), "camera-a");
  assert.equal(session.status(), "live");
  assert.equal(original.stopped, false);
  assert.equal(deps.tracks.video[1].stopped, true);
});

test("a stale failed selection cannot overwrite a newer live selection", async () => {
  const { deps, grants } = controlledDeps();
  deps.preferenceStore = { read: () => "camera-a", write() {} };
  const session = createCameraSession(deps);
  const initial = session.ensure();
  grants[0].resolve(granted(makeTrack("video")));
  await initial;

  const older = session.setPreferredVideoDevice("camera-b");
  const newer = session.setPreferredVideoDevice("camera-c");
  const newestTrack = makeTrack("video");
  grants[2].resolve(granted(newestTrack));
  await newer;
  grants[1].resolve(granted(makeTrack("video")));
  await assert.rejects(older, /selection changed/);

  assert.equal(session.status(), "live");
  assert.equal(session.current().tracks[0], newestTrack);
  assert.equal(session.preferredVideoDevice(), "camera-c");
});

test("conditional video release cannot stop a newer owner and preserves audio", async () => {
  const deps = makeDeps();
  deps.preferenceStore = { read: () => null, write() {} };
  deps.createStream = (tracks) => ({
    tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  });
  const session = createCameraSession(deps);
  const old = await session.ensure({ audio: true });
  const fresh = await session.setPreferredVideoDevice("camera-b");
  session.releaseVideo(old);
  assert.equal(session.status(), "live");
  assert.equal(deps.tracks.video[1].stopped, false);

  session.releaseVideo(fresh);
  assert.equal(session.status(), "lost");
  assert.equal(deps.tracks.video[1].stopped, true);
  assert.equal(deps.tracks.audio[0].stopped, false);
});

test("releaseVideo disables devicechange recovery until an explicit ensure", async () => {
  const deps = makeDeps();
  deps.preferenceStore = { read: () => null, write() {} };
  const session = createCameraSession(deps);
  await session.ensure();
  session.releaseVideo();
  deps.fireDeviceChange();
  await new Promise(setImmediate);
  assert.equal(deps.opens.length, 1, "leaving Settings must not reopen the camera");

  await session.ensure();
  assert.equal(deps.opens.length, 2);
});

test("selection-only ownership attaches replug recovery for the exact device", async () => {
  const deps = makeDeps();
  deps.preferenceStore = { read: () => null, write() {} };
  const session = createCameraSession(deps);
  await session.setPreferredVideoDevice("camera-b");
  deps.tracks.video[0].end();
  deps.fireDeviceChange();
  await new Promise(setImmediate);
  assert.equal(deps.opens.length, 2);
  assert.deepEqual(deps.opens[1].video.deviceId, { exact: "camera-b" });
});

test("ensure waiting on audio rejects when video selection changes", async () => {
  const { deps, grants } = controlledDeps();
  deps.preferenceStore = { read: () => null, write() {} };
  const session = createCameraSession(deps);
  const waiting = session.ensure({ audio: true });
  const oldVideo = makeTrack("video");
  grants[0].resolve(granted(oldVideo));
  await new Promise(setImmediate);
  const switched = session.setPreferredVideoDevice("camera-b");
  const freshVideo = makeTrack("video");
  grants[2].resolve(granted(freshVideo));
  grants[1].resolve(granted(makeTrack("audio")));
  await assert.rejects(waiting, /selection changed/);
  assert.deepEqual((await switched).tracks[0], freshVideo);
});

test("contest preview release retains exact-camera hotplug recovery after exhausted retries", async () => {
  const deps = makeDeps();
  deps.preferenceStore = { read: () => "camera-b", write() {} };
  deps.createStream = (tracks) => ({
    tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  });
  const session = createCameraSession(deps);
  const stream = await session.ensure({ audio: true });
  session.releaseVideo(stream, { preserveRecovery: true });
  deps.failWith = new Error("NotFoundError");
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(session.ensure());
  const before = deps.opens.length;
  deps.failWith = null;
  deps.fireDeviceChange();
  await new Promise(setImmediate);
  assert.equal(deps.opens.length, before + 1);
  assert.deepEqual(deps.opens.at(-1).video.deviceId, { exact: "camera-b" });
  assert.equal(session.status(), "live");
  assert.equal(deps.tracks.audio[0].stopped, false);
  session.release();
  deps.fireDeviceChange();
  await new Promise(setImmediate);
  assert.equal(deps.opens.length, before + 1, "exam exit must still stop recovery");
});

for (const staleFirst of [true, false]) {
  test(`selection owns recovery when ${staleFirst ? "old recovery" : "selection"} resolves first`, async () => {
    const { deps, grants } = controlledDeps();
    const session = createCameraSession(deps);
    const recovery = session.ensure();
    const rejectedRecovery = assert.rejects(recovery, /selection changed/);
    const selection = session.setPreferredVideoDevice("camera-b");
    const ensure = session.ensure();
    assert.equal(deps.opens.length, 2, "ensure shares the pending selection");
    assert.deepEqual(deps.opens[1].video.deviceId, { exact: "camera-b" });
    const stale = makeTrack("video");
    const chosen = makeTrack("video");
    if (staleFirst) {
      grants[0].resolve(granted(stale));
      await rejectedRecovery;
      grants[1].resolve(granted(chosen));
    } else {
      grants[1].resolve(granted(chosen));
      await selection;
      grants[0].resolve(granted(stale));
    }
    await rejectedRecovery;
    assert.deepEqual((await selection).tracks, [chosen]);
    assert.deepEqual((await ensure).tracks, [chosen]);
    assert.equal(stale.stopped, true);
    assert.equal(session.preferredVideoDevice(), "camera-b");
    session.release();
    assert.equal(chosen.stopped, true, "release owns and stops the selected handle");
  });
}

test("ensure shares a first selection without opening the default camera", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const selection = session.setPreferredVideoDevice("camera-b");
  const ensure = session.ensure();
  assert.equal(deps.opens.length, 1);
  const chosen = makeTrack("video");
  grants[0].resolve(granted(chosen));
  await selection;
  assert.deepEqual((await ensure).tracks, [chosen]);
  session.release();
  assert.equal(chosen.stopped, true);
});

test("failed selection rejects waiting ensure and permits one explicit retry", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const selection = session.setPreferredVideoDevice("camera-b");
  const ensure = session.ensure();
  const denied = new Error("NotAllowedError");
  const rejected = Promise.all([
    assert.rejects(selection, (error) => error === denied),
    assert.rejects(ensure, (error) => error === denied),
  ]);
  grants[0].reject(denied);
  await rejected;
  const retry = session.ensure();
  assert.equal(deps.opens.length, 2);
  const fresh = makeTrack("video");
  grants[1].resolve(granted(fresh));
  assert.deepEqual((await retry).tracks, [fresh]);
});

for (const release of ["release", "releaseVideo"]) {
  test(`${release} cancels selection and its waiting ensure without a late leak`, async () => {
    const { deps, grants } = controlledDeps();
    const session = createCameraSession(deps);
    const selection = session.setPreferredVideoDevice("camera-b");
    const ensure = session.ensure();
    const rejected = Promise.all([
      assert.rejects(selection, /selection changed/),
      assert.rejects(ensure, /released|selection changed/),
    ]);
    session[release]();
    const late = makeTrack("video");
    grants[0].resolve(granted(late));
    await rejected;
    assert.equal(late.stopped, true);
    assert.equal(session.current(), null);
    assert.equal(session.status(), release === "release" ? "idle" : "lost");
  });
}

// Microphone lifecycle. The camera had ended/devicechange recovery; the
// microphone had neither, so an unplugged headset stayed gone until a reload.

const flush = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};
/** Fake clock for the reopen cooldown; microtasks still run for real. */
function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await flush();
  };
}
const audioOpens = (deps) => deps.opens.filter((c) => c.audio).length;

async function withAudio() {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  const heard = [];
  session.subscribeAudio((track) => heard.push(track));
  await session.ensure({ audio: true });
  return { deps, session, heard };
}

test("an ended microphone track is announced as lost and is not handed out again", async () => {
  const { deps, session, heard } = await withAudio();
  const mic = deps.tracks.audio[0];
  assert.deepEqual(heard, [mic], "adoption is announced");
  mic.end();
  assert.deepEqual(heard, [mic, null]);
  assert.deepEqual(session.current().tracks, [deps.tracks.video[0]]);
});

test("a device change reopens a lost microphone while the camera stays untouched", async () => {
  const { deps, session, heard } = await withAudio();
  deps.tracks.audio[0].end();
  deps.fireDeviceChange();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deps.opens.length, 3, "one microphone reopen");
  assert.deepEqual(deps.opens[2], { audio: true }, "the camera is not reopened");
  assert.equal(deps.tracks.video.length, 1);
  assert.equal(deps.tracks.video[0].stopped, false);
  assert.equal(heard.at(-1), deps.tracks.audio[1]);
  assert.deepEqual(session.current().tracks, [deps.tracks.video[0], deps.tracks.audio[1]]);
});

test("a device change never opens a microphone that was not opened before", async () => {
  const deps = makeDeps();
  const session = createCameraSession(deps);
  await session.ensure();
  deps.fireDeviceChange();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(deps.opens.length, 1, "no microphone prompt out of nowhere");
});

test("a healthy microphone is left alone on device changes, and bursts share one reopen", async (t) => {
  const advance = clock(t);
  const { deps } = await withAudio();
  deps.fireDeviceChange();
  await flush();
  assert.equal(deps.opens.length, 2);
  deps.tracks.audio[0].end();
  for (let i = 0; i < 5; i++) deps.fireDeviceChange();
  await flush();
  assert.equal(deps.opens.length, 3);
  await advance(10_000);
  assert.equal(deps.opens.length, 3, "recovered: the remembered change has nothing left to do");
});

test("a failed microphone reopen is quiet and the next device change tries again", async (t) => {
  const advance = clock(t);
  const { deps, session, heard } = await withAudio();
  deps.tracks.audio[0].end();
  deps.failWith = new DOMException("gone", "NotFoundError");
  deps.fireDeviceChange();
  await flush();
  assert.equal(heard.at(-1), null);
  assert.equal(await session.reopenAudio(), null, "an explicit retry reports the failure as null");
  deps.failWith = null;
  await advance(2000);
  deps.fireDeviceChange();
  await flush();
  assert.equal(heard.at(-1), deps.tracks.audio.at(-1));
  assert.equal(heard.at(-1).readyState, "live");
});

test("reopenAudio returns the live track without another open, and never touches video", async () => {
  const { deps, session } = await withAudio();
  assert.equal(await session.reopenAudio(), deps.tracks.audio[0]);
  assert.equal(deps.opens.length, 2);
  deps.tracks.audio[0].end();
  const next = await session.reopenAudio();
  assert.equal(next, deps.tracks.audio[1]);
  assert.deepEqual(deps.opens[2], { audio: true });
});

test("release during a microphone reopen stops the late track and announces nothing", async () => {
  const { deps, grants } = controlledDeps();
  const session = createCameraSession(deps);
  const first = session.ensure({ audio: true });
  grants[0].resolve(granted(makeTrack("video")));
  await new Promise((r) => setTimeout(r, 0));
  const mic = makeTrack("audio");
  grants[1].resolve(granted(mic));
  await first;
  const heard = [];
  session.subscribeAudio((track) => heard.push(track));
  mic.end();
  const reopen = session.reopenAudio();
  session.release();
  const late = makeTrack("audio");
  grants[2].resolve(granted(late));
  assert.equal(await reopen, null);
  assert.equal(late.stopped, true);
  assert.deepEqual(heard, [null]);
  mic.end();
  assert.deepEqual(heard, [null], "a released track's events are ignored");
});

// Reopen pacing. Opening a Bluetooth headset can itself change the device
// list, so "one attempt per device change" alone is a loop.

/** A session whose microphone is gone and whose audio opens fail. */
async function lostAudio(t) {
  const advance = clock(t);
  const ctx = await withAudio();
  ctx.deps.tracks.audio[0].end();
  const open = ctx.deps.mediaDevices.getUserMedia;
  ctx.failing = true;
  ctx.onAudioOpen = () => {};
  ctx.deps.mediaDevices.getUserMedia = async (constraints) => {
    if (!constraints.audio || !ctx.failing) return open(constraints);
    ctx.deps.opens.push(constraints);
    ctx.onAudioOpen();
    throw new DOMException("gone", "NotFoundError");
  };
  return { ...ctx, ctx, advance, base: audioOpens(ctx.deps) };
}

test("device changes inside the cooldown share one later attempt", async (t) => {
  const { deps, ctx, advance, base, heard } = await lostAudio(t);
  for (let i = 0; i < 10; i++) {
    deps.fireDeviceChange();
    await advance(100);
  }
  assert.equal(audioOpens(deps) - base, 1, "at most one attempt per two seconds");
  ctx.failing = false;
  await advance(1000);
  assert.equal(audioOpens(deps) - base, 2, "the latest change still gets its attempt");
  assert.equal(heard.at(-1), deps.tracks.audio.at(-1));
  assert.equal(heard.at(-1).readyState, "live");
  await advance(60_000);
  assert.equal(audioOpens(deps) - base, 2, "and then it stops");
});

test("an attempt that itself changes the device list cannot loop without bound", async (t) => {
  const { deps, ctx, advance, base, heard } = await lostAudio(t);
  ctx.onAudioOpen = () => deps.fireDeviceChange();
  deps.fireDeviceChange();
  for (let i = 0; i < 240; i++) await advance(500);
  const attempts = audioOpens(deps) - base;
  assert.ok(attempts >= 2, "it does retry");
  assert.ok(attempts <= 5, `bounded, got ${attempts}`);
  // Quiet since then: a real replug is a fresh start, not part of the storm.
  ctx.failing = false;
  deps.fireDeviceChange();
  await flush();
  assert.equal(audioOpens(deps) - base, attempts + 1);
  assert.equal(heard.at(-1).readyState, "live");
  assert.equal(deps.tracks.video.length, 1, "the camera was never reopened");
});

test("a device change that arrives just before the track ends still gets its reopen", async (t) => {
  const advance = clock(t);
  const { deps, heard } = await withAudio();
  const mic = deps.tracks.audio[0];
  deps.fireDeviceChange();
  await advance(300);
  assert.equal(deps.opens.length, 2, "the track still looked live");
  mic.end();
  await flush();
  assert.equal(deps.opens.length, 3);
  assert.deepEqual(heard, [mic, null, deps.tracks.audio[1]], "lost is announced before the return");
});

test("a track that ends with no recent device change waits for one", async (t) => {
  const advance = clock(t);
  const { deps } = await withAudio();
  deps.fireDeviceChange();
  await advance(5000);
  deps.tracks.audio[0].end();
  await advance(10_000);
  assert.equal(deps.opens.length, 2);
});

test("release cancels a remembered reopen", async (t) => {
  const { deps, session, advance, base } = await lostAudio(t);
  deps.fireDeviceChange();
  await advance(100);
  deps.fireDeviceChange();
  session.release();
  await advance(60_000);
  assert.equal(audioOpens(deps) - base, 1);
});

// A webcam in another USB port can have another id. The one chosen in the list
// is then gone for good, although it is connected.
const LOGI = "USB Webcam (046d:0825)";
function computer(cameras, choice) {
  let listed = cameras;
  let onchange = () => {};
  const w = { asked: [], open: null, tracks: [], errors: {}, choice, hidden: false, name: null };
  const cam = (id) => listed.find((one) => one.id === id);
  w.plug = (next) => {
    listed = next;
    const lost = w.open?.readyState === "live" && !cam(w.open.id);
    if (lost) w.open.end();
    onchange();
  };
  w.mediaDevices = {
    addEventListener: (_, fn) => (onchange = fn),
    removeEventListener() {},
    enumerateDevices: async () =>
      (w.hidden ? listed.slice(0, 1) : listed).map(({ id, label }) => ({
        kind: "videoinput",
        deviceId: w.hidden ? "" : id,
        label: w.hidden ? "" : label,
      })),
    async getUserMedia({ video }) {
      const want = video.deviceId?.exact;
      w.asked.push(want ?? "any");
      const found = want ? cam(want) : listed[0];
      const fail = (name) => Object.assign(new Error(name), { name });
      if (!found) throw fail(listed.length ? "OverconstrainedError" : "NotFoundError");
      if (w.errors[found.id]) throw fail(w.errors[found.id]);
      w.hidden = false;
      const track = Object.assign(makeTrack("video"), {
        id: found.id,
        label: found.label,
        getSettings: () => (w.nameless ? {} : { deviceId: found.id }),
      });
      w.tracks.push((w.open = track));
      return granted(track);
    },
  };
  w.session = createCameraSession({
    mediaDevices: w.mediaDevices,
    createStream: (tracks) => ({ tracks }),
    preferenceStore: {
      read: () => w.choice,
      readName: () => w.name,
      write: (id, name = null) => Object.assign(w, { choice: id, name }),
    },
  });
  w.now = () => w.session.current()?.tracks[0].id ?? null;
  w.live = () => w.tracks.filter((track) => track.readyState === "live").length;
  return w;
}
const PORT1 = { id: "port-1", label: LOGI };
const PORT2 = { id: "port-2", label: LOGI };
const BUILT_IN = { id: "built-in", label: "Integrated Camera" };
const settled = async () => {
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
};
const mockTime = (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let passed = 0;
  t.mock.method(performance, "now", () => passed);
  return (ms) => {
    passed += ms;
    t.mock.timers.tick(ms);
  };
};

for (const choice of [null, "port-1"])
  test(`a webcam ${choice ? "chosen in the list" : "never chosen"} comes back from another port`, async () => {
    const w = computer([PORT1], choice);
    await w.session.ensure();
    w.plug([]);
    await settled();
    assert.equal(w.session.status(), "lost");
    w.plug([PORT2]);
    await settled();
    assert.equal(w.now(), "port-2");
    assert.equal(w.session.status(), "live");
    assert.equal(w.choice, choice, "the choice stays");
  });

test("the webcam with the same name comes before every other", async () => {
  const w = computer([BUILT_IN, PORT1], "port-1");
  await w.session.ensure();
  w.plug([BUILT_IN, PORT2]);
  await settled();
  assert.equal(w.now(), "port-2");
  assert.equal(w.asked.includes("any"), false);
});

test("another webcam is taken only when the chosen one stays away for some seconds", async (t) => {
  const pass = mockTime(t);
  const w = computer([BUILT_IN, PORT1], "port-1");
  await w.session.ensure();
  // A loose cable: away and back.
  w.plug([BUILT_IN]);
  await settled();
  pass(2000);
  await settled();
  assert.equal(w.now(), null);
  w.plug([BUILT_IN, PORT1]);
  await settled();
  assert.equal(w.now(), "port-1");
  // Away for good.
  w.plug([BUILT_IN]);
  await settled();
  pass(3000);
  await settled();
  assert.equal(w.now(), "built-in");
  assert.deepEqual(w.session.standIn(), { id: "built-in", sameName: false });
});

/** The chosen webcam was pulled out, and the built-in camera stands in. */
async function pulledOut(t, more) {
  const pass = mockTime(t);
  const w = Object.assign(computer([BUILT_IN, PORT1], "port-1"), more);
  const ask = w.mediaDevices.getUserMedia;
  w.most = 0;
  w.mediaDevices.getUserMedia = async (constraints) => {
    const stream = await ask(constraints);
    w.most = Math.max(w.most, w.live());
    return stream;
  };
  await w.session.ensure();
  w.wait = async (ms) => {
    for (let left = ms; left > 0; left -= 500) {
      pass(Math.min(left, 500));
      await settled();
    }
  };
  w.out = async () => {
    w.plug([BUILT_IN]);
    await settled();
    await w.wait(3000);
    assert.equal(w.now(), "built-in");
  };
  await w.out();
  return w;
}

for (const [port, back] of [
  ["the same", PORT1],
  ["another", PORT2],
])
  test(`the chosen webcam is used again when it is back at ${port} port and stays`, async (t) => {
    const w = await pulledOut(t);
    const told = [];
    w.session.subscribe((status) => told.push(w.session.returning() ? "returning" : status));
    w.plug([BUILT_IN, back]);
    await settled();
    await w.wait(1500);
    assert.equal(w.now(), "built-in", "it may be a loose cable");
    await w.wait(1000);
    assert.equal(w.now(), back.id);
    assert.deepEqual(told, ["returning", "live"], "who shows the picture takes the new one");
    assert.deepEqual(
      w.session.standIn(),
      back === PORT1 ? null : { id: "port-2", sameName: true }
    );
    assert.equal(w.most, 1, "never two cameras at the same time");
    const asked = w.asked.length;
    w.plug([BUILT_IN, back]);
    await w.wait(120_000);
    assert.equal(w.asked.length, asked, "once for each return");
  });

test("a loose cable makes the picture jump less and less", async (t) => {
  const w = await pulledOut(t);
  // Back for a second only: nothing happens.
  w.plug([BUILT_IN, PORT1]);
  await w.wait(1000);
  await w.out();
  await w.wait(5000);
  assert.equal(w.asked.filter((id) => id === "any").length, 1);
  // Five times in a minute, seven seconds each time.
  let returns = 0;
  for (let i = 0; i < 5; i++) {
    w.plug([BUILT_IN, PORT1]);
    await w.wait(7000);
    if (w.now() === "port-1") returns++;
    await w.out();
    await w.wait(1500);
  }
  assert.equal(returns, 2);
  // And when it stays at last, it is used.
  w.plug([BUILT_IN, PORT1]);
  await w.wait(64_000);
  assert.equal(w.now(), "port-1");
  assert.equal(w.most, 1);
});

test("a chosen webcam that is back and does not open leaves the other one in use", async (t) => {
  const w = await pulledOut(t);
  w.errors["port-1"] = "NotReadableError";
  w.plug([BUILT_IN, PORT1]);
  await w.wait(3000);
  assert.equal(w.now(), "built-in");
  assert.equal(w.session.status(), "live");
  assert.equal(w.asked.filter((id) => id === "port-1").length, 4, "asked once more, not again");
  const asked = w.asked.length;
  w.plug([BUILT_IN, PORT1]);
  await w.wait(120_000);
  assert.equal(w.asked.length, asked);
  // Plugged in again, and now it works.
  delete w.errors["port-1"];
  w.plug([BUILT_IN]);
  await settled();
  w.plug([BUILT_IN, PORT1]);
  await w.wait(5000);
  assert.equal(w.now(), "port-1");
  assert.equal(w.most, 1);
});

test("the way back ends with the exam and with a new choice", async (t) => {
  for (const leave of ["release", "choose"]) {
    const w = await pulledOut(t);
    w.plug([BUILT_IN, PORT1]);
    await settled();
    if (leave === "release") w.session.release();
    else await w.session.setPreferredVideoDevice("built-in");
    const asked = w.asked.length;
    await w.wait(120_000);
    assert.equal(w.asked.length, asked, leave);
    t.mock.reset();
    t.mock.timers.reset();
  }
});

test("a way back that ends without a picture is a loss, and is told as one", async (t) => {
  const w = await pulledOut(t);
  const told = [];
  w.session.subscribe((status) => told.push(w.session.returning() ? "returning" : status));
  w.errors = { "port-1": "NotReadableError", "built-in": "NotReadableError" };
  w.plug([BUILT_IN, PORT1]);
  await w.wait(3000);
  assert.equal(w.now(), null);
  assert.deepEqual(told, ["returning", "lost"]);
  // Many cameras are paused for a moment when they open. One that stays so is told.
  for (const pause of [500, 60_000]) {
    const muted = await pulledOut(((t.mock.reset(), t.mock.timers.reset()), t));
    const heard = [];
    muted.session.subscribe((status) => heard.push(muted.session.returning() ? "way" : status));
    const ask = muted.mediaDevices.getUserMedia;
    muted.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await ask(constraints);
      stream.getVideoTracks()[0].muted = true;
      return stream;
    };
    muted.plug([BUILT_IN, PORT1]);
    await muted.wait(2000);
    await muted.wait(pause);
    if (pause === 500) muted.open.unmute();
    await muted.wait(5000);
    assert.deepEqual(heard, ["way", pause === 500 ? "live" : "lost"]);
  }
  // Leaving in the middle of it is neither.
  const left = await pulledOut(((t.mock.reset(), t.mock.timers.reset()), t));
  left.mediaDevices.getUserMedia = () => new Promise(() => {});
  left.plug([BUILT_IN, PORT1]);
  await left.wait(2500);
  assert.equal(left.session.returning(), true);
  left.session.release();
  assert.equal(left.session.returning(), false);
});

test("a late answer of the way back does not mark the camera the student picked", async (t) => {
  for (const twin of [false, true]) {
    const w = await pulledOut(t);
    const back = twin ? PORT2 : PORT1;
    const ask = w.mediaDevices.getUserMedia;
    const late = deferred();
    w.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await ask(constraints);
      if (constraints.video.deviceId?.exact === back.id) await late.promise;
      return stream;
    };
    w.plug([BUILT_IN, back]);
    await w.wait(2500);
    assert.equal(w.asked.at(-1), back.id, "the way back waits for its answer");
    await w.session.setPreferredVideoDevice("built-in");
    late.resolve();
    await settled();
    assert.equal(w.now(), "built-in");
    assert.equal(w.session.standIn(), null, "it is the chosen one now");
    assert.equal(w.live(), 1);
    t.mock.reset();
    t.mock.timers.reset();
  }
});

test("a picture that does not say its camera brings the chosen webcam back only once", async (t) => {
  for (const back of [PORT1, PORT2]) {
    const w = await pulledOut(t, { nameless: true });
    assert.deepEqual(w.session.standIn(), { id: null, sameName: false });
    w.plug([BUILT_IN, back]);
    await w.wait(3000);
    assert.equal(w.open.id, back.id);
    assert.deepEqual(
      w.session.standIn(),
      back === PORT1 ? null : { id: "port-2", sameName: true }
    );
    const asked = w.asked.length;
    for (let i = 0; i < 3; i++) {
      w.plug([BUILT_IN, back]);
      await w.wait(120_000);
    }
    assert.equal(w.asked.length, asked);
    t.mock.reset();
    t.mock.timers.reset();
  }
});

test("of several webcams with the name of the chosen one nobody knows the right one", async (t) => {
  const w = await pulledOut(t);
  w.plug([BUILT_IN, PORT2, { id: "port-3", label: LOGI }]);
  await w.wait(10_000);
  assert.equal(w.now(), "built-in");
});

test("the chosen webcam is used again when the other one gives no picture", async () => {
  const w = computer([BUILT_IN], "port-1");
  await w.session.ensure();
  assert.equal(w.now(), "built-in", "it was gone before the start: no waiting");
  w.open.mute();
  w.plug([BUILT_IN]);
  await settled();
  assert.equal(w.tracks.length, 1, "a paused camera is left alone while there is no chosen one");
  w.plug([BUILT_IN, PORT1]);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(w.now(), "port-1");
  assert.equal(w.live(), 1);
  assert.equal(w.session.status(), "live");
});

test("a chosen webcam that is there is never left: busy, slow, refused", async (t) => {
  for (const name of ["NotReadableError", "AbortError", "NotAllowedError", "OverconstrainedError"]) {
    const w = computer([BUILT_IN, PORT1], "port-1");
    w.errors["port-1"] = name;
    await assert.rejects(w.session.ensure(), { name });
    assert.deepEqual(new Set(w.asked), new Set(["port-1"]), name);
  }
  // Access refused says nothing about which cameras there are.
  const refused = computer([BUILT_IN], "port-1");
  refused.mediaDevices.getUserMedia = async () => {
    refused.asked.push("asked");
    throw Object.assign(new Error("no"), { name: "NotAllowedError" });
  };
  await assert.rejects(refused.session.ensure(), { name: "NotAllowedError" });
  assert.equal(refused.asked.length, 1, "nobody is asked twice for the access");
  const pass = mockTime(t);
  const slow = computer([BUILT_IN, PORT1], "port-1");
  slow.mediaDevices.getUserMedia = ({ video }) => {
    slow.asked.push(video.deviceId?.exact);
    return new Promise(() => {});
  };
  const opening = assert.rejects(slow.session.ensure(), /timed out/);
  pass(8000);
  await opening;
  assert.deepEqual(slow.asked, ["port-1"]);
});

test("without an answer from the list nothing else is opened", async () => {
  const w = computer([BUILT_IN], "port-1");
  w.mediaDevices.enumerateDevices = async () => Promise.reject(new Error("no list"));
  await assert.rejects(w.session.ensure(), { name: "OverconstrainedError" });
  assert.deepEqual(w.asked, ["port-1"]);
});

test("names that are hidden before the first picture do not hide the right webcam", async () => {
  const w = computer([BUILT_IN, PORT2], "port-1");
  w.name = LOGI;
  w.hidden = true;
  await w.session.ensure();
  assert.equal(w.now(), "port-2");
  assert.equal(w.live(), 1, "the one that was opened to learn the names is off");
});

test("the name of the chosen webcam is learned from its picture", async () => {
  const w = computer([BUILT_IN, PORT1], "port-1");
  await w.session.ensure();
  assert.deepEqual([w.choice, w.name], ["port-1", LOGI]);
  await w.session.setPreferredVideoDevice("built-in");
  assert.deepEqual([w.choice, w.name], ["built-in", "Integrated Camera"]);
});

test("the end of the exam and a new choice end the waiting for the chosen webcam", async (t) => {
  const pass = mockTime(t);
  for (const leave of ["release", "choose"]) {
    const w = computer([BUILT_IN, PORT1], "port-1");
    await w.session.ensure();
    w.plug([BUILT_IN]);
    await settled();
    if (leave === "release") w.session.release();
    else await w.session.setPreferredVideoDevice("built-in");
    const asked = w.asked.length;
    pass(10_000);
    await settled();
    assert.equal(w.asked.length, asked, leave);
    assert.equal(w.live(), leave === "release" ? 0 : 1);
  }
});

test("the list can change before the picture ends: the other webcam is used all the same", async (t) => {
  const pass = mockTime(t);
  const w = computer([BUILT_IN, PORT1], "port-1");
  await w.session.ensure();
  const [track] = w.tracks;
  const end = track.end.bind(track);
  track.end = () => {}; // Not yet.
  w.plug([BUILT_IN]);
  await settled();
  end();
  await settled();
  assert.equal(w.now(), null);
  pass(3000);
  await settled();
  assert.equal(w.now(), "built-in");
  assert.equal(w.session.status(), "live");
});
