import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createCameraSession } from "../../../../../lib/camera-session.ts";
import { missingCameraGuidance } from "../../../../../lib/camera-selection.ts";
import { readinessAction } from "../../readiness-action.ts";

const source = readFileSync(new URL("./Stage7_CameraInit.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "Stage7_CameraInit.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let retryHandler;
function visit(node) {
  if (
    ts.isJsxElement(node) &&
    node.openingElement.tagName.getText(ast) === "Button" &&
    node.children.some((child) => child.getText(ast).includes("Try again"))
  ) {
    const click = node.openingElement.attributes.properties.find(
      (attribute) => attribute.name?.getText(ast) === "onClick"
    );
    retryHandler = click?.initializer?.expression?.getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(retryHandler, "Stage 7 must expose its camera retry action");
const retryCode = ts.transpileModule(`const retry = ${retryHandler};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test("camera retry replaces a live but muted handle after the user repairs access", async () => {
  const tracks = { video: [], audio: [] };
  const session = createCameraSession({
    mediaDevices: {
      async getUserMedia(constraints) {
        const kind = constraints.audio ? "audio" : "video";
        const track = {
          kind,
          readyState: "live",
          muted: false,
          stopped: false,
          stop() {
            this.stopped = true;
            this.readyState = "ended";
          },
          addEventListener() {},
        };
        tracks[kind].push(track);
        return {
          getTracks: () => [track],
          getVideoTracks: () => (kind === "video" ? [track] : []),
          getAudioTracks: () => (kind === "audio" ? [track] : []),
        };
      },
    },
    createStream: (owned) => ({
      getTracks: () => owned,
      getVideoTracks: () => owned.filter((track) => track.kind === "video"),
      getAudioTracks: () => owned.filter((track) => track.kind === "audio"),
    }),
  });
  await session.ensure({ audio: true });
  await session.ensure({ audio: true });
  assert.equal(tracks.video.length, 1, "routine reuse must not reopen the camera");
  assert.equal(tracks.audio.length, 1, "routine reuse must not reopen the microphone");
  tracks.video[0].muted = true;

  const generationRef = { current: 0 };
  const completedRef = { current: false };
  let retryKey = 0;
  const retry = new Function(
    "cameraSession",
    "generationRef",
    "completedRef",
    "cancelPass",
    "setPhase",
    "setError",
    "setPermissionIssue",
    "setRetryKey",
    `${retryCode}; return retry;`
  )(
    session,
    generationRef,
    completedRef,
    () => {},
    () => {},
    () => {},
    () => {},
    (update) => {
      retryKey = update(retryKey);
    }
  );
  retry();
  assert.equal(retryKey, 1);
  await session.ensure({ audio: true }); // The retryKey effect runs the video acquisition.

  assert.equal(tracks.video[0].stopped, true);
  assert.equal(tracks.video.length, 2);
  assert.equal(tracks.audio.length, 1);
  assert.equal(tracks.audio[0].stopped, false);
  assert.equal(session.current()?.getVideoTracks()[0], tracks.video[1]);
});

test("camera-stage automatic advance needs camera readiness, not Location access", () => {
  let effect;
  function find(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes("passTimerRef.current = setTimeout")
    ) {
      effect = node.arguments[0].getText(ast);
    }
    ts.forEachChild(node, find);
  }
  find(ast);
  assert.ok(effect);
  const code = ts.transpileModule(`const effect = ${effect};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [isMac, locationReady, expected] of [
    [true, false, 1],
    [true, true, 1],
    [false, false, 1],
    [false, true, 1],
  ]) {
    let passed = 0;
    let timer;
    const run = new Function(
      "cancelPass",
      "phase",
      "readinessAction",
      "policy",
      "generationRef",
      "passTimerRef",
      "setTimeout",
      "completedRef",
      "policyRef",
      "onPass",
      "PASS_PAUSE_MS",
      `${code}; return effect;`
    )(
      () => {},
      "pass",
      () => ({ decision: "pass" }),
      {},
      { current: 1 },
      { current: null },
      (callback) => {
        timer = callback;
      },
      { current: false },
      { current: {} },
      () => {
        passed++;
      },
      500
    );
    run();
    timer?.();
    assert.equal(passed, expected);
  }
});

const compile = (text) =>
  ts.transpileModule(text, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
const jsx = (type, props) => ({ type, props });
const runtime = { jsx, jsxs: jsx, Fragment: "Fragment" };
const names = (_, key) => key;

/** The real step with its state given: everything on it, from top to bottom. */
function step(state, props = {}, cameras = "empty") {
  const states = [...source.matchAll(/const \[(\w+), \w+\] = useState/g)].map((m) => m[1]);
  let index = 0;
  const bindings = {
    react: {
      useState: (initial) => {
        const name = states[index++];
        const start = typeof initial === "function" ? initial() : initial;
        return [name in state ? state[name] : start, () => {}];
      },
      useRef: (current) => ({ current }),
      useEffect() {},
    },
    "react/jsx-runtime": runtime,
    "@/lib/theme": { useTheme: () => ({ theme: "light" }) },
    "@/lib/camera-session": { cameraSession: { preferredVideoDevice: () => null } },
    "@/lib/use-camera-devices": {
      useCameraDevices: () => ({ state: { devices: [], status: cameras }, refresh() {} }),
    },
    "@/lib/camera-selection": { isSavedCameraUnavailable: () => props.savedGone === true },
    "../../readiness-action": { readinessAction },
    "../../use-waiver-watch": { useWaiverWatch() {} },
  };
  const output = {};
  new Function("require", "exports", compile(source))(
    (name) => bindings[name] ?? new Proxy({}, { get: names }),
    output
  );
  const parts = [];
  const walk = (node, alert) => {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, alert));
    if (typeof node === "string") return parts.push({ text: node, alert });
    if (!node || typeof node !== "object") return;
    const inside = alert || node.props.role === "alert";
    const part = { type: node.type, props: node.props, alert: inside };
    parts.push(part);
    if (node.type === "Button")
      part.text = [node.props.children].flat().join("").replace("&amp;", "&");
    else walk(node.props.children, inside);
  };
  walk(output.Stage7_CameraInit({ policy: null, platform: "linux", ...props }), false);
  return parts;
}
const camera = (severity) => ({
  checks: [{ kind: "camera", required: severity === "block", severity }],
});
const DENIED = "Camera access was denied. Allow camera access for AMS Access, then try again.";
const denied = { phase: "fail", error: DENIED, errorCode: "denied", permissionIssue: true };
const INTRO = /Allow camera access when prompted/;
const has = (parts, text) => parts.filter((part) => part.text?.match(text)).length;

test("a camera failure stands once, under the heading and above the camera list", () => {
  const parts = step(denied);
  const at = (is) => parts.findIndex(is);
  const heading = at((part) => part.type === "StageHeader");
  const alert = at((part) => part.props?.role === "alert");
  const list = at((part) => part.type === "Selector");
  assert.ok(heading >= 0 && heading < alert && alert < list, `${heading} ${alert} ${list}`);
  assert.equal(parts.filter((part) => part.props?.role === "alert").length, 1);
  assert.equal(has(parts, DENIED), 1);
  assert.ok(parts.find((part) => part.text === DENIED).alert);
  assert.equal(has(parts, /needs attention/), 0, "the empty preview says nothing about the reason");
  assert.equal(
    step({ phase: "checking" }).some((part) => part.props?.role === "alert"),
    false
  );
});

test("every way on after a camera failure is in that block, the most important first", () => {
  const ways = (state, props) => {
    const buttons = step({ ...denied, ...state }, props, "available").filter(
      (part) => part.type === "Button"
    );
    assert.ok(buttons.every((part) => part.alert && typeof part.props.onClick === "function"));
    return buttons.map((part) => part.text);
  };
  assert.deepEqual(ways(), ["Try again"]);
  assert.deepEqual(ways({}, { platform: "windows", policy: camera("warning") }), [
    "Open Windows camera settings",
    "Continue with warning",
    "Try again",
  ]);
  const mac = { platform: "macos", onQuitAndReopen() {}, overrideActive: true };
  assert.deepEqual(ways({}, { ...mac, policy: camera("warning") }), [
    "Open System Settings",
    "Quit & reopen AMS Access",
    "Continue with organizer approval",
    "Try again",
  ]);
  assert.deepEqual(ways({}, { ...mac, policy: camera("block") }).slice(2), ["Try again"]);
  assert.deepEqual(ways({ permissionIssue: false }, mac), ["Try again"]);
  const relaunch = step(denied, mac).find((part) => part.text?.startsWith("After allowing camera"));
  assert.ok(relaunch.alert);
});

test("a camera failure is not said a second time in other words", () => {
  assert.equal(has(step({ phase: "checking" }), INTRO), 1);
  assert.equal(has(step(denied), INTRO), 0, "the reason says to allow access");
  const missing = { phase: "fail", errorCode: "missing", error: missingCameraGuidance(false) };
  assert.equal(has(step(missing), /No cameras? (was|were) found/), 1);
  assert.equal(has(step(missing), /^Refresh cameras$/), 1, "the list can still be refreshed");
  const saved = { ...missing, error: missingCameraGuidance(true), preferredCamera: "usb" };
  assert.equal(has(step(saved), /No cameras were found/), 1, "why there is no other to choose");
});

test("a failure comes into view when the student has scrolled away from it, without the focus", () => {
  const ui = {};
  new Function(
    "require",
    "exports",
    compile(readFileSync(new URL("../ui.tsx", import.meta.url), "utf8"))
  )((name) => (name === "react/jsx-runtime" ? runtime : new Proxy({}, { get: names })), ui);
  const moved = (top, bottom, still = false) => {
    const calls = [];
    const window = globalThis.window;
    globalThis.window = { innerHeight: 800, matchMedia: () => ({ matches: still }) };
    try {
      ui.revealFailure({
        getBoundingClientRect: () => ({ top, bottom }),
        scrollIntoView: (options) => calls.push(options),
        focus: () => assert.fail("the focus must stay where the student put it"),
      });
    } finally {
      globalThis.window = window;
    }
    return calls;
  };
  assert.deepEqual(moved(300, 420), [], "already in view");
  assert.deepEqual(moved(-200, -80), [{ block: "start", behavior: "smooth" }]);
  assert.deepEqual(moved(760, 880), [{ block: "start", behavior: "smooth" }]);
  assert.deepEqual(moved(-200, -80, true), [{ block: "start", behavior: "auto" }]);
  ui.revealFailure(null);

  // Each change of what an effect watches runs it once, as React does.
  const shownOver = (file, visits, scope = {}) => {
    const { effect, watched } = effectWith(file, "revealFailure");
    const shown = [];
    let before = null;
    for (const visit of visits) {
      const now = watched.map((name) => visit[name]);
      if (before?.every((value, i) => Object.is(value, now[i]))) continue;
      before = now;
      const all = {
        ...visit,
        ...scope,
        revealFailure: (block) => shown.push(block),
        failureRef: { current: "block" },
        stoppedRef: { current: "block" },
      };
      new Function(...Object.keys(all), `(${effect})()`)(...Object.values(all));
    }
    return shown.length;
  };
  const camera = "./Stage7_CameraInit.tsx";
  const checking = { phase: "checking", stopped: false };
  const blocked = { phase: "fail", stopped: true };
  const mayGoOn = { phase: "fail", stopped: false };
  assert.equal(shownOver(camera, [checking, { ...checking, phase: "pass" }]), 0);
  assert.equal(shownOver(camera, [checking, blocked, blocked]), 1, "once for each failure");
  assert.equal(shownOver(camera, [checking, mayGoOn, mayGoOn]), 1);
  // Staff permit it while the student waits below: the way on appears in the block.
  assert.equal(shownOver(camera, [checking, blocked, mayGoOn]), 2);

  const cleared = [];
  const overlay = {
    width: 320,
    height: 240,
    getContext: () => ({ clearRect: (...area) => cleared.push(area) }),
  };
  const scan = { overlayCanvasRef: { current: overlay } };
  const visits = [{ stopped: false }, { stopped: true }, { stopped: true }];
  assert.equal(shownOver("./Stage8_FaceCalibration.tsx", visits, scan), 1);
  assert.deepEqual(cleared, [[0, 0, 320, 240]], "no frozen face frame beside the message");
});

/** The effect of a step that calls `name`, and what it watches. */
function effectWith(file, name, also = "") {
  const text = readFileSync(new URL(file, import.meta.url), "utf8");
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  (function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(tree) === "useEffect" &&
      node.arguments[0].getText(tree).includes(`${name}(`) &&
      node.arguments[0].getText(tree).includes(also)
    )
      found.push(node);
    ts.forEachChild(node, visit);
  })(tree);
  assert.equal(found.length, 1, `${file}: one effect calls ${name}`);
  const [callback, watched] = found[0].arguments;
  return {
    effect: compile(`(${callback.getText(tree)})`)
      .trim()
      .replace(/;$/, ""),
    watched: watched.elements.map((element) => element.getText(tree)),
  };
}

test("a camera that is plugged in at a missing camera is opened without a click", () => {
  const { effect, watched } = effectWith(
    "./Stage7_CameraInit.tsx",
    "setRetryKey",
    "wasMissingRef"
  );
  assert.deepEqual(watched, ["phase", "errorCode", "cameraListed"]);
  /** Each visit: phase, reason, and what the list of cameras says. */
  const opened = (...visits) => {
    const refs = { wasMissingRef: false, generationRef: 0, completedRef: false };
    for (const name in refs) refs[name] = { current: refs[name] };
    let count = 0;
    for (const [phase, errorCode, cameraListed] of visits) {
      const scope = { ...refs, phase, errorCode, cameraListed, setPhase() {}, setError() {} };
      scope.setRetryKey = (next) => (count = next(count));
      new Function(...Object.keys(scope), `(${effect})()`)(...Object.values(scope));
    }
    return count;
  };
  const fail = (listed, reason = "missing") => ["fail", reason, listed];
  assert.equal(opened(fail(null), fail(false), fail(null), fail(true)), 1);
  assert.equal(opened(fail(false), fail(true), fail(true), fail(null), fail(true)), 1, "once");
  assert.equal(opened(fail(true)), 0, "a listed camera that is not found needs the button");
  assert.equal(opened(fail(false, "busy"), fail(true, "busy")), 0);
  assert.equal(opened(fail(false), ["checking", "missing", false], fail(true)), 0);
});

test("a camera that comes back by itself is used without a click, unless the student went on", () => {
  const { effect } = effectWith("./Stage7_CameraInit.tsx", "setRetryKey", "cameraSession.ensure");
  const visit = () => {
    const seen = { retries: 0, phases: [], errors: [], returning: false };
    const scope = {
      generationRef: { current: 0 },
      completedRef: { current: false },
      videoRef: { current: null },
      cameraSession: {
        ensure: () => new Promise(() => {}),
        subscribe: (listener) => ((seen.tell = listener), () => {}),
        returning: () => seen.returning,
      },
      setPhase: (phase) => seen.phases.push(phase),
      setRetryKey: () => seen.retries++,
      cancelPass() {},
      setError: (error) => seen.errors.push(error),
      setErrorCode() {},
      setPermissionIssue() {},
    };
    new Function(...Object.keys(scope), `(${effect})()`)(...Object.values(scope));
    return { ...scope, seen };
  };
  const { seen } = visit();
  seen.tell("live");
  assert.equal(seen.retries, 0, "nothing was lost");
  seen.tell("lost");
  seen.tell("live");
  assert.deepEqual([seen.retries, seen.phases], [1, ["fail", "checking"]]);
  const gone = visit();
  gone.seen.tell("lost");
  gone.generationRef.current += 1; // Another button was pressed.
  gone.seen.tell("live");
  assert.equal(gone.seen.retries, 0);
  // The chosen camera takes its place again: nothing was disconnected.
  for (const works of [true, false]) {
    const { seen } = visit();
    seen.returning = true;
    seen.tell("lost");
    assert.deepEqual([seen.phases, seen.errors], [["checking"], [null]]);
    seen.returning = false;
    seen.tell(works ? "live" : "lost");
    assert.equal(seen.retries, works ? 1 : 0);
    assert.equal(seen.phases.at(-1), works ? "checking" : "fail");
    assert.equal(seen.errors.at(-1) === null, works);
  }
});

test("while the names of the cameras are hidden, the list says when they appear", () => {
  const text = readFileSync(new URL("./Stage7_CameraInit.tsx", import.meta.url), "utf8");
  const hidden = text.split("{cameraIdentitiesHidden && (")[1].split("Refresh cameras")[0];
  assert.match(hidden, />\s*Camera names appear after you allow access\.\s*</);
  assert.doesNotMatch(text, /identities are hidden/);
});

test("while another camera gives the picture, nobody is told to choose one", () => {
  const list = (phase) => {
    const state = { phase, preferredCamera: "usb" };
    const { props } = step(state, { savedGone: true }, "available").find(
      (part) => part.type === "Selector"
    );
    return [props.status?.message, props.options.find(({ value }) => value === "usb").label];
  };
  assert.deepEqual(list("pass"), [undefined, "Saved camera"]);
  assert.deepEqual(list("checking"), [undefined, "Saved camera"]);
  assert.deepEqual(list("fail"), [
    "Saved camera unavailable. Choose another camera.",
    "Saved camera unavailable",
  ]);
});
