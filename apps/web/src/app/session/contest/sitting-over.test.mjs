import { roomSource } from "./room-source.mjs";
// C-02: once the exit teardown has started (the device is being released and
// the finish receipt is about to show) nothing more is recorded against the
// session. The detectors are lifted out of client.tsx and run unmodified in
// the receipt's state.
// C-05: while the sitting is on, one incident makes one server-bound record.
import { createStandInNote } from "./stand-in-note.ts";
import { RESUME_SETUP_KEY, scannedCamera } from "../onboarding/resume-setup.ts";
import test from "node:test";
import {
  STORAGE_KEYS,
  closedWithContest,
  finishedContestKey,
} from "../../../constants/storage-keys.ts";
import { finishReceiptView } from "./contest-confidence.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  closeSignals,
  eventClock,
  recordProctorSignal,
  setNativeStreamSession,
  stopNativeRecording,
} from "./proctor-signal.ts";
import { LEGACY_STORAGE_KEY, ViolationQueue } from "../../../lib/violation-queue-core.ts";
import { createBlockedAppIncidents } from "./blocked-app-incidents.ts";
import { createFocusLeave, NATIVE_WORD_MS } from "./focus-leave.ts";
import { createStaffEvents } from "../../../lib/staff-events.ts";
import { watchClockAfterSleep } from "../../../lib/server-clock-wake.ts";
import {
  createAllowances,
  DISPLAY_NOTE_ONLY,
  permitPrograms,
  rememberAllowances,
} from "../../../lib/contest-allowances.ts";
import { couldNotLook } from "../../../lib/program-scan.ts";

const ts = createRequire(import.meta.url)("typescript");
const source = roomSource();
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
    postJsonKeepalive: (url, body) => (posted.push(body.category), Promise.resolve({ ok: true })),
  };
}
/** The room's own staff events, over the real recorder. */
function staffFor(c, { now = () => 1_800_000_000_000 } = {}) {
  return createStaffEvents({
    now: () => ({ ms: now(), clock: "server" }),
    ready: () => true,
    checks: { camera: 5_000, displays: 10_000 },
    record: ({ sentence, ...event }) =>
      recordProctorSignal({ ...event, detail: sentence }, c.signalDeps()),
  });
}
const memory = (entries = {}) => {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
};
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const screens = (c, sittingOverRef, { told = [], store = memory(), grants = [] } = {}) => ({
  entryReady: true,
  bellRung: false,
  contestId: "contest-1",
  sittingOverRef,
  allowancesRef: { current: null },
  createAllowances,
  DISPLAY_NOTE_ONLY,
  localStorage: store,
  fetchOrganizerOverrides: async () => grants,
  API_URL: "https://fixture.invalid",
  storedDeviceId: () => "device",
  participantToken: () => "token",
  serverNow: () => 0,
  staffEvents: staffFor(c),
  setMonitorCount: (count) => told.push(count),
  setCameraWaived() {},
  setInterval: () => 1,
  clearInterval() {},
  window: { __TAURI__: c.bridge },
});

test("a second screen that staff permitted is no incident, and the candidate reads nothing", async () => {
  const kept = (checks) =>
    memory({ ams_contest_allowances: JSON.stringify({ contestId: "contest-1", checks }) });
  for (const allowed of [
    // Known from setup, and given only now.
    { store: kept(["external_display"]) },
    { grants: [{ check_kind: "external_display" }] },
  ]) {
    const c = channels();
    const told = [];
    runEffect('"count_monitors"', screens(c, { current: false }, { told, ...allowed }));
    await flush();
    assert.deepEqual(c.native, [["count_monitors", null]]);
    assert.deepEqual(told, [1]);
  }
  // The contest wants a note only: staff read it, the candidate nothing.
  const c = channels();
  const told = [];
  const store = kept([DISPLAY_NOTE_ONLY]);
  runEffect('"count_monitors"', screens(c, { current: false }, { told, store }));
  await flush();
  assert.deepEqual(c.native.at(-1), ["log_proctoring_event", "extra_display"]);
  assert.deepEqual(told, [1]);
  // Another permission does not cover a screen.
  const other = channels();
  runEffect('"count_monitors"', screens(other, { current: false }, { store: kept(["camera"]) }));
  await flush();
  assert.deepEqual(other.native.at(-1), ["log_proctoring_event", "extra_display"]);
});

for (const over of [true, false]) {
  const when = over ? "after the exit teardown" : "during the sitting";
  const sittingOverRef = { current: over };

  test(`${when}: a missing camera is ${over ? "not recorded" : "one record, however long it lasts"}`, () => {
    const c = channels();
    const timers = [];
    let now = 1_800_000_000_000;
    runEffect("cameraFailureReason(cameraError)", {
      cameraStream: null,
      cameraError: "No camera was found.",
      cameraFailureReason: () => "device_missing",
      sessionId: "session-1",
      contestId: "contest-1",
      sittingOverRef,
      PRESENCE_SAMPLE_MS: 5_000,
      staffEvents: staffFor(c, { now: () => now }),
      setInterval: (fn) => (timers.push(fn), timers.length),
      clearInterval() {},
    });
    const looks = (count) => {
      for (let i = 0; i < count; i++, now += 5_000) timers[0]?.();
    };
    looks(6);
    assert.equal(c.native.length, 0, "not yet: it may still be starting");
    looks(1);
    assert.equal(c.native.length, over ? 0 : 1, "sooner than before, which was up to 90 seconds");
    looks(1000);
    assert.equal(c.native.length, over ? 0 : 1);
  });

  const leaveRoom = (c, more = {}) => {
    const listeners = {};
    const timers = [];
    const cleanup = runEffect('leave.left("window_blur")', {
      entryReady: true,
      sessionId: "session-1",
      contestId: "contest-1",
      sittingOverRef,
      focusLeaveRef: { current: null },
      staffEvents: { isOver: () => more.bell === true },
      createFocusLeave: (deps) => createFocusLeave({ ...deps, ...more.deps }),
      currentViolationSession: () => "session-1",
      nativeStreamArmed: () => more.armed !== false,
      eventClock,
      listen: async (_name, handler) => ((listeners.native = handler), () => {}),
      recordProctorSignal,
      signalDeps: c.signalDeps,
      document: { hidden: false, addEventListener() {}, removeEventListener() {} },
      window: {
        localStorage: memory(),
        addEventListener: (type, fn) => (listeners[type] = fn),
        removeEventListener() {},
        __TAURI__: c.bridge,
      },
    });
    return { listeners, timers, cleanup };
  };
  test(`${when}: leaving the window ${over ? "is not recorded" : "is one incident"}`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // C-05: one alt-tab, one server-bound record, not one per uploader.
    const c = channels();
    const { listeners } = leaveRoom(c);
    listeners.blur();
    t.mock.timers.tick(NATIVE_WORD_MS);
    assert.deepEqual(
      [...c.native, ...c.queued],
      over ? [] : [["log_proctoring_event", "focus_loss"]]
    );
    // Where the desktop side has told it, the page is silent.
    const known = channels();
    const second = leaveRoom(known);
    second.listeners.blur();
    second.listeners.native({ kind: "exam_left", leaving: "a1", since_ms_ago: 20, ms_ago: 5 });
    t.mock.timers.tick(60_000);
    assert.deepEqual([...known.native, ...known.queued], []);
    // It noticed, but its record would never be sent.
    const alone = channels();
    const third = leaveRoom(alone, { armed: false });
    third.listeners.blur();
    third.listeners.native({ kind: "exam_left", leaving: "a1", since_ms_ago: 20, ms_ago: 5 });
    t.mock.timers.tick(NATIVE_WORD_MS);
    assert.equal(alone.native.length, over ? 0 : 1);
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
      allowancesRef: { current: null },
      blockedAppIncidentsRef: { current: createBlockedAppIncidents(staffFor(c)) },
      staffEvents: staffFor(c),
      couldNotLook,
      PROGRAM_SCAN_MS: 5_000,
      askNativeCoverage: async () => [],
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
      assert.deepEqual(c.posted, [], "nobody is called before the candidate could close it");
      assert.deepEqual(
        c.native.filter(([command]) => command === "log_proctoring_event"),
        [["log_proctoring_event", "blocked_app_started"]],
        "recorded at the first scan, and once"
      );
    }
  });

  test(`${when}: a second screen ${over ? "is not looked for" : "is reported"}`, async () => {
    const c = channels();
    const told = [];
    runEffect('"count_monitors"', screens(c, sittingOverRef, { told }));
    await flush();
    assert.deepEqual(
      c.native,
      over
        ? []
        : [
            ["count_monitors", null],
            ["log_proctoring_event", "extra_display"],
          ]
    );
    assert.deepEqual(told, over ? [] : [2]);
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

  test(`${when}: a media change ${over ? "is not recorded" : "is recorded, and calls nobody"}`, () => {
    const c = channels();
    const logMediaToggle = run(
      findFunction("logMediaToggle"),
      { contestId: "contest-1", sittingOverRef, staffEvents: staffFor(c) },
      "return logMediaToggle;"
    );
    // Releasing the camera at teardown drops the microphone track too.
    logMediaToggle("mic", false, "after the device disconnected");
    logMediaToggle("camera", false);
    logMediaToggle("camera", true);
    assert.deepEqual(
      c.native,
      over
        ? []
        : [
            ["log_proctoring_event", "media_toggle"],
            ["log_proctoring_event", "check_unavailable"],
          ],
      "the camera's end comes with its next picture"
    );
  });

  test(`${when}: a wake ${over ? "asks for nothing" : "asks for the right time"}`, async () => {
    let beats = 0;
    let onEvent;
    const stop = runEffect('"system_woke"', {
      watchClockAfterSleep,
      sessionId: "session-1",
      sittingOverRef,
      listen: (_name, handler) => ((onEvent = handler), Promise.resolve(() => {})),
      retryBeatRef: { current: () => void beats++ },
      nativeStreamArmed: () => true,
    });
    onEvent({ kind: "system_woke" });
    onEvent({ kind: "focus_loss" });
    assert.equal(beats, over ? 0 : 1);
    stop();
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
    allowancesRef: { current: null },
    blockedAppIncidentsRef: { current: createBlockedAppIncidents(staffFor(c)) },
    staffEvents: staffFor(c),
    couldNotLook,
    PROGRAM_SCAN_MS: 5_000,
    askNativeCoverage: async () => [],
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
  assert.deepEqual(c.native, [["scan_processes", null]], "no record either");
  assert.equal(blocked, null, "no blocked-app overlay over the finish receipt");
});

test("the exit teardown ends the sitting before it releases the camera or the device", async () => {
  const order = [];
  const sittingOverRef = { current: false };
  const runExitTeardown = run(
    findFunction("runExitTeardown"),
    {
      sittingOverRef,
      focusLeaveRef: { current: { close: () => order.push("focus-closed") } },
      staffEvents: { close: () => order.push("staff-events-closed") },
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
    // What is still open ends while the session can take it...
    "focus-closed",
    "staff-events-closed",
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

test("the finished mark for Home says how the session ended", async () => {
  // As the finish answers it, through to what Home reads.
  for (const [receipt, ended, closed] of [
    [{ confirmed: true }, "submitted", false],
    [{ closedByServer: true }, "closed", true],
    [{ terminated: true }, "terminated", false],
  ]) {
    const { view, settled } = finishReceiptView(receipt);
    const active = JSON.stringify({ id: "session-1", contest_id: "contest" });
    const store = new Map([["active", active]]);
    const runExitTeardown = run(
      findFunction("runExitTeardown"),
      {
        sittingOverRef: { current: true },
        setViolationSession() {},
        setNativeStreamSession() {},
        endNativeWatchers: async () => {},
        window: {},
        clearSetupHandoff() {},
        sessionStorage: {},
        readStoredSession: () => JSON.parse(active),
        sessionId: "session-1",
        ACTIVE_SESSION_KEY: "active",
        STORAGE_KEYS,
        finishedContestKey,
        currentParticipantUid: () => "asha",
        localStorage: {
          getItem: (key) => store.get(key) ?? null,
          setItem: (key, value) => store.set(key, value),
          removeItem: (key) => store.delete(key),
        },
        exitPhotoRef: { current: async () => {} },
        cameraClosedRef: { current: false },
        cameraSession: { release() {} },
        cameraStreamRef: { current: null },
        setCameraStream() {},
        releaseDeviceControls: async () => ({ outcome: "confirmed" }),
        releaseRestoreStatus: () => null,
        setRestoreStatus() {},
      },
      "return runExitTeardown;"
    );
    await runExitTeardown(!settled, undefined, view);
    const mark = store.get(finishedContestKey("asha", "contest"));
    assert.equal(JSON.parse(mark).id, "session-1");
    assert.equal(JSON.parse(mark).ended, ended);
    assert.equal(closedWithContest(mark), closed);
  }
  assert.match(findFunction("handleSubmitConfirmed"), /runExitTeardown\(!settled, undefined, view\)/);
  // The marks of 6.3.0 and older do not say it, and a damaged one says nothing.
  for (const mark of ['{"id":"s","confirmed_at":1}', "{}", "null", "x", ""])
    assert.equal(closedWithContest(mark), false, mark);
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
  evidence: { a: 1, v: 1, severity: "warning", client_event_id: "event-1" },
  occurred_at: new Date(1234).toISOString(),
};
// What every event gets from the recorder is new each time: checked, then left out.
const TAIL =
  / \[ams1 id=[0-9a-f]{8} episode=[0-9a-f]{12} state=single at=\S+Z clock=device run=[0-9a-f]{6}\]$/;
const plain = (event) => {
  assert.match(event.detail, TAIL);
  const { id, episode, state, at, clock, run, ...evidence } = event.evidence;
  assert.ok(id && episode && state && at && clock && run);
  return { ...event, detail: event.detail.replace(TAIL, ""), evidence };
};

test("a signal goes to the armed native spool with its evidence, severity, time and id, and nowhere else", async () => {
  setNativeStreamSession("session-1");
  const h = sitting();
  recordProctorSignal(signal, h.deps);
  await flush();
  const [[command, { payload: evidence, ...rest }], ...more] = h.native;
  assert.deepEqual([command, more], ["log_proctoring_event", []]);
  assert.deepEqual(plain({ ...rest, evidence }), {
    kind: "focus_loss",
    detail: "d",
    timestamp: 1234,
    evidence: withId.evidence,
  });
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
    assert.deepEqual(
      h.queued.map(([session, event]) => [session, plain(event)]),
      [
        ["session-1", withId],
        ["session-1", withId],
      ]
    );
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
    assert.deepEqual(
      h.queued.map(([session, event]) => [session, plain(event)]),
      [["session-1", withId]]
    );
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

test("one kind without end is cut off and said so; what is critical, and the end of what began, still goes out", async () => {
  setNativeStreamSession(null);
  const h = sitting({ bridge: undefined, session: "session-limit" });
  const many = (severity, evidence = {}) => {
    for (let i = 0; i < 100; i++)
      recordProctorSignal({ kind: "face_missing", severity, detail: "d", evidence }, h.deps);
  };
  const first = { episode: "aaaaaaaaaaaa", state: "start" };
  recordProctorSignal({ ...signal, kind: "face_missing", evidence: first }, h.deps);
  many("warning", { episode: "bbbbbbbbbbbb", state: "start" });
  const kinds = () => h.queued.map(([, event]) => event.kind);
  assert.equal(kinds().filter((kind) => kind === "face_missing").length, 40);
  const notes = h.queued.filter(([, event]) => event.kind === "check_unavailable");
  assert.equal(notes.length, 1);
  assert.match(notes[0][1].detail, / check=event_storage reason=limit_reached\]$/);
  const before = h.queued.length;
  many("critical");
  assert.equal(h.queued.length, before + 100);
  const end = (episode) =>
    recordProctorSignal(
      { kind: "face_missing", severity: "info", detail: "d", evidence: { episode, state: "end" } },
      h.deps
    );
  end("aaaaaaaaaaaa");
  assert.equal(h.queued.length, before + 101);
  // Another session has all of it again.
  recordProctorSignal({ ...signal, kind: "face_missing" }, { ...h.deps, session: "session-next" });
  assert.equal(kinds().at(-1), "face_missing");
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
    async (session, events) =>
      void uploads.push([session, events.map((e) => e.detail.replace(TAIL, ""))]),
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
      sittingOverRef: { current: false },
      bellRung: false,
      nativeStreamArmed: () => false,
      staffEvents: { isOver: () => false },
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
  const report = /function reportBlockedPaste[\s\S]*?\n}\n/.exec(pane)[0];
  assert.match(report, /recordProctorSignal\(/);
  assert.doesNotMatch(report, /invoke\(/);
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
    readFileSync(new URL("entry-network.ts", dir), "utf8"),
    /kind: gate\.eventKind,[\s\S]{0,300}\.\.\.\(gate\.violation && \{ severity: "warning" \}\)/
  );
  assert.equal(page.match(/kind: "lockdown_failed"/g)?.length, 1);
});

// The bell ends the exam, but the candidate stays in the room until they leave.
test("at the bell what is open gets its end, and after it nothing is recorded or asked", async () => {
  const c = channels();
  const sent = [];
  const deps = () => ({
    ...c.signalDeps(),
    bridge: undefined,
    enqueue: (_session, event) => sent.push([event.kind, event.evidence.state]),
  });
  const staffEvents = createStaffEvents({
    now: eventClock,
    ready: () => true,
    checks: { camera: 5_000 },
    record: ({ sentence, ...event }) => recordProctorSignal({ ...event, detail: sentence }, deps()),
  });
  const phone = { kind: "object_suspected", severity: "warning", sentence: "a", ended: "b" };
  let left = 0;
  const bell = (bellRung, sitting = { current: false }) =>
    runEffect("closeSignals(sessionId)", {
      bellRung,
      sessionId: "session-1",
      sittingOverRef: sitting,
      focusLeaveRef: { current: { close: () => void left++ } },
      staffEvents,
      closeSignals,
    });
  try {
    bell(false);
    staffEvents.openExam("session-1");
    staffEvents.seen(phone);
    bell(true);
    assert.deepEqual(sent, [
      ["object_suspected", "start"],
      ["object_suspected", "end"],
      ["check_coverage", "single"],
    ]);
    assert.equal(left, 1, "a leaving that is still open ends too");
    staffEvents.seen(phone);
    // Whoever raises it, also from the editor.
    const paste = (evidence = {}) =>
      recordProctorSignal(
        { kind: "clipboard_paste_blocked", severity: "critical", detail: "x", evidence },
        deps()
      );
    for (let i = 0; i < 60; i++) paste({ episode: "e1", state: "start" });
    paste({ episode: "e1", state: "end" });
    assert.equal(sent.length, 3);
    // Told late, but from before the bell.
    paste({ at: "2020-01-01T00:00:00Z" });
    assert.equal(sent.length, 4);
    // Nobody is called to somebody whose exam is over.
    const sync = createBlockedAppIncidents(staffEvents, () => now);
    let now = 0;
    for (; now < 100_000; now += 5_000)
      await sync(
        "session-1",
        { found: ["obs"], clean: false },
        String,
        () => false,
        c.postJsonKeepalive
      );
    assert.deepEqual([sent.length, c.posted], [4, []]);
    // The bell was taken back.
    bell(false);
    staffEvents.seen(phone);
    paste();
    assert.equal(sent.length, 6);
  } finally {
    closeSignals(null);
  }
});

/** The room's program scan, one look every five seconds. `scan` answers each. */
function programs(scan, more = {}) {
  const h = { now: 1_800_000_000_000, shown: undefined, ok: undefined, sent: [], looks: [] };
  const c = channels();
  const staffEvents = createStaffEvents({
    now: () => ({ ms: h.now, clock: "server" }),
    ready: () => true,
    checks: { programs: 5_000 },
    record: ({ kind, severity, evidence }) =>
      kind !== "check_coverage" && h.sent.push([kind, evidence.state, severity]),
  });
  staffEvents.openExam("session-1");
  const sittingOverRef = { current: false };
  runEffect('"scan_processes"', {
    entryReady: true,
    contestId: "contest-1",
    sessionId: "session-1",
    sittingOverRef,
    processScanInFlightRef: { current: false },
    allowancesRef: { current: more.allowances ?? null },
    blockedAppIncidentsRef: { current: createBlockedAppIncidents(staffEvents, () => h.now) },
    staffEvents,
    couldNotLook,
    PROGRAM_SCAN_MS: 5_000,
    askNativeCoverage: async () => more.coverage?.(h) ?? [],
    withTimeout: (promise) => promise,
    setBlockedApps: (apps) => (h.shown = apps),
    setProctoringOk: (ok) => (h.ok = ok),
    postJsonKeepalive: c.postJsonKeepalive,
    authHeaders: () => ({}),
    API_URL: "https://fixture.invalid",
    Date,
    setInterval: (fn) => (h.looks.push(fn), 1),
    clearInterval() {},
    window: { __TAURI__: { core: { invoke: async () => scan(h) } } },
  });
  h.look = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      h.now += 5_000;
      h.looks[0]();
      await flush();
    }
  };
  return Object.assign(h, { staffEvents, posted: c.posted, sittingOverRef });
}

for (const [what, failed] of [
  ["cannot read the programs", () => ({ found: [], clean: false })],
  ["does not answer in time", () => Promise.reject(new Error("Process scan timed out"))],
])
  test(`a scan that ${what} is no clean look: staff read it once, and nobody stays stopped`, async () => {
    let answer = () => ({ found: ["discord"], clean: false });
    const h = programs((h) => answer(h));
    await flush();
    assert.deepEqual(h.shown, ["Discord"]);
    answer = failed;
    await h.look();
    assert.deepEqual(h.shown, ["Discord"], "one failed look says nothing");
    await h.look(40);
    assert.deepEqual(h.sent, [
      ["blocked_app_started", "start", "warning"],
      ["check_unavailable", "start", "info"],
    ]);
    assert.deepEqual([h.shown, h.ok], [[], true], "nobody can close what we cannot see");
    assert.deepEqual(h.posted, []);
    const [ran, of] = h.staffEvents.totals().programs;
    assert.ok(ran <= 15_000 && of > 200_000, "the failed looks are not counted");
    answer = () => ({ found: [], clean: true });
    await h.look();
    assert.deepEqual(h.sent.slice(2), [
      ["check_unavailable", "end", "info"],
      ["blocked_app_resolved", "end", "info"],
    ]);
    // After the finish a scan that fails is nobody's business.
    answer = failed;
    h.sittingOverRef.current = true;
    await h.look(20);
    assert.equal(h.sent.length, 4);
  });

test("the desktop side stops watching at the bell, and starts again when it is taken back", async () => {
  for (const loadedAfterTheBell of [false, true]) {
    const sent = [];
    let armed = false;
    let over = false;
    const render = async (bellRung, finished = false) => {
      over = bellRung;
      runEffect("native event upload not armed", {
        sessionId: "session-1",
        sittingOverRef: { current: finished },
        bellRung,
        nativeStreamArmed: () => armed,
        staffEvents: { isOver: () => over },
        endNativeWatchers: async () => void sent.push("end"),
        redirectInFlightRef: { current: false },
        pendingRedirect: null,
        API_URL: "https://fixture.invalid",
        participantToken: () => "token",
        storedDeviceId: () => "device",
        setNativeStreamSession: () => (armed = true),
        console,
        window: { __TAURI__: { core: { invoke: async () => void sent.push("arm") } } },
      });
      await flush();
    };
    if (!loadedAfterTheBell) await render(false);
    await render(true);
    // What was recorded before still has to leave, so it is armed in any case.
    assert.deepEqual(sent, ["arm", "end"]);
    await render(false);
    assert.deepEqual(sent, ["arm", "end", "arm"]);
    // Finished: a late answer about the bell starts nothing on their machine.
    await render(true, true);
    await render(false, true);
    assert.equal(sent.length, 3);
  }
});

test("a waiver covers the programs it was given for; one started later is stopped", async () => {
  const disk = memory();
  permitPrograms(disk, "contest-1", ["discord"]);
  const first = { check_kind: "restricted_apps", expires_at_ms: 1 };
  rememberAllowances(disk, "contest-1", ["restricted_apps"], [first]);
  const grants = [first];
  let h;
  const enter = () => {
    const allowances = createAllowances({
      store: disk,
      contestId: "contest-1",
      fetch: async () => grants,
      now: () => h?.now ?? 0,
    });
    return programs((it) => ({ found: it?.found ?? [], clean: !it?.found?.length }), {
      allowances,
    });
  };
  h = enter();
  h.found = ["discord"];
  await h.look(20);
  assert.deepEqual([h.shown, h.ok, h.posted], [[], true, []]);
  h.found = ["discord", "teamviewer"];
  await h.look(40);
  assert.deepEqual([h.shown, h.ok], [["TeamViewer"], false]);
  assert.deepEqual(h.posted, ["blocked_app_started"], "staff are asked for that one");
  // Staff permit it: the exam goes on without leaving the room.
  grants.push({ ...first, expires_at_ms: 2 });
  await h.look(16);
  assert.deepEqual([h.shown, h.ok], [[], true]);
  h.found = ["anydesk"];
  await h.look(40);
  assert.deepEqual(h.shown, ["AnyDesk"]);
  // The page loads again, and the programs are closed and opened again.
  h = enter();
  await h.look(3);
  h.found = ["discord", "teamviewer", "anydesk"];
  await h.look();
  assert.deepEqual(h.shown, ["AnyDesk"]);
});

test("a failed scan is told where the desktop side's own look works, and once where both fail", async () => {
  for (const [ran, told] of [
    [(h) => (h.now - 1_800_000_000_000) / 1000, 1],
    [() => 0, 0],
  ]) {
    const coverage = (h) => [{ check: "programs", ran: ran(h), of: 60, reason: "unknown" }];
    let answer = () => ({ found: ["discord"], clean: false });
    const h = programs(() => answer(), { coverage });
    await flush();
    answer = () => ({ found: [], clean: false });
    await h.look(20);
    assert.equal(h.sent.filter(([kind]) => kind === "check_unavailable").length, told);
    assert.deepEqual(h.shown, []);
  }
});

test("let in with a waiver for what only the exam sees: nobody is stopped", async () => {
  const disk = memory();
  const grant = { check_kind: "remote_server", expires_at_ms: 1_000 };
  rememberAllowances(disk, "contest-1", ["remote_server"], [grant]);
  const allowances = createAllowances({
    store: disk,
    contestId: "contest-1",
    fetch: async () => [grant],
    now: () => h?.now ?? 0,
    serverNow: () => 0,
  });
  let found = ["Screen Sharing"];
  let h;
  h = programs(() => ({ found, clean: false }), { allowances });
  await flush();
  assert.deepEqual([h.shown, h.ok], [[], true], "not even for one look");
  assert.deepEqual(h.sent, [["blocked_app_started", "start", "info"]], "staff still read it");
  found = ["Screen Sharing", "teamviewer"];
  await h.look(60);
  assert.deepEqual([h.shown, h.posted], [["TeamViewer"], ["blocked_app_started"]]);
});

/** The room's looks at the camera: `during(seconds, camera)`, where the camera is
 * "chosen", "dark" (no picture) or the one that stands in. Gives what staff read. */
function cameraLooks() {
  let now = 1_800_000_000_000;
  let camera = "chosen";
  const sittingOverRef = { current: false };
  const standInRef = { current: null };
  const keep = (cameraId) =>
    memory({ [RESUME_SETUP_KEY]: JSON.stringify({ sessionId: "session-1", cameraId }) });
  const told = [];
  const staffEvents = createStaffEvents({
    now: () => ({ ms: now, clock: "server" }),
    ready: () => true,
    checks: { camera: 5_000 },
    record: ({ kind, severity, sentence, evidence }) =>
      told.push([kind, severity, evidence.state, evidence.reason, evidence.seconds, sentence]),
  });
  const effect = (marker, more) => {
    let look;
    const cleanup = runEffect(marker, {
      sessionId: "session-1",
      contestId: "contest-1",
      sittingOverRef,
      PRESENCE_SAMPLE_MS: 5_000,
      staffEvents,
      setInterval: (fn) => ((look = fn), 1),
      clearInterval() {},
      ...more,
    });
    return [() => look(), cleanup];
  };
  const [dark] = effect("cameraFailureReason(cameraError)", {
    cameraStream: null,
    cameraError: "No camera was found.",
    cameraFailureReason: () => "device_missing",
  });
  const h = { told, staffEvents, sittingOverRef, storage: keep("usb"), keep };
  const [standsIn, cleanup] = effect("createStandInNote(", {
    standInRef,
    createStandInNote,
    scannedCamera,
    RESUME_SETUP_KEY,
    ownStorage: () => h.storage,
    cameraSession: {
      status: () => (camera === "dark" ? "lost" : "live"),
      standIn: () => (typeof camera === "string" ? null : camera),
    },
  });
  h.cleanup = cleanup;
  h.during = (seconds, which = "chosen") => {
    camera = which;
    for (let left = seconds; left > 0; left -= 5) {
      now += 5_000;
      standsIn();
      if (camera === "dark") dark();
      // The look of the presence check, which has its own test.
      else if (!sittingOverRef.current) staffEvents.good("camera", standInRef.current.gone());
    }
    return told.splice(0);
  };
  return h;
}
const OTHER = { id: "built-in", sameName: false };
const TWIN = { id: "port-2", sameName: true };
const STANDS_IN = "The chosen camera was gone. Another camera is in use.";
const TWIN_IN = "The chosen camera was gone. A camera with the same name is in use.";
const IS_BACK = "The chosen camera, or one with the same name, is in use again.";
const NO_PICTURE = "The camera gave no picture, so nobody could be seen.";
const start = (text) => ["check_unavailable", "info", "start", "device_missing", undefined, text];
const end = (seconds, text) => [
  "check_unavailable",
  "info",
  "end",
  "device_missing",
  seconds,
  text,
];

test("another camera in place of the chosen one: the same report as of a lost one, no more", () => {
  const h = cameraLooks();
  assert.deepEqual(h.during(600), []);
  assert.deepEqual(h.during(30, OTHER), [], "a replug by hand is not told, as before");
  assert.deepEqual(h.during(60), []);
  assert.deepEqual(h.during(600, OTHER), [start(STANDS_IN)]);
  assert.deepEqual(h.during(10), [end(600, IS_BACK)]);
  // The same name: said once, however long it is in use.
  assert.deepEqual(h.during(3600, TWIN), [start(TWIN_IN), end(30, IS_BACK)]);
  // Lost again after that: the time counts from now.
  assert.deepEqual(h.during(30, OTHER), []);
  assert.equal(h.during(5, OTHER).length, 1);
  h.during(10);
  // The face scan was made with it.
  h.storage = h.keep("built-in");
  assert.deepEqual(h.during(600, OTHER), []);
  h.storage = null;
  assert.equal(h.during(600, OTHER).length, 1, "no scan to compare with");
  h.during(10);
  assert.equal(h.during(600, { id: null, sameName: false }).length, 1, "nobody knows which one");
  h.sittingOverRef.current = true;
  assert.deepEqual(h.during(600), []);
  h.cleanup();
});

test("time without a picture and time on another camera are one loss, with one report", () => {
  const h = cameraLooks();
  h.during(60);
  // Told after 30 seconds, as without the other camera.
  assert.deepEqual(h.during(25, "dark"), []);
  assert.deepEqual(h.during(25, OTHER), [start(STANDS_IN)]);
  assert.deepEqual(h.during(5), [end(50, IS_BACK)]);
  assert.deepEqual(h.during(20, OTHER), []);
  assert.deepEqual(h.during(20, "dark"), [start(NO_PICTURE)]);
  // Whatever follows, it ends when the chosen one is back.
  assert.deepEqual(h.during(100, OTHER), []);
  assert.deepEqual(h.during(100, "dark"), []);
  assert.deepEqual(h.during(5), [end(240, "The camera gives a picture again.")]);
  assert.deepEqual(h.during(40, "dark"), [start(NO_PICTURE)]);
  assert.deepEqual(h.during(600, TWIN), [end(40, "The camera gives a picture again.")]);
  // A short pause of that one is no new loss.
  assert.deepEqual(h.during(10, "dark"), []);
  assert.deepEqual(h.during(600, TWIN), []);
  // The check of the camera ran while it gave a picture, whichever it was.
  h.staffEvents.openExam("session-1");
  h.during(100, OTHER);
  assert.ok(h.staffEvents.totals().camera[0] >= 95_000);
  h.cleanup();
});
