import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as withoutCamera from "../../without-camera.ts";

const source = readFileSync(new URL("./Stage8_FaceCalibration.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "stage.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let handler;
function visit(node) {
  if (
    ts.isJsxSelfClosingElement(node) &&
    node.attributes.properties.some(
      (attr) => attr.name?.getText(ast) === "label" && attr.initializer?.text === "Retry face scan"
    )
  )
    handler = node.attributes.properties.find((attr) => attr.name?.getText(ast) === "onClick")
      ?.initializer?.expression;
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(handler);
const code = ts.transpileModule(`const retry = ${handler.getText(ast)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test("face scan retry releases an unusable preview handle but retains a working detector-retry camera", () => {
  for (const reason of [
    "preview_failed",
    "camera_unavailable",
    "detector_failed",
    "scan_deadline",
  ]) {
    const incoming = {};
    const local = {};
    const released = [];
    let retries = 0;
    const retry = new Function(
      "owns",
      "attemptRef",
      "invalidateAttempt",
      "reviewReasonRef",
      "cameraSession",
      "localStreamRef",
      "stream",
      "onRetry",
      `${code}; return retry;`
    )(
      () => true,
      { current: { generation: 1 } },
      () => {},
      { current: reason },
      { releaseVideo: (stream) => released.push(stream) },
      { current: local },
      incoming,
      () => retries++
    );
    retry();
    assert.deepEqual(released, /^(preview|camera)_/.test(reason) ? [local] : []);
    assert.equal(retries, 1);
  }
});

test("retry stops the failed shared handle and the next scan opens a fresh camera", async () => {
  const { createCameraSession } = await import("../../../../../lib/camera-session.ts");
  const opened = [];
  const createStream = (tracks) => ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
    getAudioTracks: () => [],
  });
  const session = createCameraSession({
    createStream,
    mediaDevices: {
      async getUserMedia() {
        const track = {
          kind: "video",
          readyState: "live",
          muted: false,
          stop() {
            this.readyState = "ended";
          },
          addEventListener() {},
        };
        opened.push(track);
        return createStream([track]);
      },
    },
  });
  const stream = await session.ensure();
  const retry = new Function(
    "owns",
    "attemptRef",
    "invalidateAttempt",
    "reviewReasonRef",
    "cameraSession",
    "localStreamRef",
    "stream",
    "onRetry",
    `${code}; return retry;`
  )(
    () => true,
    { current: { generation: 1 } },
    () => {},
    { current: "preview_failed" },
    session,
    { current: null },
    stream,
    () => {}
  );
  retry();
  assert.equal(
    stream.getVideoTracks()[0].readyState,
    "ended",
    "the next scan's live-track gate rejects this failed stream"
  );
  await session.ensure();
  assert.equal(opened.length, 2);
  const replacement = session.current().getVideoTracks()[0];
  retry(); // An old retry cannot stop a newer shared owner.
  assert.equal(replacement.readyState, "live");
  session.release();
});

test("a camera pulled out during the scan is told at once, and a new one starts the scan again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { createCameraSession } = await import("../../../../../lib/camera-session.ts");
  const { watchScanCamera } = await import("../../face-camera-watch.ts");
  const devices = new EventTarget();
  let plugged = true;
  const open = () =>
    Object.assign(new EventTarget(), {
      kind: "video",
      readyState: "live",
      muted: false,
      stop() {},
    });
  const createStream = (tracks) => ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
    getAudioTracks: () => [],
  });
  devices.getUserMedia = async () => {
    if (!plugged) throw new DOMException("none", "NotFoundError");
    return createStream([open()]);
  };
  const session = createCameraSession({ createStream, mediaDevices: devices });
  const [shown] = (await session.ensure()).getVideoTracks();
  const said = [];
  const stop = watchScanCamera(session, () => shown, {
    onLost: () => said.push("lost"),
    onBack: (stream) => said.push(stream.getVideoTracks()[0] === shown ? "same" : "new"),
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  // A short pause of the same camera is nothing to talk about.
  shown.muted = true;
  shown.dispatchEvent(new Event("mute"));
  t.mock.timers.tick(1000);
  shown.muted = false;
  shown.dispatchEvent(new Event("unmute"));
  t.mock.timers.tick(5000);
  assert.deepEqual(said, []);

  plugged = false;
  shown.readyState = "ended";
  shown.dispatchEvent(new Event("ended"));
  t.mock.timers.tick(1999);
  assert.deepEqual(said, ["lost"]);

  plugged = true;
  devices.dispatchEvent(new Event("devicechange"));
  await flush();
  assert.deepEqual(said, ["lost", "new"]);

  session.current().getVideoTracks()[0].dispatchEvent(new Event("ended"));
  stop();
  t.mock.timers.tick(5000);
  assert.equal(said.length, 2, "nothing after the step is over");
});

/** A camera that pauses and comes back as the same track, and the watcher of a scan on it. */
async function pausing(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { createCameraSession } = await import("../../../../../lib/camera-session.ts");
  const { watchScanCamera } = await import("../../face-camera-watch.ts");
  let opened = 0;
  const createStream = (tracks) => ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
    getAudioTracks: () => [],
  });
  const mediaDevices = new EventTarget();
  mediaDevices.getUserMedia = async () => {
    opened++;
    const track = Object.assign(new EventTarget(), { kind: "video", readyState: "live" });
    track.muted = false;
    track.stop = () => (track.readyState = "ended");
    return createStream([track]);
  };
  const session = createCameraSession({ createStream, mediaDevices });
  const [track] = (await session.ensure()).getVideoTracks();
  const said = [];
  const watch = (name, owned = () => true) =>
    watchScanCamera(session, () => track, {
      onLost: () => said.push(`${name} lost`),
      onBack: (stream) =>
        owned() && said.push(`${name} again ${stream.getVideoTracks()[0] === track}`),
    });
  const set = (muted) => {
    track.muted = muted;
    track.dispatchEvent(new Event(muted ? "mute" : "unmute"));
  };
  return { t, session, said, watch, set, opened: () => opened };
}

test("the scan waits while the chosen camera takes its place again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { watchScanCamera } = await import("../../face-camera-watch.ts");
  const said = [];
  let tell;
  let returning = true;
  const fresh = { getVideoTracks: () => [{ readyState: "live" }] };
  const session = {
    subscribe: (listener) => ((tell = listener), () => {}),
    returning: () => returning,
    current: () => fresh,
  };
  watchScanCamera(session, () => ({ readyState: "ended" }), {
    onLost: () => said.push("lost"),
    onBack: (stream) => said.push(stream === fresh),
  });
  tell("lost");
  t.mock.timers.tick(8000);
  assert.deepEqual(said, []);
  returning = false;
  tell("live");
  assert.deepEqual(said, [true]);
  returning = true;
  tell("lost");
  returning = false;
  tell("lost");
  t.mock.timers.tick(1500);
  assert.deepEqual(said, [true, "lost"], "it did not work: a loss as every other");
});

test("a camera that pauses for one to three seconds does not stop the scan", async (t) => {
  const it = await pausing(t);
  it.watch("scan");
  for (const pause of [1000, 2000, 3000]) {
    it.set(true);
    t.mock.timers.tick(pause);
    it.set(false);
    t.mock.timers.tick(10_000);
    assert.deepEqual(it.said, [], `${pause} ms`);
  }
});

test("after a longer pause the scan starts again by itself with the same camera", async (t) => {
  const it = await pausing(t);
  it.watch("scan");
  it.set(true);
  t.mock.timers.tick(5000);
  assert.deepEqual(it.said, ["scan lost"]);
  it.set(false);
  assert.deepEqual(it.said, ["scan lost", "scan again true"]);
  it.set(true);
  t.mock.timers.tick(500);
  it.set(false);
  assert.equal(it.said.length, 2, "once for each time it was told");
  assert.equal(it.opened(), 1, "the camera is not opened a second time");
});

test("a button pressed during the pause does not start two scans", async (t) => {
  for (const again of [true, false]) {
    const it = await pausing(t);
    let owned = true;
    const stop = it.watch("first", () => owned);
    it.set(true);
    t.mock.timers.tick(5000);
    // "Retry face scan" opens the camera again; the other button leaves the step.
    owned = false;
    if (again) {
      it.session.releaseVideo();
      stop();
      it.watch("second");
      await it.session.ensure();
    }
    it.set(false);
    t.mock.timers.tick(10_000);
    assert.deepEqual(it.said, ["first lost"]);
    assert.equal(it.opened(), again ? 2 : 1);
    t.mock.timers.reset();
  }
});

test("the face scan follows its camera", () => {
  const init = source.slice(
    source.indexOf("const recheck = "),
    source.indexOf("async function init()")
  );
  assert.match(init, /onLost: \(\) => makeReviewAvailable\(generation, "camera_unavailable"\)/);
  assert.match(source, /cancelled = true;\n\s+unwatchCamera\(\);/);
});

/** The real step with its state given, from top to bottom. */
function step(state, props = { onFaceFallback() {} }) {
  const attempt = source.slice(source.indexOf("function FaceCalibrationAttempt"));
  const states = [...attempt.matchAll(/const \[(\w+), \w+\] =\s*useState/g)].map((m) => m[1]);
  let index = null;
  const jsx = (type, props) => ({ type, props });
  const bindings = {
    react: {
      useState: (initial) => {
        const name = index === null ? null : states[index++];
        const start = typeof initial === "function" ? initial() : initial;
        return [name in state ? state[name] : start, () => {}];
      },
      useRef: (current) => ({ current }),
      useEffect() {},
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@/lib/camera-session": { cameraSession: { preferredVideoDevice: () => null } },
    "@/lib/use-camera-devices": { useCameraDevices: () => ({ state: { devices: [] } }) },
    "../../without-camera": withoutCamera,
    "../../face-scan-attempt": { createFaceScanAttempt: () => ({ generation: 0 }) },
  };
  const output = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("require", "exports", compiled)(
    (name) => bindings[name] ?? new Proxy({}, { get: (_, key) => key }),
    output
  );
  const inner = output.Stage8_FaceCalibration({ stream: null, ...props });
  index = 0;
  const tree = inner.type(inner.props);
  assert.equal(index, states.length, "every state has its name");
  const parts = [];
  const walk = (node, within) => {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, within));
    if (typeof node === "string" || typeof node === "number")
      return parts.push({ text: String(node), within });
    if (!node || typeof node !== "object") return;
    const part = { ...node, within, text: node.props.label };
    parts.push(part);
    walk(node.props.children, [...within, part]);
  };
  walk(tree, []);
  return parts;
}
const said = (parts) =>
  parts
    .map((part) => part.text ?? "")
    .join(" ")
    .replace(/\s+/g, " ");
const STOPPED = { stageBlocked: true, reviewAvailable: true, scanState: "blocked" };

test("rendered camera stays unobscured while detector loads or needs review", () => {
  for (const [detectorReady, stopped, message, role] of [
    [false, false, "Preparing face check", "status"],
    [false, true, "Face detection is not working.", "alert"],
    [true, false, null],
  ]) {
    const parts = step({ detectorReady, ...(stopped && STOPPED) });
    const video = parts.find((part) => part.type === "CameraVideo");
    assert.ok(video);
    const tile = video.within.at(-1);
    assert.equal(
      parts.some(
        (part) =>
          part.within.includes(tile) &&
          part.props?.style?.position === "absolute" &&
          part.props.style.background
      ),
      false,
      "loading/review must never paint an opaque layer over the video"
    );
    const live = parts.filter((part) => ["status", "alert"].includes(part.props?.role));
    if (message) {
      assert.deepEqual(
        live.map((part) => part.props.role),
        [role]
      );
      if (role === "status") assert.equal(live[0].props["aria-live"], "polite");
      assert.ok(said(parts.filter((part) => part.within.includes(live[0]))).includes(message));
    } else assert.equal(live.length, 0);
  }
});

/** What the step's own stop does for a reason: the state it sets, what it logs. */
function stopFor(reason, black = false) {
  const from = source.indexOf("function makeReviewAvailable(");
  const body = source.slice(from, source.indexOf("\n  }\n", from) + 4);
  const state = {};
  const logged = [];
  const scope = {
    owns: () => true,
    fallbackStartedRef: { current: false },
    clearAttemptTimers() {},
    reviewReasonRef: {},
    blackSinceRef: { current: black ? 1 : null },
    invoke: async (_command, event) => logged.push([event.kind, event.detail]),
    reviewContext: () => ({}),
  };
  for (const [setter] of body.matchAll(/\bset[A-Z]\w+/g))
    scope[setter] = (value) => (state[setter[3].toLowerCase() + setter.slice(4)] = value);
  const compiled = ts.transpileModule(body, {}).outputText;
  new Function(...Object.keys(scope), `${compiled}; return makeReviewAvailable;`)(
    ...Object.values(scope)
  )(1, reason);
  return { state, logged };
}
function stoppedSays(reason, why, black) {
  // What was on the screen when it stopped must not stay beside the message.
  const leftover = {
    guidance: "Please come back into frame",
    runtimeNote: "Detector inference failed: fixture",
    captureRejections: 5,
  };
  const { state, logged } = stopFor(reason, black);
  assert.deepEqual(logged, [["face_detection_fallback", reason]]);
  const parts = step({ ...leftover, ...state });
  const alert = parts.findIndex((part) => part.props?.role === "alert");
  assert.ok(alert >= 0 && alert < parts.findIndex((part) => part.type === "CameraVideo"));
  assert.equal(
    said(parts.filter((part) => part.within.includes(parts[alert]))).trim(),
    `${why}, or continue and ask for an invigilator review. ` +
      "Retry face scan Continue and ask for an invigilator review",
    reason
  );
  assert.doesNotMatch(
    said(parts),
    /SCANNING|\d ?%|Tracking|Progress|Preparing|needs review|come back|inference|not been verified/
  );
  assert.equal(said(parts).match(/Retry face scan/g).length, 1);

  const alone = said(step({ ...leftover, ...state }, {}));
  assert.ok(alone.includes(`${why}. Retry face scan`), `${reason}: ${alone}`);
  assert.doesNotMatch(alone, /continue|invigilator/i, "no offer that nobody would take up");
}
const CAMERA_REASONS = ["camera_unavailable", "camera_acquisition_failed", "preview_failed"];
const DETECTION_REASONS = ["startup_timeout", "detector_unavailable", "inference_failed"];

test("a face scan that stopped says so once, above the preview, with the two ways on", () => {
  for (const reason of CAMERA_REASONS) stoppedSays(reason, "The camera is not working. Try again");
  for (const reason of DETECTION_REASONS)
    stoppedSays(reason, "Face detection is not working. Try again");
});

test("a student who may take the exam without a camera reads that, and has one way on", () => {
  for (const reason of ["camera_unavailable", "camera_acquisition_failed"]) {
    const { state, logged } = stopFor(reason);
    assert.deepEqual(logged, [["face_detection_fallback", reason]], "the record stays");
    const parts = step(state, { permitted: true, onFaceFallback() {} });
    assert.equal(
      said(parts).trim(),
      "Position your face Your organizer permitted this exam without a camera. Continue"
    );
    const wayOn = (list, label) => list.find((part) => part.props?.label === label).props.onClick;
    assert.equal(
      wayOn(parts, "Continue").toString(),
      wayOn(step(state), "Continue and ask for an invigilator review").toString(),
      "the same way on, with the same record"
    );
  }
  // A camera that works, or a detection that does not run, stays as it is.
  for (const reason of ["preview_failed", ...DETECTION_REASONS, "scan_deadline"]) {
    const parts = step(stopFor(reason).state, { permitted: true, onFaceFallback() {} });
    assert.doesNotMatch(said(parts), /permitted/, reason);
    assert.match(said(parts), /Retry face scan/, reason);
  }
});

test("a scan that ran its time without a clear picture does not blame the detection", () => {
  stoppedSays(
    "scan_deadline",
    "No clear picture of your face was taken. Move into better light and try again"
  );
});

test("a scan that saw only black until its end says that, and a broken camera stays one", () => {
  stoppedSays(
    "scan_deadline",
    "The picture is black. Open the lens cover, press the camera key, or turn on a light. Then try again",
    true
  );
  stoppedSays("preview_failed", "The camera is not working. Try again", true);
});

test("these are all the reasons a scan stops for", () => {
  const reasons = [
    ...source.matchAll(/makeReviewAvailable\(\s*generation,\s*[`"]([^`"]+)[`"]/g),
  ].flatMap(([, reason]) =>
    reason.startsWith("${") ? ["camera_acquisition_failed", "preview_failed"] : [reason]
  );
  assert.deepEqual(
    [...new Set(reasons)].sort(),
    [...CAMERA_REASONS, ...DETECTION_REASONS, "scan_deadline"].sort()
  );
});

test("a scan that still runs after rejected captures keeps its display and offers a review", () => {
  const running = {
    detectorReady: true,
    scanState: "ready",
    runtimeNote: "The picture is too dark.",
  };
  const text = said(step({ ...running, captureRejections: 3 }));
  for (const part of ["SCANNING", "Progress", "The picture is too dark.", "Retry face scan"])
    assert.ok(text.includes(part), part);
  assert.match(text, /Retry the scan or request a manual invigilator review\. The remaining/);
  assert.match(text, /Continue and ask for an invigilator review/);
  assert.doesNotMatch(text, /not working|proctor/);
  assert.doesNotMatch(said(step({ ...running, captureRejections: 2 })), /Retry face scan/);
});

test("in a short window the advice stands above the preview, and only once", () => {
  const running = { detectorReady: true, scanState: "ready", guidance: "Move a bit closer" };
  const at = (adviceFirst) => {
    const parts = step({ ...running, runtimeNote: "A note" }, { adviceFirst });
    const video = parts.findIndex((part) => part.type === "CameraVideo");
    return ["Move a bit closer", "A note"].map((text) => {
      const places = parts.flatMap((part, i) => (part.text === text ? [i] : []));
      assert.equal(places.length, 1, text);
      return places[0] < video;
    });
  };
  assert.deepEqual(at(true), [true, true]);
  assert.deepEqual(at(false), [false, false]);
  const stopped = said(step({ ...STOPPED, guidance: "Move a bit closer" }, { adviceFirst: true }));
  assert.doesNotMatch(stopped, /Move a bit closer/);
});

test("the two ways on after a stopped scan look alike and may take two lines", () => {
  const buttons = step({ ...STOPPED }).filter((part) => part.type === "Button");
  assert.deepEqual(
    buttons.map((part) => part.text),
    ["Retry face scan", "Continue and ask for an invigilator review"]
  );
  assert.deepEqual(buttons[0].props.style, buttons[1].props.style);
  assert.equal(buttons[0].props.style.height, "auto");
  assert.equal(buttons[0].props.style.whiteSpace, "normal");
});
