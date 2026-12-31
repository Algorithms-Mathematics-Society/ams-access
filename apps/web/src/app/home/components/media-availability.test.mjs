import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  createMediaRequestOwner,
  getBrowserMediaAvailability,
  getUserMediaWithTimeout,
  rememberMicrophone,
  testedMicrophoneGone,
} from "./media-availability.ts";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const utilsSource = readFileSync(new URL("./utils.ts", import.meta.url), "utf8");
const CAMERA_START_TIMEOUT_MS = Number(
  /export const CAMERA_START_TIMEOUT_MS = ([0-9_]+);/.exec(utilsSource)?.[1].replaceAll("_", "")
);
assert.equal(CAMERA_START_TIMEOUT_MS, 6000, "test must follow the Settings media deadline");
const componentPath = new URL("./SettingsPanel.tsx", import.meta.url);
const componentSource = readFileSync(componentPath, "utf8");
const componentAst = ts.createSourceFile(
  "SettingsPanel.tsx",
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
function componentFunction(name, context) {
  let declaration;
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, visit);
  };
  visit(componentAst);
  assert.ok(declaration, `SettingsPanel must define ${name}`);
  const js = ts
    .transpileModule(declaration.getText(componentAst), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(/\bmicActive\b/g, "state.active")
    .replace(/\bmicPending\b/g, "state.pending");
  return new Function(...Object.keys(context), `${js}; return ${name};`)(...Object.values(context));
}
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function media(t, getUserMedia) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
}

test("permission denial rejects only the returned promise (no unhandled side promise)", async (t) => {
  media(t, async () => {
    throw new Error("Permission denied");
  });
  await assert.rejects(getUserMediaWithTimeout({ video: true }), /Permission denied/);
  await settle();
});

test("a timed-out permission request stops a stream that arrives late", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve,
    stopped = 0;
  media(
    t,
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  const request = getUserMediaWithTimeout({ video: true }, 10);
  const rejected = assert.rejects(request, /timed out/);
  await settle();
  t.mock.timers.tick(10);
  await rejected;
  resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await settle();
  assert.equal(stopped, 1);
});

test("Home shares camera probes and never requests microphone access, including rescans", async (t) => {
  let calls = 0,
    stops = 0;
  media(t, async (constraints) => {
    assert.deepEqual(constraints, { video: true });
    calls++;
    return { getTracks: () => [{ stop: () => stops++ }] };
  });
  const first = getBrowserMediaAvailability(),
    second = getBrowserMediaAvailability();
  assert.equal(first, second);
  assert.deepEqual(await first, { cameraAvailable: true, microphoneAvailable: null });
  assert.equal(calls, 1);
  assert.equal(stops, 1);
  await getBrowserMediaAvailability();
  assert.equal(calls, 2);
  assert.equal(stops, 2);
});

test("request ownership rejects superseded grants and keeps camera and microphone independent", async () => {
  const camera = createMediaRequestOwner();
  const microphone = createMediaRequestOwner();
  const oldCamera = camera.begin();
  const currentCamera = camera.begin();
  const currentMic = microphone.begin();
  assert.equal(camera.owns(oldCamera), false);
  assert.equal(camera.owns(currentCamera), true);
  assert.equal(microphone.owns(currentMic), true);
  camera.cancel();
  assert.equal(camera.owns(currentCamera), false);
  assert.equal(microphone.owns(currentMic), true);
});

test("microphone lifecycle releases stream, analyser, frame, and context on stop", async () => {
  const resources = createMediaRequestOwner();
  let stopped = 0,
    cancelled = 0,
    closed = 0;
  const stream = { getTracks: () => [{ stop: () => stopped++ }] };
  const context = {
    close: async () => {
      closed++;
    },
  };
  const analyser = { getByteFrequencyData() {} };
  const request = resources.begin(() => {});
  resources.setStream(stream);
  resources.setContext(context);
  resources.setAnalyser(analyser);
  resources.setFrame(42);
  resources.cancel((frame) => {
    assert.equal(frame, 42);
    cancelled++;
  });
  assert.equal(resources.owns(request), false);
  assert.equal(resources.getAnalyser(), null);
  assert.equal(stopped, 1);
  assert.equal(cancelled, 1);
  await Promise.resolve();
  assert.equal(closed, 1);
});

test("a replacement microphone request releases adopted prior resources", async () => {
  const resources = createMediaRequestOwner();
  let stopped = 0,
    closed = 0;
  const first = resources.begin(() => {});
  resources.setStream({ getTracks: () => [{ stop: () => stopped++ }] });
  resources.setContext({
    close: async () => {
      closed++;
    },
  });
  const second = resources.begin(() => {});
  assert.equal(resources.owns(first), false);
  assert.equal(resources.owns(second), true);
  assert.equal(stopped, 1);
  await Promise.resolve();
  assert.equal(closed, 1);
});

test("cancelled requests stay cancelled when their delayed grant arrives", async (t) => {
  const owner = createMediaRequestOwner();
  let resolve,
    stopped = 0;
  media(
    t,
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  const request = owner.begin();
  const grant = getUserMediaWithTimeout({ audio: true }, 1000);
  await settle();
  owner.cancel();
  resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  const stream = await grant;
  if (!owner.owns(request)) stream.getTracks().forEach((track) => track.stop());
  assert.equal(stopped, 1);
  assert.equal(owner.owns(request), false);
});

function micHandlerHarness(t, getUserMedia, AudioCtx) {
  const resources = createMediaRequestOwner();
  const state = {
    active: false,
    pending: false,
    stream: null,
    level: 0,
    contexts: 0,
    error: null,
    readiness: {},
    frames: [],
    cancelled: [],
    security: [],
  };
  const oldRaf = globalThis.requestAnimationFrame;
  const oldCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    state.frames.push(callback);
    return state.frames.length;
  };
  globalThis.cancelAnimationFrame = (id) => state.cancelled.push(id);
  t.after(() => {
    if (oldRaf) globalThis.requestAnimationFrame = oldRaf;
    else delete globalThis.requestAnimationFrame;
    if (oldCancelRaf) globalThis.cancelAnimationFrame = oldCancelRaf;
    else delete globalThis.cancelAnimationFrame;
  });
  media(t, async (constraints) => {
    const stream = await getUserMedia(constraints);
    if (!stream.getAudioTracks) {
      const tracks = stream.getTracks();
      tracks.forEach((track) => {
        track.readyState ??= "live";
        track.addEventListener ??= () => {};
        track.removeEventListener ??= () => {};
      });
      stream.getAudioTracks = () => tracks;
    }
    return stream;
  });
  globalThis.window = {
    AudioContext: class extends AudioCtx {
      constructor() {
        super();
        state.contexts++;
      }
    },
  };
  const handler = componentFunction("toggleMicMonitor", {
    state,
    micResources: { current: resources },
    micOpeningRef: { current: false },
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setMicStream: (value) => {
      state.stream = value;
    },
    setMicLevel: (value) => {
      state.level = value;
    },
    setMicActive: (value) => {
      state.active = value;
    },
    setMicPending: (value) => {
      state.pending = value;
    },
    setMicMuted: (value) => {
      state.muted = value;
    },
    setMicError(value) {
      state.error = value;
    },
    setReadiness(update) {
      state.readiness = update(state.readiness);
    },
    onSecurityEvent: (event) => state.security.push(event),
    describeMediaError: (error) => String(error),
    getUserMediaWithTimeout,
    rememberMicrophone: async (track) => (state.remembered = track),
    CAMERA_START_TIMEOUT_MS,
    console,
    navigator: globalThis.navigator,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    Uint8Array,
  });
  return { handler, resources, state };
}

function fakeAudioContext({ failAnalyser = false } = {}) {
  return class {
    closeCalls = 0;
    close() {
      this.closeCalls++;
      return Promise.resolve();
    }
    createAnalyser() {
      if (failAnalyser) throw new Error("analyser setup failed");
      return {
        fftSize: 0,
        frequencyBinCount: 2,
        getByteFrequencyData(data) {
          data.fill(10);
        },
      };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
  };
}

test("actual microphone handler cancels pending acquisition and stops its late grant without creating audio", async (t) => {
  let resolve,
    stopped = 0;
  const harness = micHandlerHarness(
    t,
    () =>
      new Promise((done) => {
        resolve = done;
      }),
    fakeAudioContext()
  );
  const starting = harness.handler();
  assert.equal(harness.state.pending, true);
  await harness.handler();
  assert.equal(harness.state.pending, false);
  resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await starting;
  assert.equal(stopped, 1);
  assert.equal(harness.state.contexts, 0);
});

test("actual microphone handler times out, stops a late grant, and leaves retry available", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve;
  let stopped = 0;
  const harness = micHandlerHarness(
    t,
    () =>
      new Promise((done) => {
        resolve = done;
      }),
    fakeAudioContext()
  );
  const starting = harness.handler();
  await settle();
  assert.equal(harness.state.pending, true);
  t.mock.timers.tick(CAMERA_START_TIMEOUT_MS);
  await starting;
  assert.equal(harness.state.pending, false);
  assert.equal(harness.state.active, false);
  assert.equal(harness.state.contexts, 0);
  resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await settle();
  assert.equal(stopped, 1);
  void harness.handler();
  await settle();
  assert.equal(harness.state.pending, true, "a timed-out monitor can be retried");
  await harness.handler();
  assert.equal(harness.state.pending, false);
});

test("actual microphone handler cleanup closes successful setup and stale rAF cannot reschedule", async (t) => {
  let stopped = 0;
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [{ stop: () => stopped++ }] }),
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.active, true);
  const queuedDraw = harness.state.frames[0];
  await harness.handler();
  assert.equal(stopped, 1);
  assert.deepEqual(harness.state.cancelled, [1]);
  assert.equal(harness.resources.getAnalyser(), null);
  queuedDraw(200);
  assert.equal(harness.state.frames.length, 1);
});

test("actual microphone handler cleans setup failure and allows a fresh retry", async (t) => {
  let stopped = 0;
  let fail = true;
  class RetryAudioContext extends fakeAudioContext() {
    createAnalyser() {
      if (fail) throw new Error("analyser setup failed");
      return super.createAnalyser();
    }
  }
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [{ stop: () => stopped++ }] }),
    RetryAudioContext
  );
  await harness.handler();
  assert.equal(stopped, 1);
  assert.equal(harness.state.active, false);
  fail = false;
  await harness.handler();
  assert.equal(harness.state.active, true);
  assert.equal(harness.state.contexts, 2);
  await harness.handler();
  assert.equal(stopped, 2);
});

test("actual hardware-tab effect releases microphone resources", async (t) => {
  let tabEffect;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(componentAst) === "useEffect" &&
      ts.isArrowFunction(node.arguments[0]) &&
      node.arguments[0].body.getText(componentAst).includes('activeTab !== "hardware"')
    ) {
      tabEffect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(componentAst);
  assert.ok(tabEffect, "hardware-tab effect must exist");
  const resources = createMediaRequestOwner();
  let stopped = 0,
    closed = 0;
  resources.setStream({ getTracks: () => [{ stop: () => stopped++ }] });
  resources.setContext({
    close: async () => {
      closed++;
    },
  });
  const js = ts.transpileModule(`const effect = ${tabEffect.getText(componentAst)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const micOpeningRef = { current: true };
  const micActive = [];
  const effect = new Function(
    "activeTab",
    "cameraRequestOwner",
    "micResources",
    "micOpeningRef",
    "cancelAnimationFrame",
    "setMicStream",
    "setMicActive",
    "setMicPending",
    "setMicLevel",
    "setCameraBusy",
    "cameraOpeningRef",
    "cameraSession",
    "camStreamRef",
    "setCamStream",
    `${js}; return effect;`
  )(
    "security",
    { current: { cancel() {} } },
    { current: resources },
    micOpeningRef,
    () => {},
    () => {},
    (value) => micActive.push(value),
    () => {},
    () => {},
    () => {},
    { current: false },
    { releaseVideo() {} },
    { current: null },
    () => {}
  );
  assert.equal(typeof effect, "function");
  effect();
  await Promise.resolve();
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
  assert.equal(micOpeningRef.current, false);
  // So no other page of Settings needs a bar that says it runs.
  assert.deepEqual(micActive, [false]);
  assert.doesNotMatch(componentSource, /Microphone is running|Manage microphone/);
});

test("missing mediaDevices produces an unavailable report rather than an unhandled rejection", async (t) => {
  media(t, undefined);
  assert.deepEqual(await getBrowserMediaAvailability(), {
    cameraAvailable: false,
    microphoneAvailable: null,
  });
});

test("no camera at all is told apart from one that cannot be opened", async (t) => {
  let error;
  media(t, async () => {
    throw error;
  });
  for (const [name, missing] of [
    ["NotFoundError", { cameraMissing: true }],
    ["NotAllowedError", {}],
    ["NotReadableError", {}],
    // The chosen camera is not there, and another one may be.
    ["OverconstrainedError", {}],
  ]) {
    error = new DOMException("fixture", name);
    assert.deepEqual(
      await getBrowserMediaAvailability(),
      { cameraAvailable: false, microphoneAvailable: null, ...missing },
      name
    );
  }
});

function cameraHandlerHarness(setPreferredVideoDevice) {
  const owner = createMediaRequestOwner();
  const state = {
    stream: null,
    busy: false,
    error: null,
    selected: null,
    readiness: [],
    events: [],
    refreshes: 0,
  };
  const cameraSession = {
    setPreferredVideoDevice,
    preferredVideoDevice: () => "previous-camera",
  };
  const handler = componentFunction("startCameraTest", {
    selectedCam: "",
    cameraRequestOwner: { current: owner },
    cameraStartedAt: { current: 0 },
    cameraOpeningRef: { current: false },
    setCameraBusy: (value) => {
      state.busy = value;
    },
    setCameraError: (value) => {
      state.error = value;
    },
    setFramesStalled() {},
    isTrackDelivering: () => true,
    setCamStream: (value) => {
      state.stream = value;
    },
    camStreamRef: { current: null },
    onSecurityEvent: (event) => state.events.push(event),
    cameraSession,
    refreshCameras: () => {
      state.refreshes += 1;
    },
    setSelectedCam: (value) => {
      state.selected = value;
    },
    describeMediaError: (error) => String(error),
    setReadiness: (update) => {
      state.readiness.push(update({ camera: "checking" }).camera);
    },
    performance: { now: () => 100 },
  });
  return { handler, owner, state };
}

test("actual Settings camera handler adopts shared selection but does not claim ready before preview", async () => {
  const stream = { getTracks: () => [] };
  const harness = cameraHandlerHarness(async (deviceId) => {
    assert.equal(deviceId, "rgb-camera");
    return stream;
  });
  await harness.handler("rgb-camera");
  assert.equal(harness.state.stream, stream);
  assert.equal(harness.state.busy, true, "preview effect owns the remaining busy state");
  assert.deepEqual(harness.state.readiness, [], "acquisition alone must not mark camera ok");
  assert.equal(harness.state.refreshes, 1);
  assert.match(harness.state.events.at(-1), /checking preview/i);
});

test("actual Settings camera handler rejects a late selection result after cancellation", async () => {
  let resolve;
  const pending = new Promise((done) => {
    resolve = done;
  });
  const harness = cameraHandlerHarness(() => pending);
  const opening = harness.handler("ir-camera");
  await settle();
  harness.owner.cancel();
  const stream = { getTracks: () => [] };
  resolve(stream);
  await opening;
  assert.equal(harness.state.stream, null);
  assert.equal(harness.state.refreshes, 0);
  assert.deepEqual(harness.state.readiness, []);
});

test("actual Settings camera handler surfaces preference persistence failure and restores selection", async () => {
  const error = new Error("Camera preference storage unavailable");
  const harness = cameraHandlerHarness(async () => {
    throw error;
  });
  await harness.handler("rgb-camera");
  assert.equal(harness.state.stream, null);
  assert.equal(harness.state.busy, false);
  assert.equal(harness.state.selected, "previous-camera");
  assert.match(harness.state.error, /could not be saved/i);
  assert.deepEqual(harness.state.readiness, ["fail"]);
});

test("same-render microphone activations request permission once", async (t) => {
  let resolve;
  let requests = 0;
  const harness = micHandlerHarness(
    t,
    () => {
      requests += 1;
      return new Promise((done) => {
        resolve = done;
      });
    },
    fakeAudioContext()
  );
  const first = harness.handler();
  // Simulate two callbacks from the same React render: state setters have not
  // changed the values captured by that render yet.
  harness.state.pending = false;
  await harness.handler();
  assert.equal(requests, 1);
  resolve({ getTracks: () => [{ stop() {} }] });
  await first;
  assert.equal(harness.state.active, true);
  harness.resources.cancel(cancelAnimationFrame);
});

test("camera acquisition ignores duplicate activations but allows a later retry", async () => {
  let resolve;
  let requests = 0;
  const harness = cameraHandlerHarness(() => {
    requests += 1;
    return new Promise((done) => {
      resolve = done;
    });
  });
  const first = harness.handler("rgb-camera");
  await harness.handler("rgb-camera");
  assert.equal(requests, 1);
  resolve({ getTracks: () => [] });
  await first;
  const retry = harness.handler("rgb-camera");
  assert.equal(requests, 2);
  resolve({ getTracks: () => [] });
  await retry;
});

function microphoneTrack() {
  const listeners = new Set();
  const muteListeners = new Set();
  const forType = (type) => {
    assert.ok(["ended", "mute", "unmute"].includes(type), type);
    return type === "ended" ? listeners : muteListeners;
  };
  return {
    kind: "audio",
    readyState: "live",
    muted: false,
    stopped: 0,
    listeners,
    muteListeners,
    stop() {
      this.stopped++;
      this.readyState = "ended";
    },
    addEventListener(type, listener) {
      forType(type).add(listener);
    },
    removeEventListener(type, listener) {
      forType(type).delete(listener);
    },
    setMuted(muted) {
      this.muted = muted;
      for (const listener of [...muteListeners]) listener();
    },
    end() {
      this.readyState = "ended";
      for (const listener of [...listeners]) listener();
    },
  };
}

test("actual microphone ended event releases resources, fails readiness and allows retry; stale events cannot cancel replacement", async (t) => {
  const first = microphoneTrack();
  const second = microphoneTrack();
  const contexts = [];
  class AudioContext extends fakeAudioContext() {
    constructor() {
      super();
      contexts.push(this);
    }
  }
  let calls = 0;
  const harness = micHandlerHarness(
    t,
    async () => {
      const track = calls++ === 0 ? first : second;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    AudioContext
  );
  await harness.handler();
  const staleEnded = [...first.listeners][0];
  const staleDraw = harness.state.frames[0];
  first.end();
  assert.equal(harness.state.active, false);
  assert.equal(harness.state.pending, false);
  assert.equal(harness.state.stream, null);
  assert.equal(harness.state.level, 0);
  assert.equal(harness.state.readiness.mic, "fail");
  assert.match(harness.state.error, /Reconnect.*start the microphone again/);
  assert.equal(first.listeners.size, 0);
  assert.equal(first.stopped, 1);
  assert.equal(contexts[0].closeCalls, 1);
  assert.equal(harness.resources.getAnalyser(), null);
  assert.deepEqual(harness.state.cancelled, [1]);
  staleDraw(200);
  assert.equal(harness.state.frames.length, 1);
  await harness.handler();
  assert.equal(harness.state.active, true);
  assert.equal(harness.state.readiness.mic, "ok");
  assert.equal(harness.state.error, null);
  staleEnded();
  assert.equal(harness.state.active, true);
  assert.equal(second.stopped, 0);
  assert.equal(contexts[1].closeCalls, 0);
  await harness.handler();
  assert.equal(second.listeners.size, 0);
  assert.equal(contexts[1].closeCalls, 1);
});

test("actual microphone handler rejects an already-ended grant before claiming Listening", async (t) => {
  const track = microphoneTrack();
  track.readyState = "ended";
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.active, false);
  assert.equal(harness.state.pending, false);
  assert.equal(harness.state.readiness.mic, "fail");
  assert.equal(harness.state.contexts, 0);
  assert.equal(track.listeners.size, 0);
  assert.equal(track.stopped, 1);
});

test("actual microphone handler reports a grant with no audio track as no microphone found", async (t) => {
  const video = {
    kind: "video",
    stopped: 0,
    stop() {
      this.stopped++;
    },
  };
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [video], getAudioTracks: () => [] }),
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.active, false);
  assert.equal(harness.state.pending, false);
  assert.equal(harness.state.readiness.mic, "fail");
  assert.equal(harness.state.contexts, 0);
  assert.equal(
    harness.state.error,
    "No microphone found. Connect one, then start the microphone again."
  );
  assert.equal(video.stopped, 1);
});

test("a muted microphone is not presented as Listening, keeps its capture, and recovers on unmute", async (t) => {
  const first = microphoneTrack();
  const second = microphoneTrack();
  let calls = 0;
  const harness = micHandlerHarness(
    t,
    async () => {
      const track = calls++ === 0 ? first : second;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.active, true);
  assert.equal(harness.state.muted, false);
  harness.state.level = 40;
  const staleMute = [...first.muteListeners][0];
  first.setMuted(true);
  assert.equal(harness.state.muted, true, "the operating system suspended capture");
  assert.equal(harness.state.level, 0, "the meter does not hold its last value");
  assert.equal(harness.state.active, true, "a temporary suspension is not a failure");
  assert.equal(harness.state.error, null);
  assert.equal(harness.state.readiness.mic, "ok");
  assert.equal(first.stopped, 0);
  first.setMuted(false);
  assert.equal(harness.state.muted, false);
  await harness.handler();
  assert.equal(first.muteListeners.size, 0, "stopping removes the mute listeners");
  await harness.handler();
  assert.equal(harness.state.muted, false);
  first.muted = true;
  staleMute();
  assert.equal(harness.state.muted, false, "a released track cannot mark its replacement muted");
});

test("a grant that arrives muted is not presented as Listening", async (t) => {
  const track = microphoneTrack();
  track.muted = true;
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.active, true);
  assert.equal(harness.state.muted, true);
});

test("Settings shows green Listening only for an unmuted microphone", () => {
  assert.match(componentSource, /micActive\s*\?\s*micMuted\s*\?\s*"Paused"\s*:\s*"Listening"/);
  assert.match(componentSource, /color=\{micActive && !micMuted \? "green" : "gray"\}/);
  assert.match(
    componentSource,
    /<MicLevelBar store=\{micLevel\} active=\{micActive && !micMuted\} \/>/
  );
});

test("the chosen camera is asked for exactly, and only the same one is shared", async (t) => {
  const asked = [];
  const answers = [];
  fakeCamera(t, (constraints) => {
    asked.push(constraints.video);
    return new Promise((resolve) => answers.push(resolve));
  });
  const any = getBrowserMediaAvailability();
  const usb = getBrowserMediaAvailability("usb-camera");
  const again = getBrowserMediaAvailability("usb-camera");
  await Promise.resolve();
  assert.deepEqual(asked, [true, { deviceId: { exact: "usb-camera" } }]);
  assert.equal(usb, again);
  answers.forEach((answer) => answer({ getTracks: () => [] }));
  await Promise.all([any, usb]);
});

test("setup opens another camera when the chosen one is gone, so Home finds it, too", async (t) => {
  let cameras = ["built-in"];
  const asked = [];
  fakeCamera(
    t,
    async ({ video }) => {
      asked.push(video);
      const id = video.deviceId?.exact;
      if (cameras.length === 0 || (id && !cameras.includes(id)) || cameras.includes("busy"))
        throw Object.assign(new Error("no"), { name: id ? "OverconstrainedError" : "AbortError" });
      return { getTracks: () => [] };
    },
    async () => cameras.map((deviceId) => ({ kind: "videoinput", deviceId, label: deviceId }))
  );
  assert.equal((await getBrowserMediaAvailability("usb")).cameraAvailable, true);
  assert.deepEqual(asked, [{ deviceId: { exact: "usb" } }, true]);
  for (cameras of [[], ["busy"]])
    assert.equal((await getBrowserMediaAvailability("usb")).cameraAvailable, false);
});

function fakeCamera(t, getUserMedia, enumerateDevices) {
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia, enumerateDevices } },
  });
  t.after(() => Object.defineProperty(globalThis, "navigator", old));
}

test("the level store tells its listeners only about a change, and lets them go", async () => {
  const source = readFileSync(new URL("./mic-level.tsx", import.meta.url), "utf8");
  const code = source.slice(
    source.indexOf("export function createLevelStore"),
    source.indexOf("export type LevelStore")
  );
  const js = ts.transpileModule(code.replace("export ", ""), {}).outputText;
  const store = new Function(`${js}; return createLevelStore();`)();
  let told = 0;
  const stop = store.subscribe(() => told++);
  store.set(40);
  store.set(40);
  assert.deepEqual([store.get(), told], [40, 1]);
  stop();
  store.set(0);
  assert.deepEqual([store.get(), told], [0, 1]);
});

test("a microphone that worked is remembered, to be looked for later", async (t) => {
  const track = { stop() {} };
  const harness = micHandlerHarness(
    t,
    async () => ({ getTracks: () => [track] }),
    fakeAudioContext()
  );
  await harness.handler();
  assert.equal(harness.state.readiness.mic, "ok");
  assert.equal(harness.state.remembered, track);
  await harness.handler();
});

test("the tested microphone is gone only when the browser can tell", async (t) => {
  let list;
  media(t, async () => {});
  navigator.mediaDevices.enumerateDevices = async () => list;
  const mic = (deviceId, groupId) => ({ kind: "audioinput", deviceId, groupId });
  const speaker = { kind: "audiooutput", deviceId: "s", groupId: "headset" };
  /** Whether it is gone: right after the test, and with the list of later. */
  const pulled = async (settings, before, after) => {
    list = before;
    await rememberMicrophone({ getSettings: () => settings });
    const early = await testedMicrophoneGone();
    list = after;
    return [early, await testedMicrophoneGone()].join();
  };
  const builtIn = mic("b", "laptop");
  const headset = mic("h", "headset");
  const tested = { deviceId: "h", groupId: "headset" };
  // Chromium: "default" is always there, and names another one afterwards.
  const chromium = await pulled(
    { ...tested, deviceId: "default" },
    [mic("default", "headset"), headset, builtIn],
    [mic("default", "laptop"), builtIn, speaker]
  );
  assert.equal(chromium, "false,true");
  // An engine without groups.
  const plain = await pulled({ deviceId: "h" }, [mic("h", ""), mic("b", "")], [mic("b", "")]);
  assert.equal(plain, "false,true");
  assert.equal(await pulled(tested, [headset], []), "false,true");
  assert.equal(await pulled(tested, [headset], [builtIn, headset]), "false,false");
  // Names that the list never had, and names that it hides again, prove nothing.
  const other = { deviceId: "x", groupId: "y" };
  assert.equal(await pulled(other, [headset], [builtIn]), "false,false");
  assert.equal(await pulled(tested, [headset], [mic("", "")]), "false,false");
});

test("a list of devices that fails or never comes proves nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  media(t, async () => {});
  navigator.mediaDevices.enumerateDevices = async () => {
    throw new Error("not allowed");
  };
  await rememberMicrophone({ getSettings: () => ({}) });
  assert.equal(await testedMicrophoneGone(), false);
  navigator.mediaDevices.enumerateDevices = () => new Promise(() => {});
  const answer = testedMicrophoneGone();
  await settle();
  t.mock.timers.tick(2_000);
  assert.equal(await answer, false);
});
