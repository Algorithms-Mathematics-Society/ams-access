import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { AUTH_RECHECK_MS, onUnauthorized } from "./auth-loss.ts";
import {
  connectionLevel,
  heartbeatRetryMs,
  initialHeartbeatState,
  onFailure,
  onSuccess,
} from "../../../lib/heartbeat-policy.ts";

const source = roomSource();
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let heartbeatEffect;
let heartbeatDependencies;
let footerOnlineExpression;
function visit(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === "useEffect" &&
    node.arguments[0]?.getText(ast).includes("await heartbeat(sessionId)")
  ) {
    heartbeatEffect = node.arguments[0];
    heartbeatDependencies = node.arguments[1]?.getText(ast);
  }
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "FooterTrustStrip") {
    const prop = node.attributes.properties.find(
      (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === "online"
    );
    footerOnlineExpression = prop?.initializer?.expression?.getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(heartbeatEffect, "contest heartbeat effect must exist");
assert.match(heartbeatDependencies, /\bcontestId\b/, "contest change must cancel old refreshes");
const effectJs = ts.transpileModule(`const effect = ${heartbeatEffect.getText(ast)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

test("a failed heartbeat marks the footer reconnecting before the offline grace threshold", () => {
  assert.ok(footerOnlineExpression);
  const online = new Function("browserOnline", "connection", `return ${footerOnlineExpression};`);
  const initial = initialHeartbeatState();
  const degraded = onFailure(initial);
  assert.equal(connectionLevel(degraded), "degraded");
  assert.equal(online(true, connectionLevel(initial)), true);
  assert.equal(online(true, connectionLevel(degraded)), false);
  assert.equal(online(true, connectionLevel(onSuccess(degraded, 1000))), true);
  assert.equal(online(false, connectionLevel(initial)), false);
});

function harness(random = 0.5) {
  const requests = [];
  const contestRequests = [];
  const redirects = [];
  const movedSessions = [];
  const intervals = [];
  const timers = [];
  const retryBeatRef = { current: () => {} };
  const authRefusedRef = { current: () => {} };
  const referenceRevisionRef = { current: 0 };
  const referenceFetchInFlightRef = { current: false };
  // Announcements ride the same heartbeat and the same staggered-refresh
  // shape as the reference sheet, so the effect needs their bindings too.
  const seenRevisionRef = { current: 0 };
  const lastReplyRef = { current: null };
  const referenceDueRef = { current: false };
  const statementRevisionRef = { current: null };
  const announcementFetchInFlightRef = { current: false };
  const announcementRequests = [];
  const activeContestIdRef = { current: "contest-A" };
  const unauthorizedAtRef = { current: null };
  const resumeCountRef = { current: undefined };
  const draftSync = { closed: true };
  const clock = { now: Date.now() };
  const opened = clock.now;
  const wall = { jump: 0 };
  class ProctorApiError extends Error {
    constructor(status, code = "") {
      super(`HTTP ${status}`);
      this.status = status;
      this.code = code;
    }
  }
  const state = {
    browserOnline: false,
    heartbeat: { consecutiveFailures: 3, lastOkAtMs: null },
    phase: null,
    ended: null,
    bell: true,
    contest: { id: "contest-A", end_at: null, reference_sheet: null },
    announcements: [],
  };
  const set = (key) => (update) => {
    state[key] = typeof update === "function" ? update(state[key]) : update;
  };
  const bindings = {
    heartbeatOver: false,
    sessionId: "session-A",
    contestId: "contest-A",
    retryBeatRef,
    authRefusedRef,
    referenceRevisionRef,
    referenceFetchInFlightRef,
    seenRevisionRef,
    announcementFetchInFlightRef,
    shouldFetch: (seen, live) => Number.isSafeInteger(live) && live > 0 && live > seen,
    listAnnouncements: () =>
      new Promise((resolve, reject) => announcementRequests.push({ resolve, reject })),
    readAnnouncements: (rows) => (Array.isArray(rows) ? rows : []),
    setAnnouncements: set("announcements"),
    activeContestIdRef,
    heartbeat: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
    getPublishedReferenceSheet: () =>
      new Promise((resolve, reject) => contestRequests.push({ resolve, reject })),
    readReferenceSheet: (sheet) => sheet ?? null,
    onHeartbeatSuccess: (_previous, now) => ({ consecutiveFailures: 0, lastOkAtMs: now }),
    onHeartbeatFailure: (previous) => ({
      ...previous,
      consecutiveFailures: previous.consecutiveFailures + 1,
    }),
    setHeartbeatState: set("heartbeat"),
    heartbeatRetryMs: (tries, missed) => heartbeatRetryMs(tries, missed, () => random),
    setBrowserOnline: set("browserOnline"),
    setContestPhase: set("phase"),
    setClockSynced: () => {},
    resendAcks: () => (state.acksSentAgain = (state.acksSentAgain ?? 0) + 1),
    setContest: set("contest"),
    setBellRung: set("bell"),
    setSessionEnded: set("ended"),
    isBell: () => false,
    serverNow: () => Date.now(),
    handleContestExpiry: () => assert.fail("live contest must not expire"),
    reopenSessionRef: { current() {} },
    redirectAfterRelease: (destination) => redirects.push(destination),
    leaveMovedSession: (id) => movedSessions.push(id),
    ProctorApiError,
    repeatInSlot: (_session, period, callback) => {
      intervals.push({ callback, period });
      return () => {};
    },
    lastReplyRef,
    referenceDueRef,
    statementRevisionRef,
    lastStatementRevisionRef: { current: null },
    setLoadAttempt: (update) => (state.reloads = update(state.reloads ?? 0)),
    setTimeout: (callback, delay) => {
      const timer = { callback, delay, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      timer.cancelled = true;
    },
    Math: { random: () => random, floor: Math.floor },
    Date: { now: () => clock.now + wall.jump, parse: Date.parse },
    performance: { now: () => performance.now() + clock.now - opened },
    unauthorizedAtRef,
    resumeCountRef,
    sessionStartedAtRef: { current: null },
    draftSync,
    onUnauthorized,
    AUTH_RECHECK_MS,
  };
  return {
    requests,
    contestRequests,
    redirects,
    movedSessions,
    intervals,
    timers,
    referenceRevisionRef,
    referenceFetchInFlightRef,
    seenRevisionRef,
    lastReplyRef,
    resumeCountRef,
    sessionStartedAtRef: { current: null },
    draftSync,
    referenceDueRef,
    statementRevisionRef,
    announcementFetchInFlightRef,
    announcementRequests,
    activeContestIdRef,
    ProctorApiError,
    retryBeatRef,
    authRefusedRef,
    clock,
    wall,
    state,
    start(browserOnline, overrides = {}) {
      const scope = { ...bindings, browserOnline, contest: state.contest, ...overrides };
      return new Function(...Object.keys(scope), `${effectJs}; return effect();`)(
        ...Object.values(scope)
      );
    },
    runTimers() {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.callback();
    },
    // AUTH-1: a 401 is provisional. Let the recheck fire after the pause and
    // answer it with a second 401, which is what actually signs out.
    async confirmUnauthorized() {
      const recheck = timers.find((t) => t.delay === AUTH_RECHECK_MS && !t.cancelled);
      assert.ok(recheck, "a single 401 must schedule a recheck");
      assert.deepEqual(redirects, [], "a single 401 must not sign out");
      clock.now += AUTH_RECHECK_MS;
      recheck.cancelled = true;
      recheck.callback();
      requests.at(-1).reject(new ProctorApiError(401));
      await flush();
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test("device handoff leaves the workspace once and stops the heartbeat", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new h.ProctorApiError(409, "SESSION_DEVICE_MISMATCH"));
  await flush();
  assert.deepEqual(h.movedSessions, ["session-A"]);
  h.intervals[0].callback();
  h.retryBeatRef.current();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.redirects, []);
  stop();
});
test("a settled finish sends no more heartbeats, except where a team may be waiting", () => {
  const over = harness();
  assert.equal(over.start(true, { heartbeatOver: true }), undefined);
  assert.deepEqual([over.requests.length, over.intervals.length], [0, 0]);
  assert.match(heartbeatDependencies, /\bheartbeatOver\b/);
  const rule = /const heartbeatOver =([\s\S]*?);/.exec(source)[1];
  const isOver = new Function("lobbyState", "timeUpState", `return (${rule});`);
  for (const state of ["submitted", "closed", "terminated"]) {
    assert.equal(isOver({ status: "solo" }, state), true, state);
    for (const status of ["team", "loading", "error"])
      assert.equal(isOver({ status }, state), false, `${state}, ${status}`);
  }
  for (const state of ["idle", "submitting", "running", "error"])
    assert.equal(isOver({ status: "solo" }, state), false, state);
});
const live = (status = "active") => ({
  phase: "coding",
  ends_at: "2030-01-01T12:00:00Z",
  status,
});
const practiceLive = (revision) => ({
  ...live(),
  ends_at: null,
  ...(revision === undefined ? {} : { reference_revision: revision }),
});

// A backup refused at the bell switched backups off; the contest was extended
// while the session was still active, and nothing switched them on again.
test("a contest that goes on accepts backups again; a session that is over does not", async () => {
  for (const [status, off] of [
    ["active", false],
    ["submitted", true],
    ["terminated", true],
  ]) {
    const h = harness();
    const stop = h.start(true);
    h.requests[0].resolve({ ...live(status), resume_count: 2 });
    await flush();
    assert.equal(h.draftSync.closed, off, status);
    assert.equal(h.resumeCountRef.current, 2);
    stop();
  }
});

test("unchanged practice revision sends no reference request", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(0));
  await flush();
  assert.equal(h.contestRequests.length, 0);
  stop();
});

test("entry preload suppresses another GET and old API keeps the preloaded copy", async () => {
  const h = harness();
  h.referenceRevisionRef.current = 4;
  h.state.contest.reference_sheet = { revision: 4 };
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(4));
  await flush();
  h.retryBeatRef.current();
  h.requests[1].resolve(practiceLive());
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 0);
  assert.equal(h.state.contest.reference_sheet.revision, 4);
  stop();
});

test("unpublishing revision zero removes the old sheet only after a valid response", async () => {
  const h = harness();
  h.referenceRevisionRef.current = 4;
  h.state.contest.reference_sheet = { revision: 4 };
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(0));
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 4);
  h.runTimers();
  h.contestRequests[0].resolve({ revision: 0, reference_sheet: null });
  await flush();
  assert.equal(h.state.contest.reference_sheet, null);
  assert.equal(h.referenceRevisionRef.current, 0);
  stop();
});

test("changed revision retry while timer is pending schedules only one GET", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(2));
  await flush();
  h.retryBeatRef.current();
  h.requests[1].resolve(practiceLive(2));
  await flush();
  assert.equal(h.timers.filter((timer) => !timer.cancelled).length, 1);
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  stop();
});

test("many Retry clicks during a pending GET do not queue more reference fetches", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  for (let i = 1; i <= 20; i++) {
    h.retryBeatRef.current();
    h.requests[i].resolve(practiceLive(2));
    await flush();
  }
  assert.equal(h.timers.length, 0);
  assert.equal(h.contestRequests.length, 1);
  h.contestRequests[0].resolve({ revision: 1, reference_sheet: { revision: 1 } });
  await flush();
  assert.equal(h.contestRequests.length, 1);
  h.retryBeatRef.current();
  h.requests[21].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 2);
  stop();
});

test("termination and unmount cancel pending reference refresh", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.retryBeatRef.current();
  h.requests[1].resolve({ ...practiceLive(1), status: "terminated" });
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 0);
  stop();
});

test("practice publication refreshes the sheet without remounting or replacing it offline", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  assert.equal(h.contestRequests.length, 0, "changed revision waits for the staggered timer");
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  h.contestRequests[0].resolve({ revision: 1, reference_sheet: { revision: 1 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 1);
  assert.equal(h.referenceRevisionRef.current, 1);

  h.retryBeatRef.current();
  h.requests[1].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1, "unchanged revision makes no request");

  h.retryBeatRef.current();
  h.requests[2].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  h.contestRequests[1].reject(new Error("offline"));
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 1);
  assert.equal(h.state.heartbeat.consecutiveFailures, 0);

  h.retryBeatRef.current();
  h.requests[3].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  h.contestRequests[2].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 2);
  stop();
});

test("publish during an in-flight fetch does not overlap or install stale revision", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  h.retryBeatRef.current();
  h.requests[1].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1, "one in-flight request per client");
  h.contestRequests[0].resolve({ revision: 1, reference_sheet: { revision: 1 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet, null);

  h.retryBeatRef.current();
  h.requests[2].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  h.contestRequests[1].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 2);
  stop();
});

test("new revision retries on the next heartbeat after an old fetch times out", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  h.retryBeatRef.current();
  h.requests[1].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  h.contestRequests[0].reject(new Error("timeout"));
  await flush();
  assert.equal(h.contestRequests.length, 1);
  h.retryBeatRef.current();
  h.requests[2].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 2);
  h.contestRequests[1].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 2);
  stop();
});

test("new heartbeat effect does not overlap an old reference GET and can retry", async () => {
  const h = harness();
  const stopOld = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  stopOld();
  const stopNew = h.start(true);
  h.requests[1].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1, "old request must finish before the new one starts");
  h.contestRequests[0].resolve({ revision: 1, reference_sheet: { revision: 1 } });
  await flush();
  assert.equal(h.contestRequests.length, 1);
  h.retryBeatRef.current();
  h.requests[2].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 2);
  h.contestRequests[1].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 2);
  stopNew();
});

test("3000 changed revisions use staggered callbacks with deterministic offsets", async () => {
  const clients = Array.from({ length: 3000 }, (_, i) => harness(i / 3000));
  const stops = clients.map((client) => client.start(true));
  for (const client of clients) client.requests[0].resolve(practiceLive(1));
  await flush();
  const buckets = Array(10).fill(0);
  for (const client of clients) {
    assert.equal(client.contestRequests.length, 0);
    assert.equal(client.timers.length, 1);
    const delay = client.timers[0].delay;
    assert(delay >= 0 && delay < 10_000);
    buckets[Math.floor(delay / 1000)]++;
    client.runTimers();
    assert.equal(client.contestRequests.length, 1);
  }
  assert.equal(
    buckets.reduce((sum, count) => sum + count, 0),
    3000
  );
  assert(Math.max(...buckets) <= 301, `peak simulated second: ${Math.max(...buckets)}`);
  for (const stop of stops) stop();
});

test("3000 unchanged revision heartbeats schedule no extra GET", async () => {
  const clients = Array.from({ length: 3000 }, () => harness());
  const stops = clients.map((client) => client.start(true));
  for (const client of clients) client.requests[0].resolve(practiceLive(0));
  await flush();
  assert.equal(
    clients.reduce((sum, client) => sum + client.contestRequests.length, 0),
    0
  );
  assert.equal(
    clients.reduce((sum, client) => sum + client.timers.length, 0),
    0
  );
  for (const stop of stops) stop();
});

test("late practice response cannot change an unmounted room", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(2));
  await flush();
  h.runTimers();
  stop();
  h.contestRequests[0].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet, null);
  assert.equal(h.referenceRevisionRef.current, 0);
});

test("contest switch discards the old room response and its 401", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(practiceLive(1));
  await flush();
  h.runTimers();
  h.activeContestIdRef.current = "contest-B";
  h.state.contest = { id: "contest-B", reference_sheet: { revision: 7 } };
  h.contestRequests[0].resolve({ revision: 1, reference_sheet: { revision: 1 } });
  await flush();
  assert.equal(h.referenceRevisionRef.current, 0);
  assert.equal(h.state.contest.reference_sheet.revision, 7);
  stop();

  const auth = harness();
  const stopAuth = auth.start(true);
  auth.requests[0].resolve(practiceLive(1));
  await flush();
  auth.runTimers();
  auth.activeContestIdRef.current = "contest-B";
  auth.contestRequests[0].reject(new auth.ProctorApiError(401));
  await flush();
  assert.deepEqual(auth.redirects, []);
  stopAuth();
});

test("timed contests do not fetch another reference sheet on heartbeat", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(live());
  await flush();
  assert.equal(h.contestRequests.length, 0);
  stop();
});

test("current practice metadata 401 releases, but a stale 401 does not", async () => {
  const stale = harness();
  const stopStale = stale.start(true);
  stale.requests[0].resolve(practiceLive(1));
  await flush();
  stale.runTimers();
  stale.retryBeatRef.current();
  stale.requests[1].resolve(practiceLive(1));
  await flush();
  stale.contestRequests[0].reject(new stale.ProctorApiError(401));
  await flush();
  assert.deepEqual(stale.redirects, []);
  stopStale();

  const current = harness();
  const stopCurrent = current.start(true);
  current.requests[0].resolve(practiceLive(1));
  await flush();
  current.runTimers();
  current.contestRequests[0].reject(new current.ProctorApiError(401));
  await flush();
  await current.confirmUnauthorized();
  assert.deepEqual(current.redirects, ["/login"]);
  stopCurrent();
});

test("manual Retry accepts an authoritative heartbeat while navigator stays offline", async () => {
  const h = harness();
  const stopOnline = h.start(true);
  assert.equal(h.requests.length, 1);
  stopOnline();
  const stopOffline = h.start(false);
  h.retryBeatRef.current();
  assert.equal(h.requests.length, 2, "Retry must make a fresh heartbeat request");
  h.requests[1].resolve(live());
  await flush();
  assert.equal(h.state.browserOnline, true);
  assert.equal(h.state.heartbeat.consecutiveFailures, 0);
  assert.equal(h.state.phase, "coding");
  assert.equal(h.state.bell, false);

  h.requests[0].resolve(live("terminated"));
  await flush();
  assert.equal(h.state.ended, null, "pre-disconnect response must remain stale");
  stopOffline?.();
  h.retryBeatRef.current();
  assert.equal(h.requests.length, 2, "unmounted Retry must not send another heartbeat");
});

test("an older manual Retry cannot overwrite newer periodic authoritative session state", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(live());
  await flush();
  h.retryBeatRef.current();
  h.intervals[0].callback();
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve(live());
  await flush();
  h.requests[1].resolve(live("terminated"));
  await flush();
  assert.equal(h.state.ended, null);
  stop();
});

test("offline heartbeat polls once a minute until the server confirms reconnection", async () => {
  const h = harness();
  const stop = h.start(false);
  assert.equal(h.requests.length, 0, "offline setup should not start an immediate request");
  assert.equal(h.intervals[0]?.period, 60_000);
  h.intervals[0].callback();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(live());
  await flush();
  assert.equal(h.state.browserOnline, true);
  stop();
});

test("a pending older 401 still releases after a newer transport failure", async () => {
  const h = harness();
  const stop = h.start(true);
  h.retryBeatRef.current();
  h.requests[1].reject(new Error("network lost"));
  await flush();
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  await h.confirmUnauthorized();
  assert.deepEqual(h.redirects, ["/login"]);
  stop();
});

test("an older 401 cannot undo a newer accepted heartbeat", async () => {
  const h = harness();
  const stop = h.start(true);
  h.retryBeatRef.current();
  h.requests[1].resolve(live());
  await flush();
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  assert.deepEqual(h.redirects, []);
  stop();
});

test("a single 401 is rechecked, and a success in between keeps the candidate in", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  assert.deepEqual(h.redirects, []);
  const recheck = h.timers.find((t) => t.delay === AUTH_RECHECK_MS);
  assert.ok(recheck, "a recheck is scheduled");
  recheck.callback();
  h.requests.at(-1).resolve(live());
  await flush();
  assert.deepEqual(h.redirects, []);
  stop();
});

test("3000 repeated manual retries share one pending heartbeat and do not replay after exit", async () => {
  const h = harness();
  const stop = h.start(false);
  for (let i = 0; i < 3000; i++) h.retryBeatRef.current();
  assert.equal(h.requests.length, 1);
  h.requests[0].reject(new Error("offline"));
  await flush();
  h.retryBeatRef.current();
  assert.equal(h.requests.length, 2, "an explicit retry is available after failure");
  const oldRetry = h.retryBeatRef.current;
  stop();
  h.requests[1].resolve(live());
  await flush();
  oldRetry();
  h.retryBeatRef.current();
  assert.equal(h.requests.length, 2);
  assert.equal(h.state.browserOnline, false, "late response must not update a closed room");
});

// D-07: a 401 from Submit or Run reaches the same AUTH-1 handling as the
// heartbeat's own: rechecked after the pause, signed out on a second 401
// through the room's one exit, and nothing after the room is gone.
test("a 401 from Submit or Run is rechecked and signs out through the room's exit", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].resolve(live());
  await flush();
  h.authRefusedRef.current(new h.ProctorApiError(401));
  await h.confirmUnauthorized();
  assert.deepEqual(h.redirects, ["/login"]);
  stop();
  assert.doesNotThrow(() => h.authRefusedRef.current(new h.ProctorApiError(401)));
});

test("a 401 from Submit after the heartbeat's own 401 confirms the sign-out at once", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  assert.deepEqual(h.redirects, []);
  h.clock.now += AUTH_RECHECK_MS;
  h.authRefusedRef.current(new h.ProctorApiError(401));
  await flush();
  assert.deepEqual(h.redirects, ["/login"]);
  stop();
});

// Solo-round follow-up item 5: on the neutral entry screen the contest is not
// loaded yet (it waits for the team probe), and a pending announcement was
// never fetched. It is fetched with the session's contest id; a response for
// a contest other than the one loaded is still dropped.
test("a pending announcement is fetched before the contest has loaded", async () => {
  const h = harness();
  h.activeContestIdRef.current = null;
  const stop = h.start(true);
  h.requests[0].resolve({ ...live(), announcement_revision: 1 });
  await flush();
  h.runTimers();
  assert.equal(h.announcementRequests.length, 1, "no fetch while the contest loads");
  h.announcementRequests[0].resolve([{ uid: "a1" }]);
  await flush();
  assert.deepEqual(h.state.announcements, [{ uid: "a1" }]);
  assert.equal(h.seenRevisionRef.current, 1);
  stop();
});

test("an announcement for another loaded contest is still dropped", async () => {
  const h = harness();
  h.activeContestIdRef.current = "contest-B";
  const stop = h.start(true);
  h.requests[0].resolve({ ...live(), announcement_revision: 1 });
  await flush();
  h.runTimers();
  assert.equal(h.announcementRequests.length, 0);
  // Loaded meanwhile as another contest: the reply is not this room's.
  h.activeContestIdRef.current = null;
  h.retryBeatRef.current();
  h.requests.at(-1).resolve({ ...live(), announcement_revision: 1 });
  await flush();
  h.runTimers();
  h.activeContestIdRef.current = "contest-B";
  h.announcementRequests[0].resolve([{ uid: "a1" }]);
  await flush();
  assert.deepEqual(h.state.announcements, []);
  stop();
});

// Mutants U4, U5 (review of #541): once the room has signed out, or is gone,
// a late 401 from Submit or Run neither signs out again nor schedules a check.
test("a 401 from Submit after the sign-out or after the room is gone does nothing", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  await h.confirmUnauthorized();
  assert.deepEqual(h.redirects, ["/login"]);
  h.clock.now += 10 * AUTH_RECHECK_MS;
  h.authRefusedRef.current(new h.ProctorApiError(401));
  await flush();
  assert.deepEqual(h.redirects, ["/login"], "signed out twice");
  stop();
  const later = harness();
  const stopLater = later.start(true);
  const handler = later.authRefusedRef.current;
  stopLater();
  assert.notEqual(later.authRefusedRef.current, handler, "the gone room's handler is still wired");
  const timers = later.timers.length;
  later.authRefusedRef.current(new later.ProctorApiError(401));
  handler(new later.ProctorApiError(401));
  assert.equal(later.timers.length, timers, "a gone room scheduled a recheck");
  assert.deepEqual(later.redirects, []);
});

// ── requests the room does not need to repeat ─────────────────────────────

const recent = (over = {}, ageMs = 1_000) => ({
  live: { ...live(), uid: "session-A", ...over },
  at: performance.now() - ageMs,
});

test("a room whose entry was just answered sends no heartbeat until its own moment", async () => {
  const h = harness();
  h.lastReplyRef.current = recent({ announcement_revision: 3, statement_revision: 5 });
  const stop = h.start(true);
  assert.equal(h.requests.length, 0);
  assert.equal(h.intervals[0].period, 60_000, "the minute heartbeat runs");
  // What the entry said is used: the clock, the paper's revision, and an
  // announcement made before the start.
  assert.equal(h.state.phase, "coding");
  assert.equal(h.statementRevisionRef.current, 5);
  h.runTimers();
  assert.equal(h.announcementRequests.length, 1);
  stop();
});

test("an old answer, or one about another session, is asked again at once", () => {
  for (const reply of [recent({}, 31_000), recent({ uid: "session-B" }), null]) {
    const h = harness();
    h.lastReplyRef.current = reply;
    const stop = h.start(true);
    assert.equal(h.requests.length, 1);
    stop();
  }
});

test("a returning connection still sends a heartbeat at once", () => {
  const h = harness();
  h.lastReplyRef.current = recent();
  h.start(false)();
  const stop = h.start(true);
  assert.equal(h.requests.length, 1);
  stop();
});

test("a correction made while the paper loaded survives the effect starting again", async () => {
  const h = harness();
  h.statementRevisionRef.current = 5;
  const stop = h.start(true);
  h.requests[0].resolve({ ...live(), uid: "session-A", statement_revision: 6 });
  await flush();
  stop(); // The paper arrived: the pending reload is cancelled with the effect.
  h.runTimers();
  assert.equal(h.state.reloads, undefined);
  const again = h.start(true);
  assert.equal(h.requests.length, 1, "no second heartbeat");
  h.runTimers();
  assert.equal(h.state.reloads, 1);
  again();
});

test("the first correction of a contest is noticed by the first heartbeat", async () => {
  const h = harness();
  // The paper was read when nothing had been corrected yet.
  h.statementRevisionRef.current = 0;
  const stop = h.start(true);
  h.requests[0].resolve({ ...live(), uid: "session-A", statement_revision: 6 });
  await flush();
  h.runTimers();
  assert.equal(h.state.reloads, 1);
  stop();
});

test("the reference sheet a one-request paper left out is read once, afterwards", async () => {
  const h = harness();
  h.referenceDueRef.current = true;
  h.lastReplyRef.current = recent({ reference_revision: 2 });
  const stop = h.start(true);
  assert.equal(h.contestRequests.length, 0, "not together with the paper");
  h.runTimers();
  assert.equal(h.contestRequests.length, 1);
  h.contestRequests[0].resolve({ revision: 2, reference_sheet: { revision: 2 } });
  await flush();
  assert.equal(h.state.contest.reference_sheet.revision, 2);
  h.retryBeatRef.current();
  h.requests[0].resolve({ ...live(), uid: "session-A", reference_revision: 3 });
  await flush();
  h.runTimers();
  assert.equal(h.contestRequests.length, 1, "a timed contest is not refreshed later");
  stop();
});

test("a contest without a reference sheet causes no request for one", () => {
  const h = harness();
  h.referenceDueRef.current = true;
  h.lastReplyRef.current = recent({ reference_revision: 0 });
  const stop = h.start(true);
  h.runTimers();
  assert.equal(h.contestRequests.length, 0);
  stop();
});

// ── after a missed beat ───────────────────────────────────────────────────
// End to end run of 2026-12-23, bug 2: a server away for 9 seconds left the
// room blocked until the next minute's beat.

const waiting = (h) => h.timers.filter((timer) => !timer.cancelled);
/** Runs the one retry that is waiting, and returns how long it waited. */
const retryNow = (h) => {
  const [timer, ...others] = waiting(h);
  assert.equal(others.length, 0, "one retry at a time");
  timer.cancelled = true;
  timer.callback();
  return timer.delay;
};

test("a missed beat is retried within seconds until one succeeds, then the minute returns", async () => {
  const h = harness();
  h.state.heartbeat = { consecutiveFailures: 0, lastOkAtMs: 1 };
  const stop = h.start(true);
  h.requests[0].reject(new h.ProctorApiError(0));
  await flush();
  assert.equal(h.state.heartbeat.consecutiveFailures, 1, "the room is told at the first miss");
  for (let n = 1; n <= 5; n++) {
    assert.equal(retryNow(h), 7_500);
    assert.equal(h.requests.length, n + 1);
    h.requests[n].reject(new h.ProctorApiError(0));
    await flush();
  }
  retryNow(h);
  h.requests.at(-1).resolve(live());
  await flush();
  assert.equal(h.state.heartbeat.consecutiveFailures, 0, "the overlay clears");
  assert.deepEqual(waiting(h), [], "no retry after a success");
  assert.equal(h.intervals.length, 1, "the minute's beat never stopped");
  stop();
});

test("failed retries neither clear the overlay nor count towards a sustained outage", async () => {
  const h = harness();
  h.state.heartbeat = { consecutiveFailures: 0, lastOkAtMs: 1 };
  const stop = h.start(true);
  h.requests[0].reject(new Error("network lost"));
  await flush();
  const first = h.state.heartbeat;
  for (let n = 1; n <= 7; n++) {
    retryNow(h);
    h.requests[n].reject(new Error("network lost"));
    await flush();
  }
  // The same object: no render, so the 12 s before the dialog keeps running.
  assert.equal(h.state.heartbeat, first);
  // A minute of silence is still one miss, and the third minute is "offline".
  for (const level of ["degraded", "offline"]) {
    h.intervals[0].callback();
    h.requests.at(-1).reject(new Error("network lost"));
    await flush();
    assert.equal(connectionLevel(h.state.heartbeat), level);
  }
  stop();
});

test("a beat of any other kind replaces the waiting retry", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new Error("network lost"));
  await flush();
  assert.equal(waiting(h).length, 1);
  h.intervals[0].callback();
  assert.deepEqual(waiting(h), [], "nothing is sent beside a beat in flight");
  h.requests[1].reject(new Error("network lost"));
  await flush();
  assert.equal(waiting(h).length, 1);
  h.retryBeatRef.current();
  assert.deepEqual(waiting(h), []);
  h.requests[2].resolve(live());
  await flush();
  assert.deepEqual(waiting(h), []);
  stop();
});

test("a busy server's Retry-After is respected, and its refusals space the retries out", async () => {
  const h = harness();
  const stop = h.start(true);
  const busy = Object.assign(new h.ProctorApiError(503), { retryAfterSeconds: 4 });
  h.requests[0].reject(busy);
  await flush();
  const waits = [];
  for (let n = 1; n <= 4; n++) {
    waits.push(retryNow(h));
    h.requests[n].reject(busy);
    await flush();
  }
  assert.deepEqual(waits, [11_500, 14_000, 16_500, 16_500]);
  // A success starts the next outage from the beginning.
  retryNow(h);
  h.requests[5].resolve(live());
  await flush();
  h.intervals[0].callback();
  h.requests[6].reject(busy);
  await flush();
  assert.equal(retryNow(h), 11_500);
  stop();
});

test("leaving the room, a sign-out and a moved session end the retries", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new Error("network lost"));
  await flush();
  stop();
  assert.deepEqual(waiting(h), []);

  for (const refusal of [[401], [409, "SESSION_DEVICE_MISMATCH"]]) {
    const over = harness();
    const stopOver = over.start(true);
    over.requests[0].reject(new Error("network lost"));
    await flush();
    retryNow(over);
    over.requests[1].reject(new over.ProctorApiError(...refusal));
    await flush();
    if (refusal[0] === 401) await over.confirmUnauthorized();
    assert.deepEqual(waiting(over), []);
    stopOver();
  }
});

test("while the browser says offline the server is still asked every few seconds", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new Error("network lost"));
  await flush();
  stop(); // The browser noticed too, and the effect starts again.
  const stopOffline = h.start(false);
  assert.equal(h.requests.length, 1, "nothing at once");
  assert.equal(retryNow(h), 7_500);
  // The network came back without an "online" event.
  h.requests[1].resolve(live());
  await flush();
  assert.equal(h.state.browserOnline, true);
  assert.deepEqual(waiting(h), []);
  stopOffline();
});

test("a computer clock that jumps between two refusals does not sign the candidate out", async () => {
  const h = harness();
  h.start(true);
  h.requests[0].reject(new h.ProctorApiError(401));
  await flush();
  h.wall.jump = 60 * 60 * 1000;
  h.authRefusedRef.current(new h.ProctorApiError(401));
  assert.deepEqual(h.redirects, [], "the pause between the two has not passed");
});

test("an answered beat sends again what staff have not received, a missed one does not", async () => {
  const h = harness();
  const stop = h.start(true);
  h.requests[0].reject(new Error("no connection"));
  await new Promise(setImmediate);
  assert.equal(h.state.acksSentAgain, undefined);
  h.runTimers();
  h.requests[1].resolve({ phase: "live" });
  await new Promise(setImmediate);
  assert.equal(h.state.acksSentAgain, 1);
  stop();
});
