import { roomSource } from "./room-source.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { eventClock, recordProctorSignal, setNativeStreamSession } from "./proctor-signal.ts";
import { createStaffEvents } from "../../../lib/staff-events.ts";

// Execute the actual owning effect so late-loader cleanup cannot drift from production.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { objectMonitorFailure } from "../../../lib/object-watch.ts";
import { ObjectMonitorLost } from "../../../lib/object-watch-client.ts";
import {
  createCameraRules,
  faceHidden,
  LOOK_AGAIN_MS,
  personWithin,
  QUICK_LOOK_MS,
} from "../../../lib/camera-rules.ts";
import { createDetectorHold } from "../../../lib/detector-hold.ts";
import { letGo } from "../../../lib/let-go.ts";
import { createPictureWatch } from "../../../lib/camera-frame-progress.ts";
import ts from "typescript";

const clientSource = roomSource();
const effectStart = clientSource.indexOf(
  "  useEffect(() => {",
  clientSource.indexOf("// ── Periodic presence verification")
);
const effectEnding = "  }, [cameraStream, contestId]);";
const effectEnd = clientSource.indexOf(effectEnding, effectStart);
assert.ok(effectStart >= 0 && effectEnd > effectStart);
const presenceEffect = ts.transpileModule(
  clientSource.slice(effectStart, effectEnd + effectEnding.length),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;
/** What the room itself holds its two detectors with, and lets them go with. */
const holdsStart = clientSource.indexOf("  const faceHoldRef = useRef");
const holdsEnd = clientSource.indexOf("  const dropDetectors", holdsStart);
assert.ok(holdsStart >= 0 && holdsEnd > holdsStart);
const holds = ts.transpileModule(
  `${clientSource.slice(holdsStart, holdsEnd)}\n({ faceHoldRef, phoneHoldRef });`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;
const flushPresence = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((done) => setImmediate(done));
};

let rooms = 0;
function mountPresenceEffect(
  pendingKind,
  sessionIdRef = { current: "synthetic-session" },
  more = {}
) {
  let resolveLoader, rejectLoader, cleanup, tick;
  let again = null;
  let taken;
  const pending = new Promise((resolve, reject) => {
    resolveLoader = resolve;
    rejectLoader = reject;
  });
  const calls = {
    faceLoads: 0,
    phoneLoads: 0,
    dispose: 0,
    close: 0,
    sample: 0,
    objectSample: 0,
    videos: 0,
    scheduled: 0,
    events: [],
    queued: [],
  };
  const face = {
    dispose() {
      calls.dispose++;
      if (world.failClose) throw Error("the face detector is broken");
    },
  };
  const object = {
    close() {
      calls.close++;
      if (world.failClose) throw Error("call_indirect to a null table entry");
    },
  };
  const world = {
    now: 1_800_000_000_000,
    // The recorder counts by session: each room here is a new one.
    session: `session-${++rooms}`,
    face: null,
    object: null,
    person: false,
    lookMs: 100,
    trackMuted: false,
    failFace: false,
    failObject: null,
    ...more,
  };
  const video = { play: async () => {}, srcObject: null, videoWidth: 128, videoHeight: 128 };
  const bridge = {
    core: {
      invoke: async (_command, event) => {
        calls.events.push(event);
      },
    },
  };
  const { faceHoldRef, phoneHoldRef } = vm.runInNewContext(holds, {
    useRef: (current) => ({ current }),
    createDetectorHold,
    letGo,
    loadPresenceDetector: () => (
      calls.faceLoads++,
      pendingKind === "presence" ? pending : Promise.resolve(face)
    ),
    loadBackgroundObjectDetector: () => (
      calls.phoneLoads++,
      pendingKind === "object" ? pending : Promise.resolve(object)
    ),
  });
  const start = () =>
    vm.runInNewContext(presenceEffect, {
      faceHoldRef,
      phoneHoldRef,
      useEffect(fn) {
        cleanup = fn();
      },
      cameraStream: { getVideoTracks: () => [{ muted: world.trackMuted }] },
      isTrackDelivering: (track) => track.muted !== true,
      isVideoRendering: () => true,
      createPictureWatch: () => createPictureWatch(() => world.now),
      eventClock: () => ({ ms: world.now, clock: "server" }),
      contestId: "synthetic",
      cameraEnabledRef: (world.cameraEnabledRef = { current: true }),
      document: {
        createElement(tag) {
          assert.equal(tag, "canvas", "the camera's video comes from takeCameraVideo");
          return {
            width: 640,
            height: 360,
            getContext: () => ({ drawImage() {} }),
            toDataURL: () => world.picture ?? null,
          };
        },
      },
      showCamera() {},
      objectMonitorFailure,
      takeCameraVideo() {
        calls.videos++;
        const pictures = () => (world.hangs ? 1 : (world.pictures = (world.pictures ?? 1) + 1));
        const getVideoPlaybackQuality = () => ({ totalVideoFrames: pictures() });
        return (taken = { ...video, readyState: 4, getVideoPlaybackQuality });
      },
      returnCameraVideo(video) {
        assert.equal(video, taken);
        calls.videos--;
      },
      PRESENCE_SAMPLE_MS: 5000,
      createCameraRules,
      faceHidden,
      personWithin,
      LOOK_AGAIN_MS,
      QUICK_LOOK_MS,
      setTimeout(fn, ms) {
        if (ms === LOOK_AGAIN_MS) {
          again = fn;
          return 2;
        }
        tick = fn;
        calls.scheduled++;
        return 1;
      },
      clearTimeout(id) {
        if (id === 2) again = null;
      },
      window: { __TAURI__: bridge },
      console: { info() {} },
      process: { env: { NODE_ENV: "production" } },
      sessionIdRef,
      sittingOverRef: { current: false },
      cameraSession: { returning: () => world.returning === true },
      standInRef: { current: { gone: () => world.standsIn === true } },
      // The real events over the real recorder: one record, by the native spool.
      staffEvents: (world.staff = createStaffEvents({
        now: () => ({ ms: world.now, clock: "server" }),
        ready: () => true,
        checks: { camera: 5_000, face: 5_000, phone: 5_000 },
        record: ({ sentence, ...event }) => {
          setNativeStreamSession(world.session);
          recordProctorSignal(
            { ...event, detail: sentence },
            {
              bridge,
              session: world.session,
              enqueue: (_session, queued) => calls.queued.push({ event: queued }),
            }
          );
        },
      })),
      setObjectHint: (label) => (calls.objectHint = label),
      setPresenceStatus: (status) => (calls.shown = status),
      setFramingHint() {},
      ObjectMonitorLost,
      samplePresence: async () => {
        calls.sample++;
        world.duringLook?.();
        if (world.failFace) throw Error("timed out");
        return world.face && { faces: 1, thumbnail: null, framing: "ok", status: world.face };
      },
      drawForObjects: () => true,
      sampleObjects: () => {
        calls.objectSample++;
        if (world.failObject) throw world.failObject;
        world.now += world.lookMs;
        const answer = { candidates: [], found: world.object, person: world.person };
        return world.answerLater?.(answer) ?? answer;
      },
    });
  start();
  return {
    newStream: () => (cleanup(), start()),
    calls,
    world,
    /** `count` ticks of the room, five seconds apart. */
    async run(count) {
      for (let i = 0; i < count; i++) {
        world.now += 5_000;
        tick();
        await flushPresence();
      }
    },
    /** The look that comes a second after a first suspicion, when one is planned. */
    async lookAgain() {
      const look = again;
      again = null;
      if (!look) return false;
      world.now += LOOK_AGAIN_MS;
      look();
      await flushPresence();
      return true;
    },
    /** What staff receive: kind, state, severity. */
    told: (kind) =>
      calls.events
        .filter((event) => !kind || event.kind === kind)
        .map(({ kind: name, payload }) => [name, payload.state, payload.severity]),
    tick: () => tick(),
    cleanup: () => (
      cleanup(),
      faceHoldRef.current.drop(),
      phoneHoldRef.current.drop(),
      flushPresence()
    ),
    resolve: () => resolveLoader(pendingKind === "presence" ? face : object),
    reject: () => rejectLoader(new Error("synthetic model load failure")),
  };
}

for (const kind of ["presence", "object"]) {
  test(`${kind} model resolving after cleanup is disposed once without further sampling`, async () => {
    const h = mountPresenceEffect(kind);
    h.tick();
    await flushPresence();
    await h.cleanup();
    const sampled = h.calls.sample;
    const objectSampled = h.calls.objectSample;
    const scheduled = h.calls.scheduled;
    h.resolve();
    await flushPresence();
    assert.equal(h.calls.dispose, 1);
    // The phone detector loads beside the face check, so it is there to close.
    assert.equal(h.calls.close, 1);
    assert.equal(h.calls.sample, sampled);
    assert.equal(h.calls.objectSample, objectSampled);
    assert.equal(h.calls.scheduled, scheduled);
  });
}

test("detectors that fail while they are closed do not take the exam page down", async () => {
  // Such an error would have no place to go: the screen it belongs to is gone.
  const h = mountPresenceEffect("", undefined, { failClose: true });
  h.tick();
  await flushPresence();
  await h.cleanup();
  await flushPresence();
  assert.deepEqual([h.calls.dispose, h.calls.close, h.calls.videos], [1, 1, 0]);
  assert.equal(h.calls.objectHint, null, "the rest of the clean-up is done too");
});

test("a slow look for phones does not hold up the face check", async () => {
  const h = mountPresenceEffect("object");
  h.tick();
  await flushPresence();
  assert.equal(h.calls.scheduled, 2, "the next face check is planned while the model loads");
  h.tick();
  await flushPresence();
  assert.equal(h.calls.sample, 2);
  h.resolve();
  await flushPresence();
  assert.equal(h.calls.objectSample, 1, "one look at once, not one for each check that passed");
  await h.cleanup();
});

test("a camera switched off while the detector loads is not looked at", async () => {
  const h = mountPresenceEffect("presence");
  h.tick();
  await flushPresence();
  h.world.cameraEnabledRef.current = false;
  h.resolve();
  await flushPresence();
  assert.equal(h.calls.sample, 0);
  await h.cleanup();
});

test("a camera switched off during a look: the look says nothing", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "face_missing" });
  h.world.duringLook = () => (h.world.cameraEnabledRef.current = false);
  await h.run(1);
  assert.equal(h.calls.sample, 1);
  assert.equal(h.calls.shown, undefined);
  await h.cleanup();
});

test("a camera switched off while the phone detector loads is not looked at", async () => {
  const h = mountPresenceEffect("object");
  h.tick();
  await flushPresence();
  h.world.cameraEnabledRef.current = false;
  h.resolve();
  await flushPresence();
  assert.equal(h.calls.objectSample, 0);
  await h.cleanup();
});

test("a camera switched off while the phone detector answers: no new picture is taken", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "face_missing", picture: "real" });
  await h.run(2);
  h.world.answerLater = (answer) =>
    new Promise((resolve) =>
      setImmediate(() => {
        h.world.cameraEnabledRef.current = false;
        resolve(answer);
      })
    );
  await h.run(1);
  await flushPresence();
  assert.equal(h.calls.sample, 3, "the third look would have been told, with a picture");
  assert.deepEqual(h.told("face_missing"), []);
  await h.cleanup();
});

test("the presence check gives the camera's video back", async () => {
  const h = mountPresenceEffect();
  assert.equal(h.calls.videos, 1);
  await h.cleanup();
  assert.equal(h.calls.videos, 0);
});

test("the reason phone detection is off is one short line", () => {
  assert.equal(objectMonitorFailure(new Error("first line\nat x")), "first line");
  assert.equal(objectMonitorFailure({}), "unknown error");
  assert.equal(objectMonitorFailure("x".repeat(500)).length, 200);
});

test("loaded models remain owned until normal effect cleanup", async () => {
  const h = mountPresenceEffect(null);
  h.tick();
  await flushPresence();
  assert.equal(h.calls.sample, 1);
  assert.equal(h.calls.objectSample, 1);
  assert.equal(h.calls.dispose, 0);
  assert.equal(h.calls.close, 0);
  await h.cleanup();
  assert.equal(h.calls.dispose, 1);
  assert.equal(h.calls.close, 1);
});

for (const kind of ["presence", "object"]) {
  test(`${kind} late rejection after stream replacement cannot log an obsolete failure`, async () => {
    const sessionIdRef = { current: "old-session" };
    const old = mountPresenceEffect(kind, sessionIdRef);
    old.tick();
    await flushPresence();
    await old.cleanup();
    sessionIdRef.current = "replacement-session";
    const replacement = mountPresenceEffect(null, sessionIdRef);
    replacement.tick();
    await flushPresence();
    const scheduled = old.calls.scheduled;
    old.reject();
    await flushPresence();
    assert.equal(old.calls.events.length, 0);
    assert.equal(old.calls.queued.length, 0);
    assert.equal(replacement.calls.queued.length, 0);
    assert.equal(old.calls.scheduled, scheduled);
    assert.equal(replacement.calls.sample, 1);
    assert.equal(replacement.calls.dispose, 0);
    await replacement.cleanup();
  });
  test(`${kind} active load rejection logs once without unbounded retry`, async () => {
    const h = mountPresenceEffect(kind);
    h.tick();
    await flushPresence();
    h.reject();
    await flushPresence();
    // C-05: recorded once. The native spool uploads it, so the webview
    // queue must not carry a second copy to the same route.
    const check = kind === "presence" ? "face" : "phone";
    const once = () => {
      assert.deepEqual(h.told(), [["check_unavailable", "start", "info"]]);
      assert.equal(h.calls.queued.length, 0);
      assert.equal(h.calls.events[0].payload.check, check);
      assert.equal(h.calls.events[0].payload.reason, "start_failed");
    };
    once();
    if (kind === "object")
      assert.equal(h.calls.events[0].payload.error, "synthetic model load failure");
    await h.run(100);
    once();
    // The other check goes on: one that cannot run does not stop both.
    assert.ok(kind === "presence" ? h.calls.objectSample > 90 : h.calls.sample > 90);
    await h.cleanup();
  });
  test(`${kind} late success after stream replacement releases only obsolete models`, async () => {
    const sessionIdRef = { current: "old-session" };
    const old = mountPresenceEffect(kind, sessionIdRef);
    old.tick();
    await flushPresence();
    await old.cleanup();
    sessionIdRef.current = "replacement-session";
    const replacement = mountPresenceEffect(null, sessionIdRef);
    replacement.tick();
    await flushPresence();
    old.resolve();
    await flushPresence();
    assert.equal(old.calls.dispose, 1);
    assert.equal(old.calls.close, 1);
    assert.equal(replacement.calls.dispose, 0);
    assert.equal(replacement.calls.close, 0);
    replacement.tick();
    await flushPresence();
    assert.equal(replacement.calls.sample, 2);
    await replacement.cleanup();
    assert.equal(replacement.calls.dispose, 1);
    assert.equal(replacement.calls.close, 1);
  });
}

const PHONE = { label: "cell phone", score: 0.6 };

test("a phone is told at the second look that sees it, and is one start and one end", async () => {
  const h = mountPresenceEffect(null, undefined, {
    face: "presence_ok",
    object: PHONE,
    picture: "data:image/jpeg;base64,first",
  });
  await h.run(1);
  assert.deepEqual(h.told(), []);
  assert.equal(h.calls.objectHint, null, "the banner says that it will be flagged");
  assert.equal(await h.lookAgain(), true);
  assert.equal(h.calls.objectHint, "cell phone");
  assert.equal(await h.lookAgain(), false, "nothing left to find out");
  // Here the app may be killed: the start has gone out already, with its picture.
  assert.deepEqual(h.told(), [["object_suspected", "start", "warning"]]);
  assert.equal(h.calls.events[0].payload.thumbnail, "data:image/jpeg;base64,first");
  await h.run(120);
  assert.equal(h.calls.events.length, 1, "ten minutes on the desk, no row for each look");
  h.world.object = { label: "cell phone", score: 0.9 };
  h.world.picture = "data:image/jpeg;base64,clear";
  await h.run(1);
  h.world.object = null;
  await h.run(13);
  assert.deepEqual(h.told(), [
    ["object_suspected", "start", "warning"],
    ["object_suspected", "end", "info"],
  ]);
  assert.equal(h.calls.events[1].payload.thumbnail, "data:image/jpeg;base64,clear");
  h.world.object = PHONE;
  await h.run(2);
  assert.equal(h.calls.events.length, 3, "a new one is told again");
  await h.cleanup();
});

test("nobody in the picture is told after three looks, as before, and once", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "face_missing" });
  await h.run(2);
  assert.deepEqual(h.told(), []);
  await h.run(1);
  assert.deepEqual(h.told(), [["face_missing", "start", "warning"]]);
  await h.run(50);
  assert.equal(h.calls.events.length, 1);
  // Somebody else comes in while the first incident is open: that is another one.
  h.world.face = "multiple_faces";
  await h.run(3);
  assert.deepEqual(h.told().at(-1), ["multiple_faces", "start", "warning"]);
  h.world.face = "presence_ok";
  await h.run(13);
  assert.deepEqual(h.told().slice(2).sort(), [
    ["face_missing", "end", "info"],
    ["multiple_faces", "end", "info"],
  ]);
  await h.cleanup();
});

test("a glance away is no event", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
  for (let i = 0; i < 50; i++) {
    h.world.face = "face_missing";
    await h.run(2);
    h.world.face = "presence_ok";
    await h.run(1);
  }
  assert.deepEqual(h.told(), []);
  await h.cleanup();
});

test("the camera switched off is one start and one end, at the next look each", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
  await h.run(3);
  h.world.cameraEnabledRef.current = false;
  await h.run(1);
  assert.deepEqual(h.told(), [["check_unavailable", "start", "info"]]);
  assert.equal(h.calls.events[0].payload.reason, "switched_off");
  await h.run(500);
  h.world.cameraEnabledRef.current = true;
  await h.run(1);
  assert.deepEqual(h.told(), [
    ["check_unavailable", "start", "info"],
    ["check_unavailable", "end", "info"],
  ]);
  await h.cleanup();
});

test("a picture of another camera does not end the report of the lost one", async () => {
  const h = mountPresenceEffect(null, undefined, { trackMuted: true, face: "presence_ok" });
  await h.run(20);
  Object.assign(h.world, { trackMuted: false, standsIn: true });
  await h.run(20);
  assert.deepEqual(h.told(), [["check_unavailable", "start", "info"]]);
  h.world.standsIn = false;
  await h.run(1);
  assert.deepEqual(h.told().at(-1), ["check_unavailable", "end", "info"]);
  await h.cleanup();
});

test("nothing is looked at while the chosen camera takes its place again", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
  await h.run(1);
  Object.assign(h.world, { trackMuted: true, face: "face_missing", returning: true });
  await h.run(1);
  assert.equal(h.calls.shown, "presence_ok", "nobody is told to come back into the picture");
  Object.assign(h.world, { trackMuted: false, face: "presence_ok", returning: false });
  await h.run(1);
  assert.equal(h.calls.sample, 2, "the looks go on");
  assert.deepEqual(h.told(), []);
  await h.cleanup();
});

test("a frozen camera and a face check without answers are told as checks, not as the person", async () => {
  const h = mountPresenceEffect(null, undefined, { trackMuted: true });
  await h.run(20);
  assert.deepEqual(h.told(), [["check_unavailable", "start", "info"]]);
  assert.equal(h.calls.events[0].payload.check, "camera");
  assert.equal(h.calls.events[0].payload.reason, "stopped_answering");
  await h.cleanup();
  const hangs = mountPresenceEffect(null, undefined, { hangs: true });
  await hangs.run(20);
  assert.deepEqual(hangs.told(), [["check_unavailable", "start", "info"]]);
  assert.equal(hangs.calls.events[0].payload.check, "camera");
  hangs.cleanup();
  const slow = mountPresenceEffect(null, undefined, { failFace: true });
  await slow.run(20);
  assert.deepEqual(slow.told(), [["check_unavailable", "start", "info"]]);
  assert.equal(slow.calls.events[0].payload.check, "face");
  slow.cleanup();
});

test("phone detection that is gone for good says so and ends no incident", async () => {
  const h = mountPresenceEffect(null, undefined, {
    face: "presence_ok",
    object: PHONE,
  });
  await h.run(2);
  h.world.failObject = new ObjectMonitorLost("worker gone");
  await h.run(50);
  assert.deepEqual(h.told(), [
    ["object_suspected", "start", "warning"],
    ["check_unavailable", "start", "info"],
  ]);
  await h.cleanup();
});

test("a slow computer looks for the phone in its usual rhythm only", async () => {
  const h = mountPresenceEffect(null, undefined, {
    face: "presence_ok",
    object: PHONE,
    lookMs: QUICK_LOOK_MS + 1,
  });
  await h.run(1);
  assert.equal(await h.lookAgain(), false);
  await h.run(1);
  assert.deepEqual(h.told(), [["object_suspected", "start", "warning"]]);
  await h.cleanup();
});

test("no look comes after the camera is gone", async () => {
  const h = mountPresenceEffect(null, undefined, { object: PHONE });
  await h.run(1);
  await h.cleanup();
  assert.equal(await h.lookAgain(), false);
});

test("somebody who writes is not told to come back, and staff hear nothing", async () => {
  const h = mountPresenceEffect(null, undefined, {
    face: "face_missing",
    person: true,
  });
  await h.run(50);
  assert.equal(h.calls.shown, "presence_ok");
  assert.deepEqual(h.told(), []);
  // The chair is empty: as before.
  h.world.person = false;
  await h.run(1);
  assert.equal(h.calls.shown, "face_missing");
  await h.run(2);
  assert.deepEqual(h.told(), [["face_missing", "start", "warning"]]);
  await h.cleanup();
});

test("without the object detector a missing face is told as it was before", async () => {
  for (const [name, start, more] of [
    ["it did not start", "object", {}],
    ["it is still loading", "object", {}],
    ["it fails at each look", null, { failObject: new Error("slow") }],
    ["it is gone", null, { failObject: new ObjectMonitorLost("gone") }],
  ]) {
    const h = mountPresenceEffect(start, undefined, {
      face: "face_missing",
      person: true,
      ...more,
    });
    if (name === "it did not start") h.reject();
    await h.run(3);
    assert.equal(h.calls.shown, "face_missing", name);
    assert.deepEqual(h.told("face_missing"), [["face_missing", "start", "warning"]], name);
    await h.cleanup();
  }
});

test("a camera that comes back does not load the detectors again", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
  await h.run(2);
  h.newStream();
  await h.run(2);
  h.newStream();
  await h.run(2);
  assert.deepEqual([h.calls.faceLoads, h.calls.phoneLoads], [1, 1]);
  assert.equal(h.calls.dispose + h.calls.close, 0);
  assert.equal(h.calls.sample, 6);
  await h.cleanup();
  assert.deepEqual([h.calls.dispose, h.calls.close], [1, 1]);
});

test("a detector that did not answer, or still looks, is not handed to the next stream", async () => {
  for (const [name, spoil, loads] of [
    ["the face check timed out", (world) => (world.failFace = true), [2, 1]],
    ["the phone check threw", (world) => (world.failObject = new Error("odd")), [1, 2]],
    ["a look still runs", (world) => (world.answerLater = () => new Promise(() => {})), [1, 2]],
  ]) {
    const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
    await h.run(1);
    spoil(h.world);
    await h.run(1);
    h.newStream();
    Object.assign(h.world, { failFace: false, failObject: null, answerLater: undefined });
    await h.run(1);
    assert.deepEqual([h.calls.faceLoads, h.calls.phoneLoads], loads, name);
    assert.equal(h.calls.dispose + h.calls.close, 1, name);
    await h.cleanup();
  }
});

test("a phone detector lost in the middle is loaded once more for the next stream", async () => {
  const h = mountPresenceEffect(null, undefined, { face: "presence_ok" });
  await h.run(1);
  h.world.failObject = new ObjectMonitorLost("gone");
  await h.run(3);
  assert.equal(h.calls.phoneLoads, 1);
  h.world.failObject = null;
  h.newStream();
  await h.run(1);
  assert.equal(h.calls.phoneLoads, 2);
  await h.cleanup();
  assert.equal(h.calls.close, 2);
});
