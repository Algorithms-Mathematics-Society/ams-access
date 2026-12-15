// C-02: once the exit teardown has started (the device is being released and
// the finish receipt is about to show) nothing more is recorded against the
// session. The detectors are lifted out of client.tsx and run unmodified in
// the receipt's state.
// C-05: while the sitting is on, one incident makes one server-bound record.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { presenceUnavailableEvent, nextPresenceEvidenceDelay } from "./presence-evidence.ts";
import { recordProctorSignal, stopNativeRecording } from "./proctor-signal.ts";

const ts = createRequire(import.meta.url)("typescript");
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const transpile = (text) =>
  ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
  }).outputText;

function findEffect(marker) {
  const found = [];
  (function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useEffect" &&
      node.arguments[0].getText(ast).includes(marker)
    )
      found.push(node.arguments[0].getText(ast));
    ts.forEachChild(node, visit);
  })(ast);
  assert.equal(found.length, 1, `expected exactly one effect containing ${marker}`);
  return found[0];
}
function findFunction(name) {
  let found;
  (function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast);
    ts.forEachChild(node, visit);
  })(ast);
  assert.ok(found, `expected function ${name}`);
  return found;
}
function run(code, context, tail) {
  return new Function(...Object.keys(context), `${transpile(code)}; ${tail}`)(
    ...Object.values(context)
  );
}
const runEffect = (marker, context) =>
  run(`const __effect = ${findEffect(marker)};`, context, "return __effect();");

/** A desktop bridge and a webview queue that record what would reach the server. */
function channels() {
  const native = [];
  const queued = [];
  const posted = [];
  const bridge = {
    core: {
      invoke: (command, args) => {
        native.push([command, args?.kind ?? null]);
        return Promise.resolve(
          command === "count_monitors" ? 2 : { found: ["discord"], clean: false }
        );
      },
    },
  };
  return {
    native,
    queued,
    posted,
    bridge,
    signalDeps: () => ({ bridge, queue: (event) => queued.push(event.kind) }),
    reportViolation: (event) => queued.push(event.kind),
    postJsonKeepalive: (url, body) => (posted.push(body.category), Promise.resolve({ ok: true })),
  };
}
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

for (const over of [true, false]) {
  const when = over ? "after the exit teardown" : "during the sitting";
  const sittingOverRef = { current: over };

  test(`${when}: the no-camera evidence loop ${over ? "records nothing" : "records"}`, () => {
    const c = channels();
    const timers = [];
    runEffect("presenceUnavailableEvent(contestId)", {
      cameraStream: null,
      sessionId: "session-1",
      contestId: "contest-1",
      sittingOverRef,
      presenceUnavailableEvent,
      nextPresenceEvidenceDelay,
      Math,
      Date,
      setTimeout: (fn) => (timers.push(fn), timers.length),
      clearTimeout() {},
      window: { __TAURI__: c.bridge },
    });
    for (let i = 0; i < 10 && timers.length; i++) timers.shift()();
    assert.equal(c.native.length, over ? 0 : 10);
  });

  test(`${when}: leaving the window ${over ? "is not recorded" : "is one record"}`, () => {
    const c = channels();
    const listeners = {};
    runEffect('reportFocusLoss("window_blur")', {
      entryReady: true,
      contestId: "contest-1",
      sittingOverRef,
      lastFocusLossRef: { current: 0 },
      Date,
      recordProctorSignal,
      signalDeps: c.signalDeps,
      document: { hidden: false, addEventListener() {}, removeEventListener() {} },
      window: {
        addEventListener: (type, fn) => (listeners[type] = fn),
        removeEventListener() {},
        __TAURI__: c.bridge,
      },
    });
    listeners.blur();
    // C-05: one alt-tab, one server-bound record, not one per uploader.
    assert.deepEqual(
      [...c.native, ...c.queued],
      over ? [] : [["log_proctoring_event", "focus_loss"]]
    );
  });

  test(`${when}: the process scan ${over ? "does not run" : "reports a blocked application"}`, async () => {
    const c = channels();
    const intervals = [];
    runEffect('"scan_processes"', {
      entryReady: true,
      contestId: "contest-1",
      sessionId: "session-1",
      sittingOverRef,
      processScanInFlightRef: { current: false },
      activeViolationDetailRef: { current: "" },
      withTimeout: (promise) => promise,
      setBlockedApps() {},
      setProctoringOk() {},
      postJsonKeepalive: c.postJsonKeepalive,
      authHeaders: () => ({}),
      API_URL: "https://fixture.invalid",
      Date,
      setInterval: (fn) => (intervals.push(fn), 1),
      clearInterval() {},
      window: { __TAURI__: c.bridge },
    });
    await flush();
    intervals[0]?.();
    await flush();
    if (over) {
      assert.deepEqual(c.native, []);
      assert.deepEqual(c.posted, []);
    } else {
      assert.deepEqual(c.posted, ["blocked_app_started"]);
      assert.ok(c.native.some(([command]) => command === "scan_processes"));
    }
  });

  test(`${when}: a second screen ${over ? "is not looked for" : "is reported"}`, async () => {
    const c = channels();
    runEffect('"count_monitors"', {
      entryReady: true,
      bellRung: false,
      contestId: "contest-1",
      sittingOverRef,
      extraScreensReportedRef: { current: false },
      setMonitorCount() {},
      reportViolation: c.reportViolation,
      setInterval: () => 1,
      clearInterval() {},
      window: { __TAURI__: c.bridge },
    });
    await flush();
    assert.deepEqual(c.queued, over ? [] : ["extra_display"]);
    assert.equal(c.native.length, over ? 0 : 1);
  });

  test(`${when}: copying from the statement ${over ? "is not recorded" : "is one record"}`, () => {
    const c = channels();
    const listeners = {};
    class Element {}
    const anchor = Object.assign(new Element(), { closest: () => ({}) });
    runEffect('reportStatementCopy("copy")', {
      contestId: "contest-1",
      sittingOverRef,
      lastStatementCopyRef: { current: 0 },
      Date,
      String,
      Element,
      recordProctorSignal,
      signalDeps: c.signalDeps,
      document: {
        addEventListener: (type, fn) => (listeners[type] = fn),
        removeEventListener() {},
      },
      window: {
        getSelection: () => ({ isCollapsed: false, anchorNode: anchor, toString: () => "sample" }),
        __TAURI__: c.bridge,
      },
    });
    listeners.copy();
    assert.deepEqual(
      [...c.native, ...c.queued],
      over ? [] : [["log_proctoring_event", "clipboard_copy"]]
    );
  });

  test(`${when}: a media change ${over ? "raises no incident" : "raises one incident"}`, () => {
    const c = channels();
    const logMediaToggle = run(
      findFunction("logMediaToggle"),
      {
        sessionId: "session-1",
        contestId: "contest-1",
        sittingOverRef,
        postJsonKeepalive: c.postJsonKeepalive,
        authHeaders: () => ({}),
        API_URL: "https://fixture.invalid",
        Date,
        window: { __TAURI__: c.bridge },
      },
      "return logMediaToggle;"
    );
    // Releasing the camera at teardown drops the microphone track too.
    logMediaToggle("mic", false, "after the device disconnected");
    assert.deepEqual(c.posted, over ? [] : ["media_toggle_off"]);
    assert.equal(c.native.length, over ? 0 : 1);
  });

  test(`${when}: a wake ${over ? "is not an incident, and earlier ones are still delivered" : "is queued as an incident"}`, async () => {
    const enqueued = [];
    let stopped = 0;
    let onEvent;
    const cleanup = runEffect("createWakeIncidentDelivery", {
      sessionId: "session-1",
      contestId: "contest-1",
      sittingOverRef,
      createWakeIncidentDelivery: () => ({
        enqueue: (body) => enqueued.push(body.category),
        stop: () => void stopped++,
      }),
      subscribeAuthChanges: () => () => {},
      listen: (_name, handler) => ((onEvent = handler), Promise.resolve(() => {})),
      retryBeatRef: { current() {} },
      postJsonKeepalive() {},
      authHeaders: () => ({}),
      API_URL: "https://fixture.invalid",
      Date,
      console,
    });
    onEvent({ kind: "system_woke", detail: "", payload: { slept_secs: 30 } });
    assert.deepEqual(enqueued, over ? [] : ["system_sleep"]);
    // PR #528's retention: ending the sitting must not empty the queue of
    // incidents raised before it. Only leaving the room stops delivery.
    assert.equal(stopped, 0);
    cleanup();
    assert.equal(stopped, 1);
  });
}

test("a process scan still running when the exit teardown starts reports nothing", async () => {
  const c = channels();
  const sittingOverRef = { current: false };
  let answer;
  const bridge = {
    core: {
      invoke: (command, args) => {
        c.native.push([command, args?.kind ?? null]);
        return command === "scan_processes"
          ? new Promise((resolve) => (answer = resolve))
          : Promise.resolve();
      },
    },
  };
  let blocked = null;
  runEffect('"scan_processes"', {
    entryReady: true,
    contestId: "contest-1",
    sessionId: "session-1",
    sittingOverRef,
    processScanInFlightRef: { current: false },
    activeViolationDetailRef: { current: "" },
    withTimeout: (promise) => promise,
    setBlockedApps: (apps) => (blocked = apps),
    setProctoringOk() {},
    postJsonKeepalive: c.postJsonKeepalive,
    authHeaders: () => ({}),
    API_URL: "https://fixture.invalid",
    Date,
    setInterval: () => 1,
    clearInterval() {},
    window: { __TAURI__: bridge },
  });
  await flush();
  assert.ok(answer, "the scan is waiting on the native answer");
  sittingOverRef.current = true; // Finish pressed; the device is being released.
  answer({ found: ["discord"], clean: false });
  await flush();
  assert.deepEqual(c.posted, [], "no incident for an app opened after the finish");
  assert.deepEqual(c.native, [["scan_processes", null]], "no violation either");
  assert.equal(blocked, null, "no blocked-app overlay over the finish receipt");
});

test("the exit teardown ends the sitting before it releases the camera or the device", async () => {
  const order = [];
  const sittingOverRef = { current: false };
  const runExitTeardown = run(
    findFunction("runExitTeardown"),
    {
      sittingOverRef,
      setViolationSession: (value) => order.push(`violation-session:${value}`),
      clearSetupHandoff() {},
      sessionStorage: {},
      readStoredSession: () => null,
      sessionId: "session-1",
      exitPhotoRef: {
        current: async () => void order.push(`photo:over=${sittingOverRef.current}`),
      },
      cameraClosedRef: { current: false },
      cameraSession: { release: () => order.push(`camera:over=${sittingOverRef.current}`) },
      cameraStreamRef: { current: {} },
      setCameraStream() {},
      releaseDeviceControls: async () => (
        order.push(`release:over=${sittingOverRef.current}`),
        { outcome: "confirmed" }
      ),
      releaseRestoreStatus: () => null,
      setRestoreStatus() {},
    },
    "return runExitTeardown;"
  );
  await runExitTeardown(false);
  assert.deepEqual(order, [
    // The webview queue stops taking reports for this session...
    "violation-session:null",
    // ...while what it already holds still leaves with the exit photo.
    "photo:over=true",
    "camera:over=true",
    "release:over=true",
  ]);
});

test("finishing stops native recording only after the device is released, confirmed or not", () => {
  const finish = findFunction("handleSubmitConfirmed");
  const teardown = finish.indexOf("await runExitTeardown(");
  const stop = finish.indexOf("stopNativeRecording(window.__TAURI__)");
  assert.ok(teardown > 0 && stop > teardown, "stop native recording after the teardown");
  assert.match(finish.slice(teardown, stop), /finally \{/, "also when the finish is not confirmed");
  // Leaving without finishing keeps the binding: that sitting can be resumed.
  assert.doesNotMatch(findFunction("redirectAfterRelease"), /stopNativeRecording/);
  assert.doesNotMatch(findFunction("runExitTeardown"), /stopNativeRecording/);
});

test("stopNativeRecording asks the desktop to stop recording and tolerates no bridge", async () => {
  const calls = [];
  stopNativeRecording({
    core: {
      invoke: (command, args) => (calls.push([command, args]), Promise.reject(Error("old build"))),
    },
  });
  stopNativeRecording(undefined);
  await flush();
  assert.deepEqual(calls, [["stop_event_recording", undefined]]);
});

// C-05, the helper itself.
test("a signal goes to the native spool with its evidence, severity and time, and nowhere else", async () => {
  const native = [];
  const queued = [];
  recordProctorSignal(
    {
      kind: "focus_loss",
      severity: "warning",
      detail: "window_blur",
      evidence: { source: "window_blur" },
    },
    {
      bridge: {
        core: { invoke: (command, args) => (native.push([command, args]), Promise.resolve()) },
      },
      queue: (event) => queued.push(event),
      now: () => 1234,
    }
  );
  await flush();
  assert.deepEqual(native, [
    [
      "log_proctoring_event",
      {
        kind: "focus_loss",
        detail: "window_blur",
        timestamp: 1234,
        payload: { source: "window_blur", severity: "warning" },
      },
    ],
  ]);
  assert.deepEqual(queued, []);
});

test("without a bridge, or when the native write fails, the webview queue carries the signal once", async () => {
  const signal = { kind: "focus_loss", severity: "warning", detail: "d", evidence: { a: 1 } };
  const queued = [];
  const queue = (event) => queued.push(event);
  recordProctorSignal(signal, { bridge: undefined, queue });
  recordProctorSignal(signal, {
    bridge: { core: { invoke: () => Promise.reject(Error("recorder stopped")) } },
    queue,
  });
  recordProctorSignal(signal, {
    bridge: {
      core: {
        invoke: () => {
          throw Error("bridge gone");
        },
      },
    },
    queue,
  });
  await flush();
  assert.deepEqual(queued, [signal, signal, signal]);
});

test("a routine sample without a severity is recorded natively and never queued", async () => {
  const queued = [];
  const native = [];
  const sample = { kind: "presence_ok", detail: "ok", evidence: { faces: 1 } };
  recordProctorSignal(sample, { bridge: undefined, queue: (event) => queued.push(event) });
  recordProctorSignal(sample, {
    bridge: {
      core: { invoke: (_c, args) => (native.push(args.payload), Promise.reject(Error("x"))) },
    },
    queue: (event) => queued.push(event),
  });
  await flush();
  assert.deepEqual(queued, []);
  assert.deepEqual(native, [{ faces: 1 }]);
});

test("no detector in the room writes the same incident to both uploaders", () => {
  // Every native write that is also a webview-queue write for the same kind
  // has to go through recordProctorSignal instead.
  for (const file of ["./client.tsx", "./editor-pane.tsx"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, /invoke\("log_violation", \{\s*kind: "focus_loss"/, file);
    assert.doesNotMatch(text, /enqueueViolation\(/, file);
    for (const kind of ["focus_loss", "clipboard_copy"]) {
      assert.doesNotMatch(
        text,
        new RegExp(`reportViolation\\(\\{\\s*kind: "${kind}"`),
        `${file}: ${kind} must use recordProctorSignal`
      );
    }
  }
  const pane = readFileSync(new URL("./editor-pane.tsx", import.meta.url), "utf8");
  const logClipboard = /function logClipboardEvent[\s\S]*?\n}\n/.exec(pane)[0];
  assert.match(logClipboard, /recordProctorSignal\(/);
  assert.doesNotMatch(logClipboard, /reportViolation\(\{|invoke\("log_proctoring_event"/);
});
