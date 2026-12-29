import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { approvalMessage, STORAGE_FULL_NOTE } from "./components/approval-feedback.ts";
import { closedWithContest, finishedContestKey } from "../../constants/storage-keys.ts";
import { endParticipantSession } from "../../lib/participant-exit.ts";
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n"
);
const refreshStart = source.indexOf("  const loadContests = useCallback(");
const refreshEnd = source.indexOf("  const refreshContests = useCallback(", refreshStart);
const refreshCode = ts.transpileModule(source.slice(refreshStart, refreshEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function contestRefreshFixture(lookup) {
  const contests = [
    { id: "finished", live: true },
    { id: "reset", live: true },
    { id: "unknown", live: true },
    { id: "without-receipt", live: true },
    { id: "practice", live: true, is_practice: true },
    { id: "ended", live: false },
  ];
  const key = (id) => finishedContestKey("participant", id);
  const receipts = new Map(
    contests.filter((contest) => contest.id !== "without-receipt").map(({ id }) => [key(id), id])
  );
  const reads = [];
  const applied = [];
  let generation = 0;
  const context = {
    useCallback: (fn) => fn,
    contestRefreshInFlightRef: { current: false },
    invitedContestsQuery: { mutate: async () => contests },
    currentParticipantUid: () => "participant",
    authGeneration: () => generation,
    finishedContestKey,
    localStorage: {
      getItem: (key) => receipts.get(key),
      removeItem: (key) => receipts.delete(key),
    },
    serverNow: () => 0,
    getContestEntryState: (contest) => ({ canEnter: contest.live }),
    getMyContestSession: async (id) => {
      reads.push(id);
      return lookup(id);
    },
    setContests: (value) => applied.push(value),
    appendSecurityEvent() {},
    setContestsLoading() {},
    setSessionsRefreshing() {},
    setSessionsError() {},
  };
  return {
    key,
    receipts,
    reads,
    applied,
    changeAccount: () => generation++,
    refresh: new Function(...Object.keys(context), `${refreshCode}; return loadContests;`)(
      ...Object.values(context)
    ),
  };
}

test("explicit Home refresh clears only receipts invalidated by a known session response", async () => {
  const h = contestRefreshFixture((id) =>
    id === "unknown" ? null : { contest_uid: id, status: id === "reset" ? "active" : "submitted" }
  );
  await h.refresh();
  assert.deepEqual(h.reads, ["finished", "reset", "unknown"]);
  assert.equal(h.receipts.has(h.key("reset")), false);
  for (const id of ["finished", "unknown", "practice", "ended"])
    assert.equal(h.receipts.has(h.key(id)), true);
  assert.equal(h.applied.length, 1);
});

test("a superseded account refresh stops receipt reads even if its last lookup rejects", async () => {
  let reject;
  const h = contestRefreshFixture(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      })
  );
  const refresh = h.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(reject);
  await h.refresh();
  h.changeAccount();
  reject(Error("old request failed"));
  await refresh;
  assert.deepEqual(h.reads, ["finished"]);
  assert.deepEqual(h.applied, []);
  assert.equal(h.receipts.has(h.key("finished")), true);
});
test("Home hands the finished mark on, and how the session ended", () => {
  const from = source.indexOf("  const contestsWithFinishStatus = useMemo(");
  const code = ts.transpileModule(
    source.slice(from, source.indexOf("\n  const [teamEntryMessage", from)),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const marks = {
    "of-6.3.0": '{"id":"a","confirmed_at":1}',
    submitted: '{"id":"b","confirmed_at":1,"ended":"submitted"}',
    closed: '{"id":"c","confirmed_at":1,"ended":"closed"}',
    practice: '{"id":"d","confirmed_at":1,"ended":"closed"}',
  };
  const contests = [...Object.keys(marks), "new"].map((id) => ({
    id,
    is_practice: id === "practice",
  }));
  const context = {
    useMemo: (compute) => compute(),
    identityHydrated: true,
    currentParticipantUid: () => "asha",
    contests,
    closedWithContest,
    finishedContestKey: (_who, id) => id,
    localStorage: { getItem: (id) => marks[id] ?? null },
  };
  const result = new Function(...Object.keys(context), `${code}; return contestsWithFinishStatus;`)(
    ...Object.values(context)
  );
  assert.deepEqual(
    result.map((one) => [one.id, one.session_finished, one.session_closed]),
    [
      ["of-6.3.0", true, false],
      ["submitted", true, false],
      ["closed", true, true],
      ["practice", undefined, undefined],
      ["new", undefined, undefined],
    ]
  );
});
const start = source.lastIndexOf(
  "  useEffect(() => {",
  source.indexOf("    // The token outlives the page:")
);
const end = source.indexOf("\n  }, []);", start) + "\n  }, []);".length;
assert.ok(start >= 0 && end > start);
const code = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
function hydrate({ deniedRead, session, deniedRemoval = false } = {}) {
  const state = {},
    removed = [];
  let cleanup;
  const context = {
    useEffect: (effect) => {
      cleanup = effect();
    },
    restoreToken() {},
    releaseWindowSetupAttempt() {},
    clearSetupHandoff() {},
    sessionStorage: {},
    setDisplayName: (value) => {
      state.name = value;
    },
    setIdentityHydrated: (value) => {
      state.hydrated = value;
    },
    setActiveSession: (value) => {
      state.session = value;
    },
    setResumeVerification: (value) => {
      state.verification = value;
    },
    setResumeStatus: (value) => {
      state.status = value;
    },
    STORAGE_KEYS: { DISPLAY_NAME: "display" },
    ACTIVE_SESSION_KEY: "session",
    recoveryEpochRef: { current: 0 },
    localStorage: {
      getItem: (key) => {
        if (deniedRead === key || deniedRead === "all") throw new Error("denied");
        return key === "display" ? "Candidate" : session;
      },
      removeItem: (key) => {
        removed.push(key);
        if (deniedRemoval) throw new Error("denied");
      },
    },
  };
  vm.runInNewContext(code, context);
  return { state, removed, cleanup, generation: context.recoveryEpochRef };
}
test("presentation read failure defaults name and still hydrates stored session", () => {
  const h = hydrate({ deniedRead: "display", session: JSON.stringify({ id: "saved" }) });
  assert.equal(h.state.name, "");
  assert.equal(h.state.hydrated, true);
  assert.equal(h.state.session.id, "saved");
  assert.equal(h.state.verification, "unverified");
  assert.match(h.state.status, /Validating/);
  h.cleanup();
  assert.equal(h.generation.current, 1);
});
for (const deniedRead of ["session", "all"]) {
  test(`required session read failure ${deniedRead} is explicit and cannot verify recovery`, () => {
    const h = hydrate({ deniedRead });
    assert.equal(h.state.hydrated, true);
    assert.equal(h.state.verification, "invalid");
    assert.equal(h.state.session, undefined);
    assert.match(h.state.status, /could not be accessed/);
    assert.equal(typeof h.cleanup, "function");
  });
}
for (const session of ["invalid json", "{}", "null"]) {
  test(`malformed session ${session} is removed, and removal failure stays explicit`, () => {
    const cleared = hydrate({ session });
    assert.deepEqual(cleared.removed, ["session"]);
    assert.equal(cleared.state.verification, "none");
    const denied = hydrate({ session, deniedRemoval: true });
    assert.equal(denied.state.verification, "invalid");
    assert.match(denied.state.status, /could not be accessed/);
    assert.equal(denied.state.hydrated, true);
    assert.deepEqual(denied.removed, ["session"]);
  });
}
test("normal hydration preserves presentation and leaves absent session alone", () => {
  const h = hydrate();
  assert.equal(h.state.name, "Candidate");
  assert.equal(h.state.hydrated, true);
  assert.equal(h.state.status, undefined);
  assert.deepEqual(h.removed, []);
});

// Execute the real page handlers with controlled server/storage outcomes.
const validationStart = source.indexOf("  async function validateStoredActiveSession(");
const validationEnd = source.indexOf("\n  useEffect(() => {", validationStart);
const validationCode = ts.transpileModule(source.slice(validationStart, validationEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const recoveryCheckStart = source.indexOf("  function recoveryCurrent(");
const recoveryCheckEnd = source.indexOf(
  "\n  /**\n   * Poll the resume request.",
  recoveryCheckStart
);
assert.ok(recoveryCheckStart >= 0 && recoveryCheckEnd > recoveryCheckStart);
const recoveryCheckCode = ts.transpileModule(source.slice(recoveryCheckStart, recoveryCheckEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
class ApiError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}
function validationHarness({ error, approvalError, live, writeDenied = false } = {}) {
  const session = { id: "saved", contest_id: "contest", resume_request_status: "PENDING" };
  const state = {
    session,
    stored: JSON.stringify(session),
    removed: 0,
    approvalCalls: 0,
    busy: false,
  };
  const context = {
    recoveryEpochRef: { current: 0 },
    ProctorApiError: ApiError,
    approvalMessage,
    STORAGE_FULL_NOTE,
    setApprovalUnavailable: (value) => {
      state.approvalUnavailable = value;
    },
    getSession: async () => {
      if (error) throw error;
      return live ?? { uid: "saved", contest_uid: "contest", status: "ACTIVE" };
    },
    latestResumeRequest: async () => {
      state.approvalCalls++;
      if (approvalError) throw approvalError;
      return { uid: "request", status: "PENDING" };
    },
    mergeResumeRequestIntoSession: (saved, request) => ({
      ...saved,
      resume_request_status: request?.status,
    }),
    setResumeBusy: (value) => {
      state.busy = value;
    },
    setResumeVerification: (value) => {
      state.verification = value;
    },
    setSessionWindow: (value) => {
      state.window = value;
    },
    setResumeStatus: (value) => {
      state.status = value;
    },
    setActiveSession: (value) => {
      state.session = value;
    },
    clearStoredActiveSession: (reason) => {
      state.removed++;
      state.stored = null;
      state.session = null;
      state.verification = "invalid";
      state.status = reason;
    },
    appendSecurityEvent() {},
    ACTIVE_SESSION_KEY: "session",
    localStorage: {
      getItem: () => state.stored,
      setItem: (_key, value) => {
        if (writeDenied) throw new Error("storage denied");
        state.stored = value;
      },
    },
  };
  vm.runInNewContext(recoveryCheckCode, context);
  vm.runInNewContext(validationCode, context);
  return {
    state,
    session,
    context,
    validate: (mode = "hydrate") => context.validateStoredActiveSession(session, mode),
  };
}
test("late validation of A cannot clear a newer onboarding session B", async () => {
  let rejectOld;
  const h = validationHarness();
  h.context.getSession = () =>
    new Promise((_resolve, reject) => {
      rejectOld = reject;
    });
  const pending = h.validate();
  const newer = JSON.stringify({ id: "B", contest_id: "contest-B" });
  h.state.stored = newer;
  rejectOld(new ApiError(404));
  await pending;
  assert.equal(h.state.stored, newer);
  assert.equal(h.state.removed, 0);
});
test("sign-out prevents an earlier verification response from restoring saved recovery", async () => {
  let resolveApproval;
  const h = validationHarness();
  h.context.latestResumeRequest = () =>
    new Promise((resolve) => {
      resolveApproval = resolve;
    });
  const pending = h.validate();
  for (let i = 0; i < 8 && !resolveApproval; i++) await Promise.resolve();
  assert.equal(typeof resolveApproval, "function");

  const signOutStart = source.indexOf("  async function signOut() {");
  const signOutEnd = source.indexOf("\n  // Match the existing resume guards", signOutStart);
  const signOutCode = ts.transpileModule(source.slice(signOutStart, signOutEnd), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const storage = h.context.localStorage;
  h.context.ACTIVE_SESSION_KEY = "ams_active_session";
  storage.ams_active_session = h.state.stored;
  storage.removeItem = (key) => {
    delete storage[key];
    h.state.stored = null;
  };
  h.context.signOutInFlightRef = { current: false };
  h.context.setConfirmDiscardOpen = () => {};
  h.context.setSigningOut = () => {};
  h.context.beginSignOut = () => {};
  h.context.logout = () => {};
  h.context.authGeneration = () => 0;
  h.context.clearQueryCache = () => {};
  h.context.hasNativeBridge = () => false;
  h.context.endParticipantSession = (kind, clearCache) =>
    endParticipantSession(kind, clearCache, storage);
  h.context.setTimeout = () => 1;
  h.context.router = { push: () => assert.fail("navigation should remain delayed") };
  vm.runInNewContext(signOutCode, h.context);
  await h.context.signOut();
  assert.equal(h.state.stored, null);
  resolveApproval({ uid: "request", status: "APPROVED" });
  await pending;
  assert.equal(h.state.stored, null, "old verification must not restore A after sign-out");
});
for (const error of [
  new TypeError("offline"),
  new Error("timeout"),
  new ApiError(429),
  new ApiError(500),
  new ApiError(503),
  new ApiError(401),
  new ApiError(403),
]) {
  test(`verification ${error.message} keeps recovery and permits explicit retry`, async () => {
    const h = validationHarness({ error });
    const before = h.state.stored;
    assert.equal(await h.validate("resume"), null);
    assert.equal(h.state.stored, before);
    assert.equal(h.state.session, h.session);
    assert.equal(h.state.removed, 0);
    assert.equal(h.state.verification, "retryable");
    assert.equal(h.state.busy, false);
    h.context.getSession = async () => ({ uid: "saved", contest_uid: "contest", status: "ACTIVE" });
    const resumed = await h.validate("resume");
    assert.equal(resumed.id, "saved");
    assert.equal(h.state.verification, "verified");
    assert.equal(h.state.session.resume_request_status, "PENDING");
  });
}
test("authoritative session 404 clears saved recovery", async () => {
  const h = validationHarness({ error: new ApiError(404) });
  assert.equal(await h.validate(), null);
  assert.equal(h.state.stored, null);
  assert.equal(h.state.removed, 1);
  assert.equal(h.state.verification, "invalid");
});
for (const live of [
  { uid: "saved", contest_uid: "other", status: "ACTIVE" },
  { uid: "saved", contest_uid: "contest", status: "SUBMITTED" },
  { uid: "saved", contest_uid: "contest", status: "ACTIVE", ended_at: "2026-10-24T00:00:00Z" },
]) {
  test(`definitive inactive or mismatched record clears recovery: ${JSON.stringify(live)}`, async () => {
    const h = validationHarness({ live });
    assert.equal(await h.validate(), null);
    assert.equal(h.state.removed, 1);
    assert.equal(h.state.approvalCalls, 0);
  });
  test(`definitive invalid record clears before an unavailable approval endpoint: ${JSON.stringify(live)}`, async () => {
    const h = validationHarness({ live, approvalError: new ApiError(503) });
    assert.equal(await h.validate("resume"), null);
    assert.equal(h.state.removed, 1);
    assert.equal(h.state.verification, "invalid");
    assert.equal(h.state.approvalCalls, 0);
    assert.equal(h.state.busy, false);
  });
}
test("unknown approval state keeps saved pending request and blocks entry", async () => {
  const h = validationHarness({ approvalError: new ApiError(503) });
  const before = h.state.stored;
  assert.equal(await h.validate("resume"), null);
  assert.equal(h.state.stored, before);
  assert.equal(h.state.session.resume_request_status, "PENDING");
  assert.equal(h.state.verification, "retryable");
});
test("verifying a session keeps its window for Home and leaves the words to the panel", async () => {
  const live = {
    uid: "saved",
    contest_uid: "contest",
    status: "active",
    phase: "running",
    ends_at: "2026-10-24T12:00:00Z",
  };
  const h = validationHarness({ live });
  h.context.latestResumeRequest = async () => null;
  await h.validate();
  assert.equal(h.state.status, null);
  assert.equal(h.state.window.phase, "running");
  assert.equal(h.state.window.ends_at, live.ends_at);
  // What is stored on the device stays as it was.
  assert.doesNotMatch(h.state.stored, /phase|ends_at/);
});
test("a full device keeps its recovery record and still lets a confirmed session resume", async () => {
  const h = validationHarness({ writeDenied: true });
  const before = h.state.stored;
  const verified = await h.validate("resume");
  assert.equal(verified.id, "saved");
  assert.equal(verified.contest_id, "contest");
  assert.equal(h.state.stored, before);
  assert.equal(h.state.removed, 0);
  assert.equal(h.state.verification, "verified");
  assert.ok(h.state.status.startsWith(approvalMessage("PENDING")), "the approval state stays");
  assert.ok(h.state.status.endsWith(STORAGE_FULL_NOTE));
  // The panel shows statuses with these words as errors; this one is not.
  assert.doesNotMatch(STORAGE_FULL_NOTE, /rejected|expired|failed|not found|mismatch|could not/i);
});

test("a full device never resumes a session the server does not confirm, or another's record", async () => {
  const gone = validationHarness({ writeDenied: true, error: new ApiError(404) });
  assert.equal(await gone.validate("resume"), null);
  const other = validationHarness({
    writeDenied: true,
    live: { uid: "saved", contest_uid: "other", status: "ACTIVE" },
  });
  assert.equal(await other.validate("resume"), null);
  const replaced = validationHarness({ writeDenied: true });
  replaced.state.stored = JSON.stringify({ id: "someone-else", contest_id: "contest" });
  assert.equal(await replaced.validate("resume"), null);
  assert.notEqual(replaced.state.verification, "verified");
});

test("Resume routes a verified approval to the early setup gate without consuming", async () => {
  const start = source.indexOf("  async function handleResumeActiveSession() {");
  const end = source.indexOf("\n  function handleSignOut()", start);
  const code = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const consumed = [];
  let polled = 0;
  const context = {
    activeSession: { id: "saved", contest_id: "contest" },
    resumeBusy: false,
    resumeInFlightRef: { current: false },
    setResumeStatus() {},
    setResumeVerification() {},
    validateStoredActiveSession: async () => ({
      id: "saved",
      contest_id: "contest",
      resume_request_status: "APPROVED",
    }),
    openPreflight: (contestId) => {
      consumed.push(contestId);
    },
    refreshResumeRequest: async () => {
      polled++;
    },
  };
  vm.runInNewContext(code, context);
  await Promise.all([context.handleResumeActiveSession(), context.handleResumeActiveSession()]);
  assert.deepEqual(consumed, ["contest"]);
  assert.equal(polled, 0);
  assert.equal(context.resumeInFlightRef.current, false);
});

// A-01. ams-api open_session re-admits a live session from the same device
// without organizer approval (adopts_attempt), and reopens practice freely.
// Home cannot know which rule applies, so Resume must ask the setup gate, which
// offers the approval request only when the server answers
// REENTRY_APPROVAL_REQUIRED. Filing a request from Home parked candidates on
// "Waiting for organizer approval" while the contest clock ran.
for (const [name, status] of [
  ["no request on record", undefined],
  ["an earlier grant already used", "consumed"],
  ["an earlier request rejected", "REJECTED"],
  ["an earlier request expired", "EXPIRED"],
]) {
  test(`Resume on a live verified session goes to the setup gate, not an approval request: ${name}`, async () => {
    const start = source.indexOf("  async function handleResumeActiveSession() {");
    const end = source.indexOf("\n  function handleSignOut()", start);
    const code = ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const entered = [];
    const context = {
      activeSession: { id: "saved", contest_id: "contest" },
      resumeBusy: false,
      resumeInFlightRef: { current: false },
      setResumeStatus() {},
      setResumeVerification() {},
      validateStoredActiveSession: async () => ({
        id: "saved",
        contest_id: "contest",
        status: "active",
        resume_request_status: status,
      }),
      openPreflight: (contestId, type) => entered.push([contestId, type]),
    };
    vm.runInNewContext(code, context);
    await context.handleResumeActiveSession();
    // Home has no way to file one: the only caller of requestResume is the setup gate.
    assert.doesNotMatch(
      source,
      /\brequestResume\b/,
      "no organizer approval request is filed from Home"
    );
    assert.deepEqual(entered, [["contest", "resume"]]);
    assert.equal(context.resumeInFlightRef.current, false);
  });
}

test("Resume leaves a pending approval request alone", async () => {
  const start = source.indexOf("  async function handleResumeActiveSession() {");
  const end = source.indexOf("\n  function handleSignOut()", start);
  const code = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [];
  const context = {
    activeSession: { id: "saved", contest_id: "contest" },
    resumeBusy: false,
    resumeInFlightRef: { current: false },
    setResumeStatus() {},
    setResumeVerification() {},
    validateStoredActiveSession: async () => ({
      id: "saved",
      contest_id: "contest",
      resume_request_status: "PENDING",
    }),
    openPreflight: () => calls.push("enter"),
  };
  vm.runInNewContext(code, context);
  await context.handleResumeActiveSession();
  assert.deepEqual(calls, []);
});

test("a late approval poll cannot reset Resume state during explicit Resume validation", async () => {
  const start = source.indexOf("  async function refreshResumeRequest(");
  const end = source.indexOf("\n  const refreshResumeRequestRef", start);
  const code = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let resolvePoll;
  const session = { id: "saved", resume_request_id: "request", resume_request_status: "APPROVED" };
  const writes = [];
  const context = {
    resumePollInFlightRef: { current: false },
    resumeConsumeInFlightRef: { current: false },
    resumeInFlightRef: { current: false },
    activeSessionRef: { current: session },
    recoveryEpochRef: { current: 0 },
    recoveryCurrent: () => true,
    latestResumeRequest: () =>
      new Promise((resolve) => {
        resolvePoll = resolve;
      }),
    mergeResumeRequestIntoSession: () => {
      throw new Error("late poll applied");
    },
    setResumeStatus: (value) => writes.push(value),
    setResumeBusy: (value) => writes.push(value),
  };
  vm.runInNewContext(code, context);
  const pending = context.refreshResumeRequest(session);
  assert.equal(context.resumePollInFlightRef.current, true);
  context.resumeInFlightRef.current = true;
  resolvePoll({ uid: "request", status: "APPROVED" });
  await pending;
  assert.deepEqual(writes, []);
  assert.equal(context.resumePollInFlightRef.current, false);
});

const panelSource = readFileSync(
  new URL("./components/SessionActionsPanel.tsx", import.meta.url),
  "utf8"
);
const panelStart = panelSource.indexOf("  const requestStatus =");
const panelEnd = panelSource.indexOf("\n  const hasQuietEmptyState", panelStart);
const panelCode =
  panelSource.slice(panelStart, panelEnd) +
  "\nresult = { resumeButtonDisabled, resumeButtonLabel };";
test("retry is actionable with a saved pending approval; pending status can be checked explicitly after verification", () => {
  for (const [verification, disabled, label] of [
    ["retryable", false, "Retry verification"],
    ["checking", true, "Check approval status"],
    ["verified", false, "Check approval status"],
    ["invalid", true, "Check approval status"],
  ]) {
    const context = {
      activeSession: { resume_request_status: "PENDING" },
      resumeStatus: null,
      resumeVerification: verification,
      resumeBusy: false,
    };
    vm.runInNewContext(panelCode, context);
    assert.equal(context.result.resumeButtonDisabled, disabled);
    assert.equal(context.result.resumeButtonLabel, label);
  }
});

// Execute the actual Enter handler: fresh nonce persistence is required before navigation.
const enterStart = source.indexOf("  const openPreflight = useCallback(");
const enterEnd = source.indexOf("\n  function clearStoredActiveSession", enterStart);
const enterCode = ts.transpileModule(source.slice(enterStart, enterEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
// 3 December, 18:00. Candidates armed during the verification window and
// waited. The card flips from "Begin Verification" to "Enter Contest" at the
// bell and passes sessionType "resume" -- but openPreflight ignored that
// argument and asked for a fresh attempt regardless. The server already held
// their session under the attempt they armed with, so entering read as a
// second sitting: 409, thrown back to verification, re-arm, enter, 409.
// Readiness reports every forty seconds, all passing, nobody in the lobby.
test("entering at the bell resumes the attempt the candidate armed with", () => {
  const calls = [];
  const context = {
    useCallback: (fn) => fn,
    hasNativeBridge: () => false,
    entryNavigationRef: { current: false },
    clearSetupHandoff: () => calls.push("cleared-handoff"),
    setupAttemptId: (_storage, contestId, uuid, fresh) => {
      calls.push(["attempt", contestId, Boolean(fresh)]);
    },
    sessionStorage: {},
    crypto: { randomUUID: () => "attempt" },
    cancelWaitingUpdate() {},
    router: { push: (path) => calls.push(path) },
    setEntryProblem: (problem) => problem && calls.push(problem.title),
  };
  const enter = new Function(...Object.keys(context), `${enterCode}; return openPreflight;`)(
    ...Object.values(context)
  );

  enter("contest", "resume");
  assert.deepEqual(
    calls.find((c) => Array.isArray(c) && c[0] === "attempt"),
    ["attempt", "contest", false],
    "a live contest must not mint a new attempt over the armed one"
  );
  assert.ok(!calls.includes("cleared-handoff"), "nor discard the setup already completed for it");

  calls.length = 0;
  context.entryNavigationRef.current = false;
  enter("contest", "new");
  assert.deepEqual(
    calls.find((c) => Array.isArray(c) && c[0] === "attempt"),
    ["attempt", "contest", true],
    "while a genuine new entry still starts a new attempt"
  );
});

test("Enter owns one navigation and cannot reuse an old attempt when fresh persistence fails", () => {
  for (const deny of [false, true]) {
    const calls = [];
    const context = {
      useCallback: (fn) => fn,
      hasNativeBridge: () => false,
      entryNavigationRef: { current: false },
      clearSetupHandoff() {},
      setupAttemptId: (_storage, contestId, uuid, fresh) => {
        assert.equal(fresh, true);
        calls.push([contestId, uuid()]);
        if (deny) throw Error("storage unavailable");
      },
      sessionStorage: {},
      crypto: { randomUUID: () => "fresh-attempt" },
      cancelWaitingUpdate() {},
      router: { push: (path) => calls.push(path) },
      setEntryProblem: (problem) => problem && calls.push(problem.title),
    };
    const enter = new Function(...Object.keys(context), `${enterCode}; return openPreflight;`)(
      ...Object.values(context)
    );
    enter("contest");
    if (!deny) enter("contest");
    assert.equal(
      calls.filter((call) => typeof call === "string" && call.startsWith("/session/")).length,
      deny ? 0 : 1
    );
    assert.equal(context.entryNavigationRef.current, !deny);
    if (deny) assert.match(calls.at(-1), /Could not start a new setup attempt/);
  }
});

test("why a contest cannot be entered stands above the list, and comes into view", () => {
  const above = source.slice(source.indexOf("<DashboardColumns"), source.indexOf("[contestsPanel,"));
  assert.match(above, /ref=\{entryMessageRef\}[\s\S]*\{entryProblem && /);
  const effect = source.match(/useEffect\(\(\) => \{[^}]*entryMessageRef[\s\S]*?\}, \[(.*?)\]\);/);
  assert.match(effect[0], /scrollIntoView/);
  // A new object for each press: the same sentence comes into view again.
  assert.equal(effect[1], "entryProblem, teamEntryMessage");
});

function signOutHarness() {
  const start = source.indexOf("  async function signOut() {");
  const end = source.indexOf("\n  // Match the existing resume guards", start);
  let resolveCleanup, rejectCleanup;
  const calls = { cleanup: 0, logout: 0, timers: [], navigation: [] };
  const context = {
    signOutInFlightRef: { current: false },
    recoveryEpochRef: { current: 0 },
    setConfirmDiscardOpen() {},
    setSigningOut() {},
    setActiveNav() {},
    setResumeStatus() {},
    beginSignOut() {},
    logout() {
      calls.logout++;
    },
    authGeneration: () => 0,
    clearQueryCache() {},
    hasNativeBridge: () => true,
    withTelemetryTimeout: (promise) => promise,
    window: {},
    flushNativeEvents: async () => {},
    invoke: () => {
      calls.cleanup++;
      return new Promise((resolve, reject) => {
        resolveCleanup = resolve;
        rejectCleanup = reject;
      });
    },
    localStorage: {
      ams_draft: "saved",
      removeItem(key) {
        delete this[key];
      },
    },
    endParticipantSession: (kind, clearCache) =>
      endParticipantSession(kind, clearCache, context.localStorage),
    setTimeout(callback) {
      calls.timers.push(callback);
    },
    router: { push: (path) => calls.navigation.push(path) },
  };
  vm.runInNewContext(
    ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    context
  );
  return {
    context,
    calls,
    complete: () => resolveCleanup(),
    fail: () => rejectCleanup(new Error("native cleanup failed")),
  };
}

test("repeated sign-out activation owns native cleanup and navigation once", async () => {
  const h = signOutHarness();
  const first = h.context.signOut();
  const repeats = Array.from({ length: 100 }, () => h.context.signOut());
  await new Promise((done) => setImmediate(done));
  assert.equal(h.calls.cleanup, 1);
  assert.equal(h.calls.logout, 1);
  h.complete();
  await first;
  await Promise.all(repeats);
  await h.context.signOut();
  assert.equal(h.calls.cleanup, 1, "guard remains held through delayed navigation");
  assert.equal(h.calls.timers.length, 1);
  h.calls.timers[0]();
  assert.deepEqual(h.calls.navigation, ["/"]);
});

test("failed sign-out cleanup preserves drafts and permits one deliberate retry", async () => {
  const h = signOutHarness();
  const first = h.context.signOut();
  await new Promise((done) => setImmediate(done));
  h.fail();
  await first;
  assert.equal(h.context.localStorage.ams_draft, "saved");
  assert.equal(h.calls.timers.length, 0);
  const retry = h.context.signOut();
  await new Promise((done) => setImmediate(done));
  assert.equal(h.calls.cleanup, 2);
  h.complete();
  await retry;
  assert.equal(h.context.localStorage.ams_draft, undefined);
  assert.equal(h.calls.timers.length, 1);
});
