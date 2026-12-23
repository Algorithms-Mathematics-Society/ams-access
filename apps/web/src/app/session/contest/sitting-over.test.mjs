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
import {
  recordProctorSignal,
  setNativeStreamSession,
  stopNativeRecording,
} from "./proctor-signal.ts";
import { LEGACY_STORAGE_KEY, ViolationQueue } from "../../../lib/violation-queue-core.ts";
import { createBlockedAppIncidents } from "./blocked-app-incidents.ts";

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
    signalDeps: () => (
      setNativeStreamSession("session-1"),
      { bridge, session: "session-1", enqueue: (_session, event) => queued.push(event.kind) }
    ),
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
      performance: { now: () => 5_000 },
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
      blockedAppIncidentsRef: { current: createBlockedAppIncidents() },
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
      performance: { now: () => 5_000 },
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
    blockedAppIncidentsRef: { current: createBlockedAppIncidents() },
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

// Review round 3, F6 (K6e): the room never sends an incident to a session
// path it does not have. A scan before hydration and one after, through the
// real scan effect, share one reporter as the room does.
test("no incident is ever posted to /sessions/unregistered/", async () => {
  const urls = [];
  const reporter = createBlockedAppIncidents();
  const scanOnce = async (sessionId) => {
    const intervals = [];
    runEffect('"scan_processes"', {
      entryReady: true,
      contestId: "contest-1",
      sessionId,
      sittingOverRef: { current: false },
      processScanInFlightRef: { current: false },
      activeViolationDetailRef: { current: "" },
      blockedAppIncidentsRef: { current: reporter },
      withTimeout: (promise) => promise,
      setBlockedApps() {},
      setProctoringOk() {},
      postJsonKeepalive: async (url) => (urls.push(url), { ok: true }),
      authHeaders: () => ({}),
      API_URL: "https://fixture.invalid",
      Date,
      setInterval: (fn) => (intervals.push(fn), 1),
      clearInterval() {},
      window: {
        __TAURI__: {
          core: {
            invoke: (command) =>
              Promise.resolve(
                command === "scan_processes" ? { found: ["discord"], clean: false } : undefined
              ),
          },
        },
      },
    });
    await flush();
  };
  await scanOnce(null); // before the solo load sets the session id
  assert.deepEqual(urls, []);
  await scanOnce("session-1");
  assert.deepEqual(urls, ["https://fixture.invalid/participant/sessions/session-1/incidents"]);
  assert.ok(urls.every((url) => !url.includes("/sessions/unregistered/")));
  assert.doesNotMatch(findEffect('"scan_processes"'), /unregistered/);
});

test("the exit teardown ends the sitting before it releases the camera or the device", async () => {
  const order = [];
  const sittingOverRef = { current: false };
  const runExitTeardown = run(
    findFunction("runExitTeardown"),
    {
      sittingOverRef,
      setViolationSession: (value) => order.push(`violation-session:${value}`),
      setNativeStreamSession: (value) => order.push(`native-stream:${value}`),
      endNativeWatchers: async () => void order.push("native-watchers-ended"),
      window: {},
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
    "native-stream:null",
    // ...native watchers fall silent before anything is released...
    "native-watchers-ended",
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
  // Leaving without finishing disarms instead (after a flush), see redirectAfterRelease.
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

// C-05, the helper itself. Every signal carries one client_event_id, so a
// native write and the webview can claim it (only one of them sends it).
const sitting = (overrides = {}) => {
  const native = [];
  const queued = [];
  const deps = {
    bridge: {
      core: { invoke: (command, args) => (native.push([command, args]), Promise.resolve()) },
    },
    session: "session-1",
    enqueue: (session, event) => queued.push([session, event]),
    now: () => 1234,
    newId: () => "event-1",
    ...overrides,
  };
  return { native, queued, deps };
};
const signal = { kind: "focus_loss", severity: "warning", detail: "d", evidence: { a: 1 } };
const withId = {
  ...signal,
  evidence: { a: 1, client_event_id: "event-1" },
  occurred_at: new Date(1234).toISOString(),
};

test("a signal goes to the armed native spool with its evidence, severity, time and id, and nowhere else", async () => {
  setNativeStreamSession("session-1");
  const h = sitting();
  recordProctorSignal(signal, h.deps);
  await flush();
  assert.deepEqual(h.native, [
    [
      "log_proctoring_event",
      {
        kind: "focus_loss",
        detail: "d",
        timestamp: 1234,
        payload: { a: 1, client_event_id: "event-1", severity: "warning" },
      },
    ],
  ]);
  assert.deepEqual(h.queued, []);
});

test("without an armed native stream, or when the native write fails, the webview queue carries it once for its session", async () => {
  // Not armed: no bridge, the room's configure failed, or another session's.
  for (const armed of [null, "another-session"]) {
    setNativeStreamSession(armed);
    const h = sitting();
    recordProctorSignal(signal, h.deps);
    recordProctorSignal(signal, { ...h.deps, bridge: undefined });
    await flush();
    assert.deepEqual(h.native, []);
    assert.deepEqual(h.queued, [
      ["session-1", withId],
      ["session-1", withId],
    ]);
  }
  setNativeStreamSession("session-1");
  for (const invoke of [
    () => Promise.reject(Error("Recorded locally only: no session is armed for upload")),
    () => {
      throw Error("bridge gone");
    },
  ]) {
    const h = sitting({ bridge: { core: { invoke } } });
    recordProctorSignal(signal, h.deps);
    await flush();
    assert.deepEqual(h.queued, [["session-1", withId]]);
  }
});

// Review round 2, item 5a: a native write still pending at the timeout is
// settled by a claim on its id, so exactly one copy reaches the server in
// every interleaving the claim can decide. The fake recorder below keeps the
// same first-claim-wins registry as lib.rs (claim_event / claim_for_webview).
function claimingRecorder({ claim = "answer" } = {}) {
  const claims = new Map();
  const persisted = [];
  let job;
  const take = (id, who) => {
    if (claims.has(id)) return claims.get(id) === who;
    claims.set(id, who);
    return true;
  };
  const bridge = {
    core: {
      invoke: (command, args) => {
        if (command === "claim_for_webview") {
          if (claim === "reject") return Promise.reject(Error("old build"));
          if (claim === "hang") return new Promise(() => {});
          return Promise.resolve(take(args.id, "webview"));
        }
        // log_proctoring_event: the recorder job runs when the test says so.
        return new Promise((resolve, reject) => {
          job = {
            claim: () => take(args.payload.client_event_id, "recorder"),
            finish: (ok = true) => {
              if (!take(args.payload.client_event_id, "recorder"))
                return reject(Error("Not recorded: the webview queued this signal itself"));
              if (!ok) return reject(Error("append audit event: disk full"));
              persisted.push(args.payload.client_event_id);
              resolve();
            },
          };
        });
      },
    },
  };
  return { bridge, persisted, job: () => job };
}
const late = async (deps, run) => {
  const queued = [];
  recordProctorSignal(signal, {
    session: "session-1",
    enqueue: (session, event) => queued.push([session, event.evidence.client_event_id]),
    newId: () => "event-1",
    timeoutMs: 5,
    claimTimeoutMs: 5,
    ...deps,
  });
  await run();
  await new Promise((done) => setTimeout(done, 30));
  return queued;
};
const tick = () => new Promise((done) => setTimeout(done, 20));

test("the native write finishes before the timeout: the native copy only", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = await late({ bridge: r.bridge }, async () => r.job().finish());
  assert.deepEqual([r.persisted, queued], [["event-1"], []]);
});

test("the webview claims first: it queues the signal and the recorder does not write it", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = await late({ bridge: r.bridge }, async () => {
    await tick(); // the timer fires and the claim is won
    r.job().finish(); // the recorder job runs late
  });
  assert.deepEqual([r.persisted, queued], [[], [["session-1", "event-1"]]]);
});

test("the recorder already holds it: the native copy stands and nothing is queued", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = await late({ bridge: r.bridge }, async () => {
    r.job().claim(); // the recorder has started writing
    await tick(); // the timer fires; the claim is lost
    r.job().finish();
  });
  assert.deepEqual([r.persisted, queued], [["event-1"], []]);
});

test("the recorder held it and then failed to write: the webview queues it once", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = await late({ bridge: r.bridge }, async () => {
    r.job().claim();
    await tick();
    r.job().finish(false);
  });
  assert.deepEqual([r.persisted, queued], [[], [["session-1", "event-1"]]]);
});

// Review round 3, F3: a routine sample is never claimed, so a slow native
// write still lands (it has no webview copy to fall back to).
test("a routine sample whose native write is late is still written, once", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const claims = [];
  const invoke = r.bridge.core.invoke;
  r.bridge.core.invoke = (command, args) => (claims.push(command), invoke(command, args));
  const queued = [];
  recordProctorSignal(
    { kind: "presence_ok", detail: "ok", evidence: { faces: 1 } },
    {
      bridge: r.bridge,
      session: "session-1",
      enqueue: (s, e) => queued.push([s, e.evidence.client_event_id]),
      newId: () => "sample-1",
      timeoutMs: 5,
      claimTimeoutMs: 5,
    }
  );
  await tick();
  r.job().finish();
  await tick();
  assert.deepEqual([r.persisted, queued], [["sample-1"], []]);
  assert.deepEqual(claims, ["log_proctoring_event"], "never claimed");
});

// Review round 3, F4: the recorder took the signal and its write hangs; at
// the give-up deadline the webview queues it (a late write would be the one
// accepted duplicate).
test("the recorder holds it and its write never finishes: the webview queues it at the deadline", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = await late({ bridge: r.bridge, giveUpMs: 60 }, async () => {
    r.job().claim(); // the recorder has started writing, and hangs
    await tick(); // the timer fires; the claim is lost
    await new Promise((done) => setTimeout(done, 80));
  });
  assert.deepEqual([r.persisted, queued], [[], [["session-1", "event-1"]]]);
});

// Review round 3, F6 (JN3): a rejected claim queues at once, not only when
// the claim timeout passes.
test("a rejected claim queues the signal at once", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder({ claim: "reject" });
  const queued = await late({ bridge: r.bridge, claimTimeoutMs: 10_000 }, tick);
  assert.deepEqual(queued, [["session-1", "event-1"]]);
});

test("a claim that fails or hangs queues the signal anyway (a duplicate beats a loss)", async () => {
  setNativeStreamSession("session-1");
  for (const claim of ["reject", "hang"]) {
    const r = claimingRecorder({ claim });
    const queued = await late({ bridge: r.bridge }, tick);
    assert.deepEqual(queued, [["session-1", "event-1"]], claim);
  }
});

// Review round 2, item 6: the webview copy is stamped with the time the
// signal was raised, not the time the fallback queued it (3 s or more later).
test("a queued fallback carries the time the signal was raised", async () => {
  setNativeStreamSession("session-1");
  const r = claimingRecorder();
  const queued = [];
  let clock = 1_000;
  recordProctorSignal(signal, {
    bridge: r.bridge,
    session: "session-1",
    enqueue: (_session, event) => queued.push(event.occurred_at),
    now: () => clock,
    newId: () => "event-1",
    timeoutMs: 5,
    claimTimeoutMs: 5,
  });
  clock = 9_000; // the fallback runs much later
  await tick();
  assert.deepEqual(queued, [new Date(1_000).toISOString()]);
  // And through the real queue, which keeps a given occurred_at.
  const { api } = webviewQueue();
  const stored = [];
  api.setActiveSession("session-T");
  setNativeStreamSession(null);
  recordProctorSignal(signal, {
    bridge: undefined,
    session: "session-T",
    enqueue: (session, event) => (stored.push(event.occurred_at), api.enqueueFor(session, event)),
    now: () => 2_000,
    newId: () => "event-2",
  });
  assert.deepEqual(stored, [new Date(2_000).toISOString()]);
});

test("a routine sample without a severity is recorded natively and never queued", async () => {
  setNativeStreamSession("session-1");
  const sample = { kind: "presence_ok", detail: "ok", evidence: { faces: 1 } };
  const h = sitting({
    bridge: {
      core: { invoke: (_c, args) => (h.native.push(args.payload), Promise.reject(Error("x"))) },
    },
  });
  recordProctorSignal(sample, h.deps);
  recordProctorSignal(sample, { ...h.deps, bridge: undefined });
  await flush();
  assert.deepEqual(h.queued, []);
  assert.deepEqual(h.native, [{ faces: 1, client_event_id: "event-1" }]);
});

// Review round 2, nit: before the room's configure resolves (setup already
// armed the same session), routine samples still reach the native spool.
test("a routine sample is written natively even before the room's own configure resolves", async () => {
  setNativeStreamSession(null);
  const sample = { kind: "presence_ok", detail: "ok", evidence: { faces: 1 } };
  const h = sitting();
  recordProctorSignal(sample, h.deps);
  await flush();
  assert.deepEqual(
    h.native.map(([command]) => command),
    ["log_proctoring_event"]
  );
  assert.deepEqual(h.queued, []);
});

test("a signal raised with no session running (after Finish) records nothing anywhere", async () => {
  setNativeStreamSession("session-1");
  const h = sitting({ session: null });
  recordProctorSignal(signal, h.deps);
  await flush();
  assert.deepEqual([h.native, h.queued], [[], []]);
});

// V-01: the real webview queue module, as the room wires it. A native write
// that fails late goes to the session that raised the signal.
function webviewQueue() {
  const text = readFileSync(new URL("../../../lib/violation-queue.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("queue.ts", text, ts.ScriptTarget.Latest, true);
  const body = tree.statements
    .filter((node) => !ts.isImportDeclaration(node))
    .map((node) => node.getText(tree))
    .join("\n")
    .replace(/\bexport /g, "");
  const uploads = [];
  const api = new Function(
    "ViolationQueue",
    "LEGACY_STORAGE_KEY",
    "reportEvents",
    "localStorage",
    `${transpile(body)}; return { report, setActiveSession, currentSession, enqueueFor, flush };`
  )(
    ViolationQueue,
    LEGACY_STORAGE_KEY,
    async (session, events) => void uploads.push([session, events.map((e) => e.detail)]),
    memoryStorage()
  );
  return { api, uploads };
}
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}
const lateFailure = () => {
  let reject;
  const bridge = { core: { invoke: () => new Promise((_, r) => (reject = r)) } };
  return { bridge, fail: () => reject(Error("native recorder failed")) };
};
const roomDeps = (api, bridge) => ({
  bridge,
  session: api.currentSession(),
  enqueue: api.enqueueFor,
});

test("a pre-Finish signal whose native write fails after Finish is still delivered for its session", async () => {
  const { api, uploads } = webviewQueue();
  api.setActiveSession("session-A");
  setNativeStreamSession("session-A");
  const native = lateFailure();
  recordProctorSignal({ ...signal, detail: "before finish" }, roomDeps(api, native.bridge));
  api.setActiveSession(null); // Finish.
  setNativeStreamSession(null);
  recordProctorSignal({ ...signal, detail: "after finish" }, roomDeps(api, native.bridge));
  native.fail();
  await new Promise((done) => setImmediate(done));
  await flush();
  assert.deepEqual(uploads, [["session-A", ["before finish"]]]);
});

test("a late native failure from candidate A is never queued or sent under candidate B", async () => {
  const { api, uploads } = webviewQueue();
  api.setActiveSession("session-A");
  setNativeStreamSession("session-A");
  const native = lateFailure();
  recordProctorSignal({ ...signal, detail: "A's signal" }, roomDeps(api, native.bridge));
  api.setActiveSession(null);
  api.setActiveSession("session-B"); // The next candidate is in.
  native.fail();
  await new Promise((done) => setImmediate(done));
  await api.flush("session-B");
  assert.deepEqual(uploads, [["session-A", ["A's signal"]]]);
});

test("the room reads the signal's session when it is raised and queues for that session", () => {
  assert.match(
    source,
    /const signalDeps = \(\) => \(\{\s*bridge: window\.__TAURI__,\s*session: currentViolationSession\(\),\s*enqueue: enqueueViolationFor,/
  );
  const pane = readFileSync(new URL("./editor-pane.tsx", import.meta.url), "utf8");
  assert.match(pane, /session: currentSession\(\),\s*enqueue: enqueueFor,/);
});

test("a native stream the room could not arm is logged and leaves signals on the webview queue", async () => {
  for (const ok of [true, false]) {
    const armed = [];
    const warnings = [];
    runEffect("native event upload not armed", {
      sessionId: "session-1",
      redirectInFlightRef: { current: false },
      pendingRedirect: null,
      API_URL: "https://fixture.invalid",
      participantToken: () => "token",
      storedDeviceId: () => "device",
      setNativeStreamSession: (value) => armed.push(value),
      console: { warn: (...args) => warnings.push(args[0]) },
      window: {
        __TAURI__: {
          core: {
            invoke: () => (ok ? Promise.resolve() : Promise.reject(Error("timed out"))),
          },
        },
      },
    });
    await flush();
    assert.deepEqual(armed, [ok ? "session-1" : null]);
    assert.equal(warnings.length, ok ? 0 : 1);
  }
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

// Review item 4: setup wrote the network gate incident and lockdown_failed to
// both native streams, and face calibration re-recorded a rejection that
// save_face_image already records. Each is one record now.
test("setup records each incident once, through the proctoring stream", () => {
  const dir = new URL("../onboarding/", import.meta.url);
  const page = readFileSync(new URL("page.tsx", dir), "utf8");
  const face = readFileSync(new URL("components/stages/Stage8_FaceCalibration.tsx", dir), "utf8");
  for (const [name, text] of [
    ["onboarding/page.tsx", page],
    ["Stage8_FaceCalibration.tsx", face],
  ])
    assert.doesNotMatch(text, /"log_violation"/, name);
  // The network gate's one record still says when it is a violation.
  assert.match(
    page,
    /kind: gate\.eventKind,[\s\S]{0,300}\.\.\.\(gate\.violation && \{ severity: "warning" \}\)/
  );
  assert.equal(page.match(/kind: "lockdown_failed"/g)?.length, 1);
});

test("leaving the window is still recorded after the computer's clock was set back", () => {
  const c = channels();
  const listeners = {};
  let sinceLoad = 5_000;
  let wall = 1_800_000_000_000;
  runEffect('reportFocusLoss("window_blur")', {
    entryReady: true,
    contestId: "contest-1",
    sittingOverRef: { current: false },
    lastFocusLossRef: { current: 0 },
    performance: { now: () => sinceLoad },
    Date: { now: () => wall },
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
  listeners.blur();
  sinceLoad += 2_000;
  wall -= 60 * 60 * 1000;
  listeners.blur();
  assert.equal(c.native.length + c.queued.length, 2, "one per switch, whatever the clock says");
});
