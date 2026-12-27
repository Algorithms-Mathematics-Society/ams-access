import { DISPLAY_NOTE_ONLY, rememberAllowances } from "../../../lib/contest-allowances.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { afterEach } from "node:test";
import ts from "typescript";
import { ENDED_MESSAGE } from "./entry-gate.ts";
import { assertSetupAuthorization } from "./setup-authorization.ts";
import { scanWasRefused } from "./leftover-lock.ts";
import { entryProgressLabel } from "./entry-progress.ts";
import { supportsNativeTeamPlatform } from "../../../lib/team-platform.ts";

import { entrySteps } from "./setup-source.mjs";
import {
  EntryCancelledError,
  EntryTimeoutError,
  createEntryAttemptController,
  entryMediaFacts,
  refreshEntryValue,
} from "./entry-attempt.ts";

const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "page.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let callbackNode;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "finalizeSecureStart") {
    callbackNode = node.initializer?.arguments?.[0];
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(callbackNode, "test must execute the real finalizeSecureStart callback");
const callbackCode = ts
  .transpileModule(
    `(() => { ${entrySteps()}
return ${callbackNode.getText(ast)}; })()`,
    {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }
  )
  .outputText.trim()
  .replace(/;$/, "");

function fakeClock() {
  let next = 0;
  const timers = new Map();
  return {
    clock: {
      setTimeout(callback, ms) {
        const id = ++next;
        timers.set(id, { callback, ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    fire(ms) {
      const found = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(found, `expected ${ms}ms deadline; had ${[...timers.values()].map((t) => t.ms)}`);
      timers.delete(found[0]);
      found[1].callback();
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function flushUntil(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await Promise.resolve();
  assert.ok(predicate(), "expected async flow to reach checkpoint");
}

/** What `finalize` set with the real clock; it runs out by itself in the app. */
const deadlines = [];
afterEach(() => deadlines.splice(0).forEach(clearTimeout));

function fixture({ enumerateDevices, collectDeviceState, overrides = {} }) {
  const time = fakeClock();
  const attempts = createEntryAttemptController(time.clock);
  attempts.activate();
  const state = { blocks: [], retries: [], navigation: [], sessions: 0, progress: [] };
  const context = {
    entryAttemptsRef: { current: attempts },
    setupLeavingRef: { current: false },
    setupAccessReady: true,
    preparedSessionIdRef: { current: "session" },
    setupGateRef: { current: { kind: "ready", session: { uid: "session" } } },
    setupAttemptRef: { current: "10000000-0000-4000-8000-000000000001" },
    assertSetupAuthorization,
    clearSetupAttempt() {},
    markSetupHandoff() {},
    sessionStorage: {},
    preparedEntryRef: { current: null },
    contestWindow: null,
    contestId: "contest",
    ENDED_MESSAGE,
    setPolicyBlock: (value) => state.blocks.push(value),
    setFaceReviewSaveFailed() {},
    setEntryRetryAvailable: (value) => state.retries.push(value),
    setTransitioning() {},
    setEntryProgress: (value) => state.progress.push(value),
    entryProgressLabel,
    dryRun: false,
    supportsNativeTeamPlatform,
    authHeaders: () => ({}),
    readVoiceTeam: async () => ({ kind: "solo" }),
    evaluateEntryGateFromServer: async () => ({ ok: true, index: null }),
    giveBackLeftoverLock: async () => true,
    scanWasRefused,
    isTestAccount: false,
    contestIndex: null,
    navigator: { mediaDevices: { enumerateDevices } },
    hasNativeBridge: () => true,
    cameraStreamRef: { current: null },
    cameraAttemptedRef: { current: true },
    passedFaceRef: { current: null },
    entryMediaFacts,
    refreshEntryValue,
    browserDeviceState() {
      throw new Error("browser path must not run");
    },
    platform: "linux",
    collectDeviceState,
    invokeStrict: async () => {},
    isGatingRelaxed: () => false,
    getNetworkProbeHost: () => "probe.invalid",
    API_URL: "https://api.invalid",
    EntryCancelledError,
    EntryTimeoutError,
    SessionBindingError: class extends Error {},
    readinessErrorText: (error) =>
      error instanceof Error ? error.message : String(error ?? "unknown"),
    readinessBlockMessage: () => null,
    readinessBlockKinds: () => [],
    setBlockReport() {},
    REVIEW_STAGE: 12,
    setCurrentStage() {},
    setReadyForStart() {},
    router: { push: (path) => state.navigation.push(path) },
    setTimeout: (...args) => deadlines[deadlines.push(setTimeout(...args)) - 1],
    ENTRY_TIMEOUT_MS: 75_000,
    serverNow: () => 0,
    DISPLAY_NOTE_ONLY,
    localStorage: { setItem: (key, value) => (state.allowances = [key, JSON.parse(value)]) },
    rememberAllowances,
    noteStart: (...note) => (state.start = note),
    startSession: async () => {
      state.sessions += 1;
      return {};
    },
  };
  Object.assign(context, overrides);
  const finalize = new Function(...Object.keys(context), `return ${callbackCode}`)(
    ...Object.values(context)
  );
  return { finalize, time, state, attempts, context };
}

test("real final entry handles a pending media enumeration deadline without creating a session", async () => {
  const pending = deferred();
  const f = fixture({
    enumerateDevices: () => pending.promise,
    collectDeviceState: async () => ({}),
  });
  const run = f.finalize();
  await flushUntil(() => f.state.progress.includes(entryProgressLabel("media device listing")));
  f.time.fire(4_000);
  await run;
  assert.equal(f.state.sessions, 0);
  assert.deepEqual(f.state.navigation, []);
  assert.equal(f.state.retries.at(-1), true);
  assert.match(String(f.state.blocks.at(-1)), /media device listing timed out/i);
  pending.resolve([]);
  await flush();
  assert.deepEqual(f.state.navigation, [], "late enumeration must not resume entry");
});

test("real final entry prevents overlapping native scans and allows a fresh scan after settlement", async () => {
  const native = deferred();
  let scans = 0;
  const f = fixture({
    enumerateDevices: async () => [],
    collectDeviceState: () => {
      scans += 1;
      return scans === 1 ? native.promise : Promise.reject(new Error("fresh native failure"));
    },
  });
  const first = f.finalize();
  await flushUntil(() => scans === 1);
  f.time.fire(65_000);
  await first;
  assert.equal(scans, 1);
  assert.equal(f.state.sessions, 0);

  await f.finalize();
  assert.equal(scans, 1, "retry must not overlap the still-pending native operation");
  assert.match(String(f.state.blocks.at(-1)), /previous native device scan is still finishing/i);

  native.resolve({ platform: "linux" });
  await flush();
  await f.finalize();
  assert.equal(scans, 2, "a settled late scan releases the key for a fresh attempt");
  assert.match(String(f.state.blocks.at(-1)), /fresh native failure/i);
  assert.equal(f.state.sessions, 0);
  assert.deepEqual(f.state.navigation, []);
});

function desktopFixture({ start, verify, cleanup, overrides: extra = {} } = {}) {
  const desktop = { active: false, scans: 0, starts: 0, unlocks: 0 };
  const invoke = async (name) => {
    if (name === "is_lockdown_engaged") return verify ? verify() : desktop.active;
    if (name === "unlock_desktop") {
      desktop.unlocks++;
      if (cleanup) await cleanup();
      desktop.active = false;
    }
    return true;
  };
  const f = fixture({
    enumerateDevices: async () => [],
    collectDeviceState: async () => {
      desktop.scans++;
      if (desktop.active) throw new Error("A secure session owns desktop controls");
      return { platform: "linux" };
    },
    overrides: {
      contestId: "contest",
      preparedSessionIdRef: { current: "session" },
      faceReviewRef: { current: { isRequested: () => false } },
      warningRecordsRef: { current: new Map() },
      invokeStrict: invoke,
      invoke,
      window: { __TAURI__: { core: { invoke } } },
      participantToken: () => "token",
      getNetworkLockdownAllowlistHost: () => "api.invalid",
      decideNetworkLockdown: () => ({ violation: false, eventKind: "network", detail: "" }),
      getOrCreateDeviceId: () => "device",
      refreshEntryValue,
      overrides: [],
      fetchOrganizerOverrides: async () => [],
      setOverrides() {},
      contestPolicy: () => ({}),
      startSecureSession: async () => {
        desktop.starts++;
        if (start) await start();
        desktop.active = true;
      },
      ...extra,
    },
  });
  return { ...f, desktop };
}

test("a lock that came on after setup had opened is given back before the scan", async () => {
  const f = desktopFixture({
    overrides: {
      giveBackLeftoverLock: async () => {
        f.desktop.active = false;
        return true;
      },
    },
  });
  // The page before this one was still starting it when it ended.
  f.desktop.active = true;
  await f.finalize();
  assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
});

test("a lock that cannot be given back before the scan names the way to restore", async () => {
  const f = desktopFixture({ overrides: { giveBackLeftoverLock: async () => false } });
  await f.finalize();
  assert.equal(f.desktop.scans, 0);
  assert.equal(f.state.retries.at(-1), true);
  // What makes the review step offer the restore, see EntryRestore.
  assert.match(f.state.blocks.at(-1), /restore system settings/i);
});

for (const [reason, givesBack] of [
  ["A secure session owns desktop controls; a setup probe cannot change them.", false],
  ["Device scan could not complete: gsettings. Retry device setup.", true],
])
  test(`the keyboard is given back after "${reason.slice(0, 24)}": ${givesBack}`, async () => {
    const calls = [];
    const f = fixture({
      enumerateDevices: async () => [],
      collectDeviceState: async () => {
        throw reason;
      },
      overrides: { invokeStrict: async (name) => calls.push(name) },
    });
    await f.finalize();
    await flush();
    assert.equal(calls.includes("disable_keyboard_intercept"), givesBack);
    assert.equal(f.state.retries.at(-1), true);
  });

test("failed post-start verification releases desktop before a successful retry", async () => {
  let fail = true;
  const f = desktopFixture({
    verify: async () => {
      if (fail) throw new Error("verification IPC failed");
      return true;
    },
  });
  await f.finalize();
  await flushUntil(() => !f.desktop.active);
  assert.equal(f.desktop.unlocks, 1);
  fail = false;
  await flush();
  await f.finalize();
  assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
  assert.equal(f.desktop.active, true);
  f.attempts.cancel();
  await flush();
  assert.equal(f.desktop.unlocks, 1, "successful navigation transfers desktop ownership");
});

test("verification timeout holds retries until desktop cleanup settles", async () => {
  const verification = deferred();
  const cleanup = deferred();
  const f = desktopFixture({ verify: () => verification.promise, cleanup: () => cleanup.promise });
  const run = f.finalize();
  await flushUntil(() => f.desktop.active);
  await flush();
  f.time.fire(5000);
  await run;
  await f.finalize();
  assert.equal(f.desktop.scans, 1);
  assert.match(f.state.blocks.at(-1), /restoring controls/);
  cleanup.resolve();
  verification.resolve(true);
  await flush();
  assert.equal(f.desktop.active, false);
});

for (const reason of ["timeout", "cancel"]) {
  test(`late secure startup is released after ${reason} without overlapping retry`, async () => {
    const start = deferred();
    let asked = 0;
    const giveBackLeftoverLock = async () => Boolean(++asked);
    const f = desktopFixture({ start: () => start.promise, overrides: { giveBackLeftoverLock } });
    const run = f.finalize();
    await flushUntil(() => f.desktop.starts === 1);
    await f.finalize();
    assert.equal(asked, 1, "a second attempt cannot begin");
    if (reason === "timeout") f.time.fire(45000);
    else f.attempts.cancel();
    await run;
    await flush();
    assert.equal(f.desktop.unlocks, 1, "abandonment requests immediate restoration");
    if (reason === "timeout") {
      await f.finalize();
      assert.equal(f.desktop.scans, 1, "retry must not probe while startup is pending");
      assert.equal(asked, 1, "nor take the lock that is coming on for a left one");
    }
    start.resolve();
    await flushUntil(() => f.desktop.unlocks === 2);
    await flush();
    assert.equal(f.desktop.active, false, "late engagement is rolled back");
    assert.deepEqual(f.state.navigation, []);
  });
}

test("failed desktop cleanup blocks probes until an explicit retry restores it", async () => {
  let restorationFails = true;
  let verificationFails = true;
  const f = desktopFixture({
    verify: async () => {
      if (verificationFails) throw new Error("verification failed");
      return true;
    },
    cleanup: async () => {
      if (restorationFails) throw new Error("restore failed");
    },
  });
  await f.finalize();
  await flush();
  await f.finalize();
  await flush();
  assert.equal(f.desktop.scans, 1);
  assert.equal(f.desktop.active, true);
  assert.match(f.state.blocks.at(-1), /restore failed/);
  restorationFails = false;
  verificationFails = false;
  await f.finalize();
  assert.equal(f.desktop.scans, 2);
  assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
});

test("real final entry awaits recorder binding before network lockdown can emit events", () => {
  const recorder = callbackCode.indexOf(
    'await attempts.runAdvisory(attempt, "event recorder setup"'
  );
  const lockdown = callbackCode.indexOf("await engageNetworkProtection(", recorder);
  assert.ok(recorder >= 0, "event recorder setup must be awaited");
  assert.ok(lockdown > recorder, "network lockdown must start after the bounded recorder binding");
});

async function lockdownWithoutAnswer(platform) {
  let result;
  const time = fakeClock();
  const attempts = createEntryAttemptController(time.clock);
  attempts.activate();
  const calls = [];
  const context = {
    attempts,
    attempt: attempts.begin(),
    platform,
    EntryCancelledError,
    getNetworkLockdownAllowlistHost: () => "api.invalid",
    decideNetworkLockdown: (input) => (result = input) && { eventKind: "e", detail: "" },
    isGatingRelaxed: () => false,
    invoke: async () => {},
    bridge: {
      core: {
        invoke(command, args) {
          calls.push([command, args?.keepTrying]);
          return command === "enable_network_lockdown" ? new Promise(() => {}) : Promise.resolve();
        },
      },
    },
  };
  const code = ts.transpileModule(entrySteps(), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const done = new Function(
    ...Object.keys(context),
    `${code} return engageNetworkProtection(attempts, attempt, bridge, platform);`
  )(...Object.values(context));
  await flush();
  time.fire(8000);
  await done;
  assert.equal(result.engaged, false);
  assert.match(result.error, /timed out/);
  return calls.slice(1);
}

test("a network lockdown without an answer goes on by itself on macOS and Linux", async () => {
  const goOn = [["disable_network_lockdown", true]];
  assert.deepEqual(await lockdownWithoutAnswer("macos"), goOn);
  assert.deepEqual(await lockdownWithoutAnswer("linux"), goOn);
  // The command would remove the protection there.
  assert.deepEqual(await lockdownWithoutAnswer("windows"), []);
  assert.deepEqual(await lockdownWithoutAnswer(null), []);
});

test("entry retains normal recovery without unsupported device or idle lockouts", () => {
  assert.doesNotMatch(
    callbackCode,
    /SessionBindingError|SESSION_DEVICE_MISMATCH|SESSION_IDLE_TIMEOUT/
  );
  assert.match(callbackCode, /readinessErrorText\(error\)/);
});

test("macOS entry no longer queries Location or blocks an otherwise ready candidate", async () => {
  for (const status of ["not_determined", "denied", "restricted", null, "authorized"]) {
    const stages = [],
      checks = [];
    let sessions = 0;
    const f = fixture({
      enumerateDevices: async () => [],
      collectDeviceState: async () => ({ platform: "macos" }),
      overrides: {
        platform: "macos",
        contestId: "contest",
        preparedSessionIdRef: { current: null },
        getOrCreateDeviceId: () => "device",
        invokeStrict: async (command) => {
          checks.push(command);
          return status;
        },
        setCurrentStage: (stage) => stages.push(stage),
        startSession: async () => {
          sessions++;
          throw new Error("stop at session creation");
        },
      },
    });
    await f.finalize();
    assert.deepEqual(
      checks.filter((command) => command !== "disable_keyboard_intercept"),
      []
    );
    assert.equal(sessions, 1);
    assert.deepEqual(stages, [12]);
  }
});

test("final setup never queries Location on Windows or Linux", async () => {
  for (const platform of ["windows", "windows_msix", "linux"]) {
    const commands = [];
    const f = fixture({
      enumerateDevices: async () => [],
      collectDeviceState: async () => ({ platform }),
      overrides: {
        platform,
        contestId: "contest",
        preparedSessionIdRef: { current: null },
        getOrCreateDeviceId: () => "device",
        invokeStrict: async (command) => {
          commands.push(command);
          throw new Error(command);
        },
        startSession: async () => {
          throw new Error("stop at session creation");
        },
      },
    });
    await f.finalize();
    assert.deepEqual(
      commands.filter((command) => command !== "disable_keyboard_intercept"),
      []
    );
  }
});

test("neither production nor development setup asks for Location", async () => {
  for (const [env, relaxed, expectedQueries] of [
    ["production", true, 0],
    ["development", false, 0],
    ["development", true, 0],
  ]) {
    let queries = 0,
      sessions = 0;
    const f = fixture({
      enumerateDevices: async () => [],
      collectDeviceState: async () => ({ platform: "macos" }),
      overrides: {
        platform: "macos",
        process: { env: { NODE_ENV: env } },
        isGatingRelaxed: () => relaxed,
        warnGatingRelaxed() {},
        contestId: "contest",
        preparedSessionIdRef: { current: null },
        getOrCreateDeviceId: () => "device",
        invokeStrict: async (command) => {
          if (command === "disable_keyboard_intercept") return;
          queries++;
          return "denied";
        },
        startSession: async () => {
          sessions++;
          throw new Error("stop at session creation");
        },
      },
    });
    await f.finalize();
    assert.equal(queries, expectedQueries);
    assert.equal(sessions, expectedQueries === 0 ? 1 : 0);
  }
});
test("leaving setup prevents final entry from starting again", async () => {
  const f = fixture({
    enumerateDevices: async () => [],
    collectDeviceState: async () => ({}),
    overrides: { setupLeavingRef: { current: true } },
  });
  await f.finalize();
  assert.equal(f.state.sessions, 0);
  assert.deepEqual(f.state.navigation, []);
});

test("prepare session and readiness before T=0, then enter once without repeating API/native work", async () => {
  let now = 1000,
    sessions = 0,
    eligibility = 0;
  const f = desktopFixture({
    overrides: {
      contestWindow: {
        startAt: new Date(10000).toISOString(),
        endAt: new Date(20000).toISOString(),
      },
      preparedSessionIdRef: { current: null },
      FINAL_STAGE: 13,
      serverNow: () => now,
      localStorage: { setItem() {} },
      rememberActiveSession() {},
      startSession: async () => {
        sessions++;
        return {
          uid: "session",
          contest_uid: "contest",
          status: "active",
          entry_attempt_id: "10000000-0000-4000-8000-000000000001",
        };
      },
      evaluateEntryGateFromServer: async () => {
        eligibility++;
        return { ok: true, index: null };
      },
    },
  });
  await f.finalize();
  assert.equal(sessions, 1);
  assert.equal(f.desktop.starts, 1, "readiness delivery/secure start happens before waiting");
  assert.equal(f.desktop.active, true, JSON.stringify(f.state.blocks));
  assert.deepEqual(f.state.navigation, []);
  now = 9999;
  await f.finalize();
  assert.deepEqual(f.state.navigation, []);
  now = 10000;
  await Promise.all([f.finalize(), f.finalize()]);
  assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
  assert.equal(sessions, 1);
  assert.equal(eligibility, 1);
  assert.equal(f.desktop.starts, 1);
  assert.equal(f.desktop.scans, 1);
});

test("3000 prepared candidates create no new sessions or readiness writes at the bell", async () => {
  let calls = 0;
  const clients = Array.from({ length: 3000 }, () =>
    fixture({
      enumerateDevices: async () => {
        calls++;
        return [];
      },
      collectDeviceState: async () => {
        calls++;
        return {};
      },
      overrides: {
        contestId: "contest",
        preparedEntryRef: { current: { contestId: "contest", entered: false } },
        contestWindow: {
          startAt: new Date(10000).toISOString(),
          endAt: new Date(20000).toISOString(),
        },
        serverNow: () => 10000,
        evaluateEntryGateFromServer: async () => {
          calls++;
          return { ok: true };
        },
        startSession: async () => {
          calls++;
          return {
            uid: "session",
            contest_uid: "contest",
            status: "active",
            entry_attempt_id: "10000000-0000-4000-8000-000000000001",
          };
        },
      },
    })
  );
  await Promise.all(clients.map((f) => f.finalize()));
  assert.equal(calls, 0);
  assert.equal(clients.filter((f) => f.state.navigation.length === 1).length, 3000);
});

test("cancelled setup cannot enter a prepared workspace and an ended contest cannot open", async () => {
  const f = fixture({
    enumerateDevices: async () => [],
    collectDeviceState: async () => ({}),
    overrides: {
      contestId: "contest",
      preparedEntryRef: { current: { contestId: "contest", entered: false } },
      contestWindow: { startAt: new Date(1000).toISOString(), endAt: new Date(2000).toISOString() },
      serverNow: () => 3000,
    },
  });
  await f.finalize();
  assert.deepEqual(f.state.navigation, []);
  assert.match(f.state.blocks.at(-1), /ended/);
  f.context.setupLeavingRef.current = true;
  await f.finalize();
  assert.deepEqual(f.state.navigation, []);
});

test("unmount releases prepared waiting controls but transfers controls to an entered room", async () => {
  let effect;
  function find(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes("entryAttemptsRef.current.activate()")
    )
      effect = node.arguments[0];
    ts.forEachChild(node, find);
  }
  find(ast);
  const code = ts
    .transpileModule(`(${effect.getText(ast)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    })
    .outputText.trim()
    .replace(/;$/, "");
  for (const entered of [false, true]) {
    const calls = [];
    const setup = new Function(
      "entryAttemptsRef",
      "preparedEntryRef",
      "cameraSession",
      "releaseDeviceControls",
      `return ${code}`
    )(
      {
        current: {
          activate() {},
          cancel() {
            calls.push("cancel");
          },
        },
      },
      { current: { contestId: "contest", entered } },
      {
        release() {
          calls.push("camera");
        },
      },
      async () => {
        calls.push("release");
      }
    );
    setup()();
    await flush();
    assert.deepEqual(calls, entered ? ["cancel"] : ["cancel", "camera", "release"]);
  }
});

test("the room still waits for server activation before exposing the paper", () => {
  const room = readFileSync(new URL("../contest/client.tsx", import.meta.url), "utf8");
  const read = room.indexOf("await getSession(stored.id)");
  const pending = room.indexOf('if (live.status === "pending")', read);
  const paper = room.indexOf("await loadWholePaper(", read);
  assert.ok(read > 0 && pending > read && paper > pending);
  assert.match(room.slice(pending, paper), /failRetryable/);
});

test("failed completed-setup persistence stays retryable and never marks entry as transferred", async () => {
  for (const alreadyPrepared of [false, true]) {
    let deny = true;
    const prepared = { current: alreadyPrepared ? { contestId: "contest", entered: false } : null };
    const f = desktopFixture({
      overrides: {
        preparedEntryRef: prepared,
        markSetupHandoff() {
          if (deny) throw Error("storage full");
        },
      },
    });
    await f.finalize();
    assert.equal(prepared.current.entered, false);
    assert.deepEqual(f.state.navigation, []);
    assert.equal(f.state.retries.at(-1), true);
    assert.match(String(f.state.blocks.at(-1)), /storage|save completed setup/);
    const starts = f.desktop.starts;
    deny = false;
    await f.finalize();
    assert.equal(prepared.current.entered, true);
    assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
    assert.equal(
      f.desktop.starts,
      starts,
      "retrying the handoff does not reacquire desktop controls"
    );
  }
});

test("setup leaves the room the start and whether the server called the contest solo", async () => {
  const startAt = new Date(1000).toISOString();
  for (const [kind, solo] of [
    ["solo", true],
    ["team", false],
    ["unpublished", false],
    ["unchanged", false],
    ["lost", false],
  ]) {
    const f = desktopFixture({
      verify: async () => true,
      overrides: {
        contestWindow: { startAt, endAt: new Date(20000).toISOString() },
        serverNow: () => 1000,
        readVoiceTeam: async () => {
          if (kind === "lost") throw new Error("offline");
          return { kind };
        },
      },
    });
    await f.finalize();
    assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"], kind);
    assert.deepEqual(f.state.start, ["contest", startAt, solo], kind);
  }
});

for (const kind of ["team", "unpublished"]) {
  test(`secured Linux ${kind} membership hands off before the contest bell`, async () => {
    let lookup = 0;
    let verified = false;
    let handoffs = 0;
    const f = desktopFixture({
      verify: async () => {
        verified = true;
        return true;
      },
      overrides: {
        contestWindow: {
          startAt: new Date(10000).toISOString(),
          endAt: new Date(20000).toISOString(),
        },
        serverNow: () => 1000,
        markSetupHandoff: () => {
          handoffs += 1;
        },
        readVoiceTeam: async () => {
          lookup += 1;
          assert.equal(f.desktop.starts, 1, "team lookup follows secure startup");
          assert.equal(f.desktop.active, true, "team lookup retains desktop ownership");
          assert.equal(verified, true, "native engagement is verified before lookup");
          return { kind };
        },
      },
    });
    await f.finalize();
    assert.equal(lookup, 1);
    assert.equal(handoffs, 1);
    assert.deepEqual(f.state.navigation, ["/session/contest?contestId=contest"]);
    assert.equal(f.desktop.active, true);
    assert.equal(f.desktop.unlocks, 0);
    f.attempts.cancel();
    await flush();
    assert.equal(f.desktop.unlocks, 0, "handoff transfers secure control ownership");
  });
}

// The end of a practice run: the network trial, and then everything is given back.
const GIVEN_BACK = [
  "fullscreen false",
  "simple fullscreen false",
  "on top false",
  "decorations true",
  "unlock_desktop",
  "disable_keyboard_intercept",
  "camera released",
  "camera stream null",
  "practice complete",
];

function practiceFixture({ native = true, trial = async () => true, broken = false } = {}) {
  const log = [];
  const note = (name) => async (value) => {
    log.push(`${name} ${value}`);
    if (broken) throw new Error(`${name} failed`);
  };
  const invoke = async (command) => {
    log.push(command);
    if (command === "enable_network_lockdown") return trial();
    if (broken) throw new Error(`${command} failed`);
  };
  const cameraStreamRef = { current: {} };
  const outcomes = [];
  const f = fixture({
    enumerateDevices: async () => assert.fail("a practice run scans nothing at its end"),
    collectDeviceState: async () => assert.fail("a practice run scans nothing at its end"),
    overrides: {
      dryRun: true,
      // A practice run has no contest and no permission.
      setupAccessReady: false,
      setupGateRef: { current: { kind: "idle" } },
      contestId: null,
      evaluateEntryGateFromServer: () => assert.fail("a practice run asks no server"),
      startSession: () => assert.fail("a practice run creates no session"),
      getNetworkLockdownAllowlistHost: () => "api.invalid",
      window: native ? { __TAURI__: { core: { invoke } } } : {},
      tauriWindow: async () =>
        native
          ? {
              setFullscreen: note("fullscreen"),
              setSimpleFullscreen: note("simple fullscreen"),
              setAlwaysOnTop: note("on top"),
              setDecorations: note("decorations"),
            }
          : null,
      cameraSession: { release: () => log.push("camera released") },
      cameraStreamRef,
      setCameraStream: (value) => log.push(`camera stream ${value}`),
      setDryRunNetwork: (value) => outcomes.push(value),
      setDryRunComplete: (value) => value && log.push("practice complete"),
    },
  });
  return { ...f, log, outcomes, cameraStreamRef };
}

test("a practice run tries the network protection and gives everything back", async () => {
  for (const [trial, outcome] of [
    [async () => true, "ok"],
    [async () => false, "failed"],
  ]) {
    const f = practiceFixture({ trial });
    await f.finalize();
    assert.deepEqual(f.log, [
      "enable_network_lockdown",
      "disable_network_lockdown",
      ...GIVEN_BACK,
      "disable_network_lockdown", // the attempt ends and gives back what it took
    ]);
    assert.deepEqual(f.outcomes, [outcome]);
    assert.equal(f.cameraStreamRef.current, null);
    assert.equal(f.state.sessions, 0);
    assert.deepEqual(f.state.navigation, []);
    assert.deepEqual(f.state.blocks, [null], "nothing is blocked");
  }
});

test("a practice run gives everything back when the network trial fails", async () => {
  const f = practiceFixture({
    trial: async () => {
      throw new Error("helper missing");
    },
  });
  await f.finalize();
  assert.deepEqual(f.log, [
    "enable_network_lockdown",
    "disable_network_lockdown", // the failed trial cleans up after itself
    "disable_network_lockdown",
    ...GIVEN_BACK,
    "disable_network_lockdown", // the attempt ends and gives back what it took
  ]);
  assert.deepEqual(f.outcomes, ["failed"]);
});

test("a network trial that answers after the practice run is switched off again", async () => {
  const late = deferred();
  const f = practiceFixture({ trial: () => late.promise });
  const run = f.finalize();
  await flushUntil(() => f.log.length === 1);
  f.time.fire(15_000);
  await run;
  assert.deepEqual(f.outcomes, ["failed"]);
  assert.equal(f.log.filter((entry) => entry === "practice complete").length, 1);
  const before = f.log.length;
  late.resolve(true);
  await flush();
  assert.deepEqual(f.log.slice(before), ["disable_network_lockdown"]);
});

test("one release that fails does not keep the others from running", async () => {
  const f = practiceFixture({ broken: true });
  await f.finalize();
  assert.deepEqual(f.log.slice(1), [
    "disable_network_lockdown",
    ...GIVEN_BACK,
    "disable_network_lockdown",
  ]);
  assert.deepEqual(f.state.blocks, [null]);
});

test("leaving during the network trial ends the practice run without a result", async () => {
  const trial = deferred();
  const f = practiceFixture({ trial: () => trial.promise });
  const run = f.finalize();
  await flushUntil(() => f.log.length === 1);
  f.attempts.cancel();
  await run;
  trial.resolve(true);
  await flush();
  // Exit setup gives the rest back itself; the trial still switches itself off.
  assert.deepEqual([...new Set(f.log)], ["enable_network_lockdown", "disable_network_lockdown"]);
  assert.equal(f.log.at(-1), "disable_network_lockdown");
  assert.deepEqual(f.outcomes, []);
  assert.deepEqual(f.state.blocks, [null], "leaving is not an error");
});

test("a practice run in a browser has no network result", async () => {
  const f = practiceFixture({ native: false });
  await f.finalize();
  assert.deepEqual(f.log, ["camera released", "camera stream null", "practice complete"]);
  assert.deepEqual(f.outcomes, []);
});
