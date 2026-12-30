import assert from "node:assert/strict";
import test from "node:test";
import { startResumePolling } from "../../home/components/resume-polling.ts";
import { finishedContestKey } from "../../../constants/storage-keys.ts";
import {
  SETUP_ATTEMPT_KEY,
  setupAttemptId,
  clearSetupAttempt,
  releaseWindowSetupAttempt,
  createSetupAuthorization,
} from "./setup-authorization.ts";

const first = "10000000-0000-4000-8000-000000000001";
const second = "10000000-0000-4000-8000-000000000002";
function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

test("refresh and setup retry reuse the contest-bound nonce; exit and another contest replace it", () => {
  const saved = storage();
  assert.equal(
    setupAttemptId(saved, "c", () => first),
    first
  );
  assert.equal(
    setupAttemptId(saved, "c", () => assert.fail("must reuse")),
    first
  );
  assert.equal(
    setupAttemptId(saved, "other", () => second),
    second
  );
  clearSetupAttempt(saved);
  assert.equal(
    setupAttemptId(saved, "other", () => first),
    first
  );
});

test("malformed nonces are replaced and persistence failure prevents sending an unrepeatable attempt", () => {
  const saved = storage();
  for (const value of ["bad", "{}", JSON.stringify({ contestId: "c", id: "tampered" })]) {
    saved.setItem(SETUP_ATTEMPT_KEY, value);
    assert.equal(
      setupAttemptId(saved, "c", () => first),
      first
    );
  }
  saved.removeItem(SETUP_ATTEMPT_KEY);
  saved.setItem = () => {
    throw Error("storage unavailable");
  };
  assert.throws(() => setupAttemptId(saved, "c", () => first), /storage unavailable/);
});

test("duplicate authorization calls have one owner and failures permit only an explicit retry", async () => {
  const gate = createSetupAuthorization();
  let finish;
  let calls = 0;
  const start = () => {
    calls++;
    return new Promise((_, reject) => {
      finish = reject;
    });
  };
  const a = gate.run(start);
  const b = gate.run(start);
  assert.equal(a, b);
  await Promise.resolve();
  assert.equal(calls, 1);
  finish(Error("unavailable"));
  await assert.rejects(a, /unavailable/);
  assert.equal(calls, 1);
  assert.equal(
    await gate.run(async () => {
      calls++;
      return "authorized";
    }),
    "authorized"
  );
  assert.equal(calls, 2);
});

import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  authorizeSetupEntry,
  assertSetupAuthorization,
  SESSION_OPEN_RETRIES,
} from "./setup-authorization.ts";
import { readResumeSetup, RESUME_SETUP_KEY } from "./resume-setup.ts";
import { setupRefusal } from "./setup-gate.ts";
import { createEntryAttemptController } from "./entry-attempt.ts";
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "page.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
function evaluate(node, context) {
  const code = ts.transpileModule(`return (${node.getText(ast)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  return new Function(...Object.keys(context), code)(...Object.values(context));
}
function named(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node.initializer;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert(found, `${name} must exist`);
  return found;
}
function effectIncluding(text) {
  let found;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes(text)
    )
      found = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert(found);
  return found;
}
const ready = { uid: "session", contest_uid: "contest", status: "active", entry_attempt_id: first };
const approvalError = {
  status: 409,
  code: "REENTRY_APPROVAL_REQUIRED",
  detail: { session_uid: "session" },
};
const support = readFileSync(new URL("./support.ts", import.meta.url), "utf8");
const rememberAt = support.indexOf("export function rememberActiveSession(");
const rememberCode = ts
  .transpileModule(support.slice(rememberAt, support.indexOf("\n}\n", rememberAt) + 3), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  })
  .outputText.replace("export ", "");

function fixture({
  start = async () => ready,
  latest = async () => null,
  request,
  persistFails = false,
  stored = null,
  giveBack = () => true,
} = {}) {
  const calls = [];
  const removed = [];
  const saved = storage();
  const context = {
    contestId: "contest",
    dryRun: false,
    useCallback: (fn) => fn,
    setupLeavingRef: { current: false },
    authorizationEpochRef: { current: 0 },
    authorizationRef: { current: createSetupAuthorization() },
    authorizedContextRef: { current: null },
    setupAttemptRef: { current: null },
    setupGateRef: { current: { kind: "checking" } },
    approvalRequestPendingRef: { current: false },
    authState: { current: 0 },
    authGeneration: () => context.authState.current,
    currentParticipantUid: () => "participant",
    finishedContestKey,
    setSetupGate(value) {
      context.setupGateRef.current = value;
      calls.push(value.kind);
    },
    setApprovalRequestBusy() {},
    setupAttemptId,
    authorizeSetupEntry,
    clearSetupAttempt,
    sessionStorage: saved,
    crypto: { randomUUID: () => first },
    getOrCreateDeviceId: () => "device",
    navigator: { platform: "Linux" },
    startSession: async (input) => {
      calls.push(["authorize", input]);
      return start(input);
    },
    latestResumeRequest: async (id) => {
      calls.push(["latest", id]);
      return latest(id);
    },
    requestResume: async (id, input) => {
      calls.push(["request", id, input]);
      return request?.();
    },
    localStorage: {
      getItem: () => stored && JSON.stringify(stored),
      removeItem: (key) => removed.push(key),
      setItem(key, value) {
        if (persistFails) throw Error("full");
        calls.push([key, JSON.parse(value)]);
      },
    },
    readinessErrorText: (error) => error?.message ?? "Unavailable",
    setupRefusal,
    preparedEntryRef: { current: null },
    entryAttemptsRef: { current: createEntryAttemptController() },
    giveBackLeftoverLock: async () => {
      calls.push("lock");
      return giveBack();
    },
    router: { push: (href) => calls.push(["go", href]) },
  };
  context.rememberActiveSession = new Function(
    "localStorage",
    `${rememberCode}; return rememberActiveSession;`
  )(context.localStorage);
  return {
    context,
    calls,
    removed,
    authorize: evaluate(named("authorizeSetup"), context),
    request: evaluate(named("requestSetupApproval"), context),
    gate: () => context.setupGateRef.current,
  };
}

test("setup asks the server only once a lock that was left on is given back", async () => {
  let finish;
  const h = fixture({ giveBack: () => new Promise((resolve) => (finish = resolve)) });
  const run = h.authorize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, ["checking", "lock"]);
  finish(true);
  await run;
  assert.equal(h.gate().kind, "ready");
});

test("a lock that cannot be given back leads to where it can be restored", async () => {
  const h = fixture({ giveBack: () => false });
  await h.authorize();
  assert.deepEqual(h.calls, ["checking", "lock", ["go", "/home?restore=pending"]]);
});

test("the lock this page has put on itself is not a left one", async () => {
  const h = fixture({ giveBack: () => false });
  h.context.preparedEntryRef.current = { contestId: "contest", entered: false };
  await h.authorize();
  assert.equal(h.gate().kind, "ready");
  assert(!h.calls.includes("lock"));
});

test("nor is the one its entry is putting on right now", async () => {
  const h = fixture({ giveBack: () => false });
  const attempts = h.context.entryAttemptsRef.current;
  attempts.activate();
  const attempt = attempts.begin();
  await h.authorize();
  assert(!h.calls.includes("lock"));
  attempts.finish(attempt);
  await h.authorize();
  assert(h.calls.includes("lock"), "after a failed entry it is asked again");
});

test("a page that was left meanwhile neither goes on nor away", async () => {
  const h = fixture({ giveBack: () => false });
  await h.authorize(() => true);
  assert.deepEqual(h.calls, ["checking", "lock"]);
});

test("a full device opens a session its record already names, and no other", async () => {
  const named = { id: ready.uid, contest_id: "contest" };
  const h = fixture({ persistFails: true, stored: named });
  await h.authorize();
  assert.equal(h.gate().kind, "ready");
  for (const stored of [null, { ...named, id: "other" }, { ...named, contest_id: "other" }]) {
    const refused = fixture({ persistFails: true, stored });
    await refused.authorize();
    assert.equal(refused.gate().kind, "unavailable");
    assert.match(refused.gate().message, /storage is full/);
  }
});

test("a full device can still ask for approval to come back", async () => {
  const h = fixture({
    persistFails: true,
    start: async () => {
      throw approvalError;
    },
  });
  await h.authorize();
  assert.equal(h.gate().kind, "approval");
});

test("only an authorized re-entry clears the participant's contest finish receipt", async () => {
  const allowed = fixture();
  await allowed.authorize();
  assert.deepEqual(allowed.removed, [finishedContestKey("participant", "contest")]);
  const blocked = fixture({
    start: async () => {
      throw approvalError;
    },
  });
  await blocked.authorize();
  assert.deepEqual(blocked.removed, []);
});
function probes(gate) {
  const calls = [];
  const context = {
    dryRun: false,
    contestId: "contest",
    setupGate: gate,
    setupAccessReady: gate.kind === "ready",
    hasNativeBridge: () => true,
    resumeSetupRef: { current: null },
    resumeStartedAtRef: { current: null },
    readResumeSetup,
    RESUME_SETUP_KEY,
    getOrCreateDeviceId: () => "device",
    localStorage: {
      getItem: () =>
        JSON.stringify({
          sessionId: "session",
          contestId: "contest",
          deviceId: "device",
          cameraId: "camera",
          passedAt: Date.now(),
        }),
    },
    setCurrentStage: () => calls.push("stage1"),
    withTimeout: (promise) => promise,
    invokeStrict: async () => {
      calls.push("platform");
      return { os: "linux" };
    },
    setPlatform() {},
    setContextError() {},
  };
  evaluate(effectIncluding("readResumeSetup"), context)();
  evaluate(effectIncluding('"get_platform"'), context)();
  return calls;
}

for (const status of [null, "pending", "rejected", "expired", "consumed", "approved"]) {
  test(`${status ?? "missing"} approval GET never starts setup; explicit POST acknowledgement does`, async () => {
    const h = fixture({
      start: async () => {
        throw approvalError;
      },
      latest: async () => (status ? { uid: "request", status } : null),
    });
    await h.authorize();
    assert.equal(h.gate().kind, "approval");
    assert.deepEqual(probes(h.gate()), []);
    assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "authorize").length, 1);
    assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "latest").length, 1);
    assert.equal(
      h.calls.some((c) => Array.isArray(c) && c[0] === "request"),
      false
    );
  });
}

test("authorized first entry, approved entry and refresh retry mount checks only after matching POST echo", async () => {
  const h = fixture();
  await h.authorize();
  assert.equal(h.gate().kind, "ready");
  assert.deepEqual(probes(h.gate()), ["stage1", "platform"]);
  const initialId = h.context.setupAttemptRef.current;
  await h.authorize();
  assert.equal(h.context.setupAttemptRef.current, initialId);
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "latest").length, 0);
});

for (const invalid of [
  { ...ready, entry_attempt_id: undefined },
  { ...ready, entry_attempt_id: second },
  { ...ready, contest_uid: "other" },
  { ...ready, uid: "" },
  { ...ready, status: "submitted" },
]) {
  test(`old server or mismatched acknowledgement blocks checks: ${JSON.stringify(invalid)}`, async () => {
    const h = fixture({ start: async () => invalid });
    await h.authorize();
    assert.equal(h.gate().kind, "unavailable");
    assert.deepEqual(probes(h.gate()), []);
  });
}

test("a different final session cannot inherit the early authorization", () => {
  assert.throws(
    () => assertSetupAuthorization({ ...ready, uid: "other" }, "contest", first, "session"),
    /could not authorize/
  );
});

for (const error of [
  Error("offline"),
  { status: 503 },
  { status: 429 },
  { status: 409, code: "ENTRY_ATTEMPT_DEVICE_MISMATCH" },
]) {
  test(`unavailable or unrelated conflict does not request approval or mount checks: ${JSON.stringify(error)}`, async () => {
    const h = fixture({
      start: async () => {
        throw error;
      },
    });
    const real = globalThis.setTimeout;
    const waits = [];
    globalThis.setTimeout = (fn, ms) => {
      waits.push(ms);
      return real(fn, 0);
    };
    try {
      await h.authorize();
    } finally {
      globalThis.setTimeout = real;
    }
    assert.equal(h.gate().kind, "unavailable");
    assert.deepEqual(probes(h.gate()), []);
    assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "latest").length, 0);
    // Only an explicit overload answer is retried, with the same entry attempt.
    const opens = h.calls.filter((c) => Array.isArray(c) && c[0] === "authorize");
    const overloaded = error.status === 503 || error.status === 429;
    assert.equal(opens.length, overloaded ? 1 + SESSION_OPEN_RETRIES : 1);
    assert.equal(new Set(opens.map((c) => c[1].entryAttemptId)).size, 1);
    if (overloaded) assert.equal(waits.length, SESSION_OPEN_RETRIES);
  });
}

test("session open waits at least the server's Retry-After, then jitters", async () => {
  const waits = [];
  let opens = 0;
  const access = await authorizeSetupEntry(
    { contestId: "contest", attemptId: first },
    {
      start: async () => {
        if (++opens < 3) throw { status: 503, retryAfterSeconds: 5 };
        return ready;
      },
      latest: async () => null,
      sleep: async (ms) => void waits.push(ms),
      random: () => 0.5,
    }
  );
  assert.equal(access.kind, "ready");
  assert.equal(opens, 3);
  assert.deepEqual(waits, [6000, 7000]);
});

test("a timeout or network failure is not retried: the first create may still land", async () => {
  let opens = 0;
  await assert.rejects(
    authorizeSetupEntry(
      { contestId: "contest", attemptId: first },
      {
        start: async () => {
          opens++;
          throw { status: 0, message: "timed out" };
        },
        latest: async () => null,
        sleep: async () => assert.fail("must not wait"),
      }
    )
  );
  assert.equal(opens, 1);
});

test("pending status read failure fails closed and dry-run rehearsal makes no authorization request", async () => {
  const h = fixture({
    start: async () => {
      throw approvalError;
    },
    latest: async () => {
      throw Error("offline");
    },
  });
  await h.authorize();
  assert.equal(h.gate().kind, "unavailable");
  assert.deepEqual(probes(h.gate()), []);
  h.context.dryRun = true;
  await evaluate(named("authorizeSetup"), h.context)();
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "authorize").length, 1);
});

for (const boundary of ["exit", "unmount", "auth"]) {
  test(`late authorization after ${boundary} cannot publish readiness or recovery`, async () => {
    let finish;
    const h = fixture({
      start: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const pending = h.authorize();
    while (!finish) await Promise.resolve();
    if (boundary === "exit") h.context.setupLeavingRef.current = true;
    if (boundary === "unmount") h.context.authorizationEpochRef.current++;
    if (boundary === "auth") h.context.authState.current++;
    finish(ready);
    await pending;
    assert.equal(h.gate().kind, "checking");
    assert.equal(
      h.calls.some((c) => Array.isArray(c) && c[0] === "ams_active_session"),
      false
    );
  });
}

test("explicit approval requests are single-flight and accepted even when optional persistence fails", async () => {
  let finish;
  const h = fixture({
    persistFails: true,
    request: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  h.context.setupGateRef.current = { kind: "approval", sessionId: "session", request: null };
  const a = h.request();
  await h.request();
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "request").length, 1);
  finish({ uid: "request", status: "pending" });
  await a;
  assert.equal(h.gate().kind, "approval");
  assert.equal(h.gate().request.status, "pending");
  assert.deepEqual(probes(h.gate()), []);
});

test("failed nonce removal cannot reuse an old authorized nonce on the next entry", () => {
  const saved = storage();
  setupAttemptId(saved, "contest", () => first);
  saved.removeItem = () => {
    throw Error("denied");
  };
  assert.throws(() => clearSetupAttempt(saved), /denied/);
  assert.equal(
    setupAttemptId(saved, "contest", () => second),
    second
  );
});

test("manual approval status checks never consume or start setup, even when approval arrives", async () => {
  let finish;
  const h = fixture({
    latest: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  h.context.setupGateRef.current = {
    kind: "approval",
    sessionId: "session",
    request: { status: "pending" },
  };
  const refresh = evaluate(named("refreshSetupApproval"), h.context);
  const pending = refresh();
  await refresh();
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === "latest").length, 1);
  finish({ uid: "request", status: "approved" });
  await pending;
  assert.equal(h.gate().request.status, "approved");
  assert.deepEqual(probes(h.gate()), []);
  assert.equal(
    h.calls.some((c) => Array.isArray(c) && c[0] === "authorize"),
    false
  );
  await h.authorize();
  assert.equal(h.gate().kind, "ready");
  assert.deepEqual(probes(h.gate()), ["stage1", "platform"]);
});

/** Setup while it waits for the organizer, with the real polling on a clock of the test. */
function waitingSetup(latest, random = () => 0) {
  const timers = new Map();
  let id = 0;
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const busy = [];
  const h = fixture({ latest });
  h.context.setApprovalRequestBusy = (value) => busy.push(value);
  h.context.refreshSetupApproval = evaluate(named("refreshSetupApproval"), h.context);
  h.context.refreshApprovalRef = { current: h.context.refreshSetupApproval };
  h.context.startResumePolling = (refresh) => startResumePolling(refresh, random);
  const pending = { kind: "approval", sessionId: "session" };
  h.context.setupGateRef.current = { ...pending, request: { uid: "r", status: "pending" } };
  const code = effectIncluding("startResumePolling");
  globalThis.setTimeout = (fn, ms) => (timers.set(++id, { fn, ms }), id);
  globalThis.clearTimeout = (timer) => timers.delete(timer);
  return {
    ...h,
    busy,
    asked: () => h.calls.filter((c) => Array.isArray(c) && c[0] === "latest").length,
    delays: () => [...timers.values()].map((t) => t.ms),
    start: () => {
      h.context.setupGate = h.gate();
      return evaluate(code, h.context)();
    },
    tick: async () => {
      const [[timer, { fn }]] = timers;
      timers.delete(timer);
      fn();
      await new Promise((done) => setImmediate(done));
    },
    end: () => Object.assign(globalThis, real),
  };
}

test("setup notices the organizer's approval by itself and leaves the next step to the student", async () => {
  let status = "pending";
  const h = waitingSetup(async () => ({ uid: "r", status }));
  try {
    const stop = h.start();
    assert.deepEqual(h.delays(), [15_000]);
    const before = h.gate();
    await h.tick();
    assert.equal(h.asked(), 1);
    assert.equal(h.gate(), before, "no news is not read out again");
    status = "approved";
    await h.tick();
    assert.equal(h.gate().request.status, "approved");
    assert.deepEqual(h.busy, [], "no button changes under the pointer meanwhile");
    assert.ok(!h.calls.some((c) => Array.isArray(c) && c[0] === "authorize"));
    stop();
    assert.equal(h.start(), undefined, "an answered request is not asked for again");
  } finally {
    h.end();
  }
});

test("a failed automatic check changes nothing on the page and asks again later", async () => {
  const answers = [
    () => Promise.reject(Object.assign(Error("busy"), { retryAfterSeconds: 90 })),
    async () => null,
    async () => ({ uid: "r", status: "rejected", review_note: "Speak to me" }),
  ];
  const h = waitingSetup(() => answers.shift()());
  try {
    const stop = h.start();
    const before = h.gate();
    await h.tick();
    assert.equal(h.gate(), before);
    assert.deepEqual(h.delays(), [90_000]);
    await h.tick();
    assert.equal(h.gate(), before);
    await h.tick();
    assert.equal(h.gate().request.review_note, "Speak to me");
    stop();
  } finally {
    h.end();
  }
});

test("a press on Check approval status works while the automatic check is out", async () => {
  const waiting = [];
  const h = waitingSetup(() => new Promise((done) => waiting.push(done)));
  try {
    const stop = h.start();
    await h.tick();
    const pressed = h.context.refreshSetupApproval();
    assert.equal(h.asked(), 2);
    waiting[1]({ uid: "r", status: "approved" });
    await pressed;
    waiting[0]({ uid: "r", status: "pending" });
    await new Promise((done) => setImmediate(done));
    assert.equal(h.gate().request.status, "approved", "the older answer does not undo it");
    stop();
    // The other way round: the press fails after the automatic check has brought the news.
    h.context.setupGateRef.current = { ...h.gate(), request: { uid: "r", status: "pending" } };
    const late = h.context.refreshSetupApproval();
    h.context.setupGateRef.current = { ...h.gate(), request: { uid: "r", status: "approved" } };
    waiting[2](Promise.reject(Error("offline")));
    await late;
    assert.equal(h.gate().kind, "approval");
  } finally {
    h.end();
  }
});

test("nothing is asked while setup is not waiting for a decision, or after leaving", async () => {
  const h = waitingSetup(async () => ({ uid: "r", status: "approved" }));
  try {
    for (const gate of [
      { kind: "checking" },
      { kind: "approval", sessionId: "session", request: null },
      { kind: "approval", sessionId: "session", request: { uid: "r", status: "rejected" } },
    ]) {
      const kept = h.context.setupGateRef.current;
      h.context.setupGateRef.current = gate;
      assert.equal(h.start(), undefined);
      h.context.setupGateRef.current = kept;
    }
    const stop = h.start();
    h.context.setupLeavingRef.current = true;
    await h.tick();
    assert.equal(h.asked(), 0);
    stop();
    assert.deepEqual(h.delays(), []);
  } finally {
    h.end();
  }
});

// The 3 December rehearsal: 128 candidates, every one of them verified, and
// none of them able to reach the team lobby. Closing the proctor emptied
// sessionStorage, so the relaunch had no attempt id and minted a new one
// against a session the server still held open. That reads as a second
// sitting -- organizer approval, and a handoff that never matches -- so the
// contest screen sent them back through the whole verification window, every
// single time.
test("an attempt survives the proctor being closed and reopened", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    const before = storage();
    const id = setupAttemptId(before, "contest", () => first);
    assert.equal(id, first);
    assert.ok(mirror.getItem(SETUP_ATTEMPT_KEY), "the machine keeps a copy");

    // Relaunch: a brand new window, with nothing carried over in memory.
    const after = storage();
    assert.equal(
      setupAttemptId(after, "contest", () => second),
      first,
      "reopening resumes the same attempt rather than starting a second one"
    );
    assert.equal(
      JSON.parse(after.getItem(SETUP_ATTEMPT_KEY)).id,
      first,
      "and the window adopts it, so the handoff can match"
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

test("a different contest, and an explicit fresh entry, still start over", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    setupAttemptId(storage(), "contest", () => first);
    assert.equal(
      setupAttemptId(storage(), "other-contest", () => second),
      second,
      "the carried attempt belongs to one contest only"
    );
    // Entering from the home screen asks for `fresh`, which must never be
    // satisfied by a mirrored attempt: that is a new sitting.
    assert.equal(
      setupAttemptId(storage(), "contest", () => second, true),
      second
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

test("finishing a sitting clears the machine's copy, not just the window's", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    const window = storage();
    setupAttemptId(window, "contest", () => first);
    clearSetupAttempt(window);
    assert.equal(mirror.getItem(SETUP_ATTEMPT_KEY), null, "no stale attempt outlives the sitting");
    assert.equal(
      setupAttemptId(storage(), "contest", () => second),
      second,
      "the next sitting is genuinely new"
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

// A-08. Every relaunch goes launch gate, "Continue as", Home, and Home's mount
// effect cleared the attempt and its mirror, so the relaunch replay above could
// never happen in the app: the tests never ran the Home step. Home now ends
// only an attempt this window owned.
const homeSource = readFileSync(new URL("../../home/page.tsx", import.meta.url), "utf8");
function homeMount(window) {
  // The statements Home's mount effect runs on setup state, verbatim.
  const start = homeSource.indexOf("    // Returning Home ends setup ownership.");
  const end = homeSource.indexOf("    try {\n      setDisplayName(", start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  new Function(
    "clearSetupHandoff",
    "releaseWindowSetupAttempt",
    "sessionStorage",
    "setResumeStatus",
    homeSource.slice(start, end)
  )(
    () => calls.push("handoff"),
    releaseWindowSetupAttempt,
    window,
    (message) => calls.push(message)
  );
  return calls;
}

test("a relaunch that passes through Home resumes the attempt the server already holds", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    // Sitting 1: Enter mints the attempt in the first window.
    assert.equal(
      setupAttemptId(storage(), "contest", () => first, true),
      first
    );

    // Force-quit and relaunch: a new window with nothing in it, then Home mounts.
    const relaunched = storage();
    assert.deepEqual(homeMount(relaunched), ["handoff"]);
    assert.ok(mirror.getItem(SETUP_ATTEMPT_KEY), "Home leaves the machine's copy alone");

    // Resume, or Enter on the live card: openPreflight(id, "resume").
    assert.equal(
      setupAttemptId(relaunched, "contest", () => second, false),
      first,
      "the relaunch replays the attempt instead of presenting a second sitting"
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

test("returning Home inside a window still ends that window's attempt", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    const window = storage();
    setupAttemptId(window, "contest", () => first, true);
    homeMount(window);
    assert.equal(window.getItem(SETUP_ATTEMPT_KEY), null);
    assert.equal(mirror.getItem(SETUP_ATTEMPT_KEY), null, "no stale attempt outlives the sitting");
    assert.equal(
      setupAttemptId(window, "contest", () => second, false),
      second,
      "a later entry from this window is a new attempt"
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

test("a window whose storage cannot be read is treated as owning an attempt", () => {
  const mirror = storage();
  const saved = globalThis.localStorage;
  globalThis.localStorage = mirror;
  try {
    setupAttemptId(storage(), "contest", () => first, true);
    const broken = {
      ...storage(),
      getItem() {
        throw new Error("denied");
      },
    };
    releaseWindowSetupAttempt(broken);
    assert.equal(mirror.getItem(SETUP_ATTEMPT_KEY), null, "fails closed");
    assert.equal(
      setupAttemptId(storage(), "contest", () => second, false),
      second
    );
  } finally {
    globalThis.localStorage = saved;
  }
});

// The replayed attempt can belong to a session that ended while the app was
// closed. ams-api answers that with REENTRY_APPROVAL_REQUIRED and "Start a new
// entry attempt", and never consumes a grant for the attempt the session
// already holds, so replaying it after approval would ask for approval for
// ever. The approval answer therefore retires the attempt.
test("an approval answer retires the attempt, so the approved entry presents a new one", async () => {
  const ids = [first, second];
  const presented = [];
  let approved = false;
  const h = fixture({
    start: async (input) => {
      presented.push(input.entryAttemptId);
      // The server holds `first` on an ended session: only a new attempt can
      // consume the grant.
      if (!approved || input.entryAttemptId === first) throw approvalError;
      return { ...ready, entry_attempt_id: input.entryAttemptId };
    },
    latest: async () => (approved ? { uid: "request", status: "approved" } : null),
  });
  h.context.crypto.randomUUID = () => ids.shift();
  await h.authorize();
  assert.equal(h.gate().kind, "approval");
  approved = true;
  await h.authorize(); // "Continue to setup"
  assert.deepEqual(presented, [first, second]);
  assert.equal(h.gate().kind, "ready");
  assert.equal(h.context.setupAttemptRef.current, second);
});
