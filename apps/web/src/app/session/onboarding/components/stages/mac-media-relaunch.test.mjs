import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createStageAdvanceController } from "../stage-advance.ts";

const stageSource = (name) => readFileSync(new URL(`./${name}.tsx`, import.meta.url), "utf8");
const parse = (source) =>
  ts.createSourceFile("component.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
function render(name, state, props) {
  const source = stageSource(name),
    ast = parse(source),
    names = [];
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isArrayBindingPattern(node.name) &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(ast) === "useState"
    )
      names.push(node.name.elements[0].name.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  let index = 0;
  const components = new Proxy({}, { get: (_, key) => key });
  const bindings = {
    react: {
      useState: (initial) => {
        const key = names[index++];
        return [
          key in state ? state[key] : typeof initial === "function" ? initial() : initial,
          () => {},
        ];
      },
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "Fragment",
    },
    "@/lib/theme": { useTheme: () => ({ theme: "light" }) },
    "@/lib/camera-session": { cameraSession: { preferredVideoDevice: () => null } },
    "@/lib/use-camera-devices": {
      useCameraDevices: () => ({ state: { devices: [], status: "empty" }, refresh() {} }),
    },
    "@/lib/camera-selection": {
      isSavedCameraUnavailable: () => false,
      isWantedCameraListed: () => null,
    },
    "../../use-waiver-watch": { useWaiverWatch() {} },
    "../../readiness-action": { readinessAction: () => ({ decision: "block" }) },
  };
  const exports = {};
  new Function("require", "exports", compile(source))(
    (key) => bindings[key] ?? components,
    exports
  );
  return exports[name](props);
}
function buttons(tree, found = []) {
  if (Array.isArray(tree)) for (const child of tree) buttons(child, found);
  else if (tree && typeof tree === "object") {
    if (tree.type === "Button") found.push(tree.props);
    buttons(tree.props?.children, found);
  }
  return found;
}
const restart = (tree) =>
  buttons(tree).filter((p) => (p.label ?? p.children) === "Quit & reopen AMS Access");
for (const name of ["Stage7_CameraInit", "Stage10_AudioVerification"]) {
  test(`${name} offers restart only for a denied Mac permission`, () => {
    let calls = 0;
    const props = {
      platform: "macos",
      onQuitAndReopen: () => calls++,
      onPass() {},
      onWarn() {},
      onCameraReady() {},
      policy: null,
    };
    const denied = {
      phase: "fail",
      permissionIssue: true,
      permissionDenied: true,
      isMac: true,
      missing: false,
      unanswered: false,
    };
    const action = restart(render(name, denied, props));
    assert.equal(action.length, 1);
    action[0].onClick();
    assert.equal(calls, 1);
    for (const platform of ["windows", "linux"])
      assert.equal(
        restart(render(name, { ...denied, isMac: false }, { ...props, platform })).length,
        0
      );
    for (const state of [
      { phase: "checking" },
      { phase: "pass" },
      { permissionIssue: false, permissionDenied: false },
    ])
      assert.equal(restart(render(name, { ...denied, ...state }, props)).length, 0);
    assert.equal(restart(render(name, denied, { ...props, onQuitAndReopen: undefined })).length, 0);
  });
}
test("unanswered or missing microphone does not prescribe relaunch", () => {
  for (const state of [{ unanswered: true }, { missing: true }])
    assert.equal(
      restart(
        render(
          "Stage10_AudioVerification",
          { phase: "fail", isMac: true, permissionDenied: true, ...state },
          { onQuitAndReopen() {} }
        )
      ).length,
      0
    );
});
const page = readFileSync(new URL("../../page.tsx", import.meta.url), "utf8"),
  pageAst = parse(page);
let actionSource;
const stageCallbacks = new Map();
function find(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(pageAst) === "quitAndReopen")
    actionSource = node.initializer.arguments[0].getText(pageAst);
  if (
    ts.isJsxSelfClosingElement(node) &&
    ["Stage7_CameraInit", "Stage10_AudioVerification"].includes(node.tagName.getText(pageAst))
  ) {
    const attr = node.attributes.properties.find(
      (p) => p.name?.getText(pageAst) === "onQuitAndReopen"
    );
    stageCallbacks.set(
      node.tagName.getText(pageAst),
      attr?.initializer?.expression?.getText(pageAst)
    );
  }
  ts.forEachChild(node, find);
}
find(pageAst);
test("page wires both media stages to the shared handler only on Mac", () => {
  for (const [name, expression] of stageCallbacks) {
    assert.ok(expression, `${name} receives shared recovery action`);
    let calls = 0;
    const make = new Function("platform", "quitAndReopen", `return ${compile(`(${expression})`)}`);
    make("macos", () => calls++)();
    assert.equal(calls, 1);
    assert.equal(
      make("windows", () => calls++),
      undefined
    );
    assert.equal(
      make("linux", () => calls++),
      undefined
    );
  }
});
function harness({
  pending = false,
  failed = false,
  relaunchFailed = false,
  delayed = false,
  advanceController,
  stageRun,
} = {}) {
  const calls = [],
    errors = [];
  let resolve;
  const release = delayed
    ? new Promise((done) => {
        resolve = done;
      })
    : Promise.resolve();
  const bindings = {
    exitInProgressRef: { current: false },
    setExitingSetup: (v) => calls.push(["busy", v]),
    setExitError: (v) => errors.push(v),
    setupLeavingRef: { current: false },
    setSetupLeaving: (v) => calls.push(["leaving", v]),
    advanceController: advanceController ?? { deactivate: () => calls.push("deactivate") },
    stageRun: stageRun ?? { stage: 6 },
    leaveSetup: async (nav) => {
      calls.push("release");
      await release;
      if (failed) throw Error("release failed");
      nav.push(pending ? "/home?restore=pending" : "/home");
      calls.push("released");
    },
    invokeStrict: async (command) => {
      calls.push(command);
      if (relaunchFailed) throw Error("restart failed");
    },
    router: { push: (href) => calls.push(href) },
  };
  const action = new Function(...Object.keys(bindings), `return ${compile(`(${actionSource})`)}`)(
    ...Object.values(bindings)
  );
  return { action, calls, errors, resolve };
}
test("relaunch waits for confirmed release and serializes repeated clicks", async () => {
  const h = harness({ delayed: true });
  const first = h.action(),
    second = h.action();
  assert.equal(h.calls.filter((v) => v === "release").length, 1);
  assert(!h.calls.includes("relaunch_app"));
  h.resolve();
  await Promise.all([first, second]);
  assert(h.calls.indexOf("released") < h.calls.indexOf("relaunch_app"));
  assert.equal(h.calls.filter((v) => v === "relaunch_app").length, 1);
});
test("unconfirmed restoration routes to recovery without relaunch", async () => {
  const h = harness({ pending: true });
  await h.action();
  assert(!h.calls.includes("relaunch_app"));
  assert(h.calls.includes("/home?restore=pending"));
});
test("release rejection is reported and never restarts", async () => {
  const h = harness({ failed: true });
  await h.action();
  assert(!h.calls.includes("relaunch_app"));
  assert(h.errors.some((v) => typeof v === "string" && v.length));
});
test("relaunch rejection reports manual recovery rather than silently navigating", async () => {
  const h = harness({ relaunchFailed: true });
  await h.action();
  assert(h.errors.some((v) => typeof v === "string" && v.length));
  assert(!h.calls.includes("/home"));
});

for (const failure of ["failed", "relaunchFailed"]) {
  test(`failed reopen names safe recovery actions (${failure})`, async () => {
    const h = harness({ [failure]: true });
    await h.action();
    assert.equal(
      h.errors.at(-1),
      "AMS Access could not safely reopen. Use Exit setup or Close app, then open AMS Access again."
    );
  });
}

for (const queued of [false, true]) {
  test(`reopen synchronously cancels stage advancement before release (queued=${queued})`, async () => {
    const advances = [],
      finalized = [],
      timers = new Map();
    let queuedCallback;
    const stageRun = { stage: 14 };
    const advanceController = createStageAdvanceController({
      finalStage: 15,
      onBegin() {},
      onAdvance: (stage) => advances.push(stage),
      onFinalize: () => finalized.push(true),
      clock: {
        setTimeout(callback) {
          queuedCallback = callback;
          timers.set(1, callback);
          return 1;
        },
        clearTimeout: (id) => timers.delete(id),
      },
    });
    advanceController.activate(stageRun);
    if (queued) assert.equal(advanceController.advance(stageRun), true);
    const h = harness({ delayed: true, advanceController, stageRun });
    const pending = h.action();
    try {
      assert.ok(h.calls.includes("release"));
      assert.ok(!h.calls.includes("released"));
      assert.equal(timers.size, 0, "already scheduled stage transition is cancelled immediately");
      assert.equal(
        advanceController.advance(stageRun, "warn"),
        false,
        "late stage callbacks cannot start progression while restoration is pending"
      );
      queuedCallback?.();
      assert.deepEqual(advances, []);
      assert.deepEqual(finalized, []);
    } finally {
      h.resolve();
      await pending;
    }
  });
}
