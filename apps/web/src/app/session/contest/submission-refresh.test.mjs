import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import {
  newSubmissionHistory,
  refreshPendingSubmissions,
  refreshSubmissionHistory,
  sameAttempts,
} from "./attempt-adapter.ts";
import * as submissionState from "./submission-state.ts";
const { attemptsForProblem, isPendingSubmissionStatus } = submissionState;
const { failedPollDelayMs, verdictPollDelayMs } = submissionState;

const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
// Exercise the actual local hooks without mounting unrelated native effects.
const start = source.indexOf("  const submissionRefreshRef = useRef<");
const end = source.indexOf("\n  /**", start);
assert.ok(start >= 0 && end > start);
const { outputText } = ts.transpileModule(
  `function render(sessionId, activeQ, questions) {${source.slice(start, end)}\nreturn fetchSubmissions;}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
);
function harness() {
  const ref = { current: null },
    requests = [],
    writes = [],
    errors = [];
  let cleanup, effect, previousSession;
  const state = {
    loading: false,
    history: "loading",
    attempts: [],
    results: { run: ["independent"] },
  };
  const set = (key) => (value) => {
    state[key] = typeof value === "function" ? value(state[key]) : value;
    writes.push(key);
  };
  const context = {
    Promise,
    useRef: () => ref,
    useCallback: (fn) => fn,
    useEffect: (nextEffect, [session]) => {
      if (previousSession === session) return;
      cleanup?.();
      effect = nextEffect;
      cleanup = effect();
      previousSession = session;
    },
    setLoadingSubmissions: set("loading"),
    setSubmissionHistoryStatus: set("history"),
    setAllSubmissionsList: set("attempts"),
    setTestResults: set("results"),
    performance: { now: () => 0 },
    sameAttempts,
    ProctorApiError: class extends Error {
      retryAfterSeconds = 30;
    },
    listMySubmissions: (session, label, limit) =>
      new Promise((resolve, reject) => requests.push({ session, label, limit, resolve, reject })),
    // The real history fold; the fixtures' rows are already in the room's shape.
    newSubmissionHistory,
    refreshSubmissionHistory: (history, labels, limit, list) =>
      refreshSubmissionHistory(history, labels, limit, async (label) =>
        (await list(label)).map((row) => ({ uid: row.id, ...row }))
      ),
    refreshPendingSubmissions: (history, accepted, limit, list) =>
      refreshPendingSubmissions(history, accepted, limit, async (label, wanted) =>
        (await list(label, wanted)).map((row) => ({ uid: row.id, ...row }))
      ),
    SUBMISSION_HISTORY_LIMIT: 3,
    toAttemptRecords: (records) => records,
    mergeAttemptTestResults: (previous, attempts) => ({
      ...previous,
      ...Object.fromEntries(attempts.map((a) => [a.id, a.testcases])),
    }),
    console: { error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(outputText, context);
  return {
    state,
    requests,
    writes,
    errors,
    ApiError: context.ProctorApiError,
    owner: () => ref.current,
    render: (session = "A", activeQ = 0, questions = [{ id: "A" }, { id: "B" }]) =>
      context.render(session, activeQ, questions),
    unmount: () => cleanup?.(),
    replay: () => {
      cleanup?.();
      cleanup = effect();
    },
  };
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const attempt = (status) => [{ id: "attempt", status, testcases: [status] }];

test("slow refresh and rapid question switches share one subsequent GET", async () => {
  const h = harness(),
    first = h.render()();
  await flush();
  const next = h.render("A", 1)();
  assert.equal(h.render("A", 0)(), next);
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(attempt("RUNNING"));
  await first;
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(h.state.loading, true);
  h.requests[1].resolve(attempt("ACCEPTED"));
  await next;
  assert.equal(h.state.attempts[0].status, "ACCEPTED");
  assert.equal(h.state.loading, false);
  assert.deepEqual(h.state.results.run, ["independent"]);
});

test("post-submit waits for a fresh GET but not subsequent polling", async () => {
  const h = harness(),
    refresh = h.render(),
    first = refresh();
  await flush();
  let submitted = false;
  const postSubmit = refresh().then(() => {
    submitted = true;
  });
  h.requests[0].resolve(attempt("RUNNING"));
  await first;
  await flush();
  assert.equal(submitted, false);
  const laterPoll = refresh();
  h.requests[1].resolve(attempt("ACCEPTED"));
  await postSubmit;
  await flush();
  assert.equal(submitted, true);
  assert.equal(h.requests.length, 3);
  assert.equal(h.state.loading, true);
  h.requests[2].resolve(attempt("ACCEPTED"));
  await laterPoll;
  assert.equal(h.state.loading, false);
});

for (const fail of [false, true]) {
  test(`session change ignores old ${fail ? "failure" : "success"}, finally and queue`, async () => {
    const h = harness(),
      oldRefresh = h.render(),
      old = oldRefresh(),
      queued = oldRefresh();
    await flush();
    const current = h.render("B")();
    await flush();
    const count = h.writes.length;
    if (fail) h.requests[0].reject(new Error("old failure"));
    else h.requests[0].resolve(attempt("RUNNING"));
    await Promise.all([old, queued, oldRefresh()]);
    assert.equal(h.writes.length, count);
    assert.equal(h.errors.length, 0);
    assert.equal(h.requests.length, 2);
    assert.equal(h.state.loading, true);
    h.requests[1].resolve(attempt("ACCEPTED"));
    await current;
    assert.equal(h.state.attempts[0].status, "ACCEPTED");
  });
}

test("unmount discards late failure and queued refresh", async () => {
  const h = harness(),
    refresh = h.render(),
    first = refresh(),
    queued = refresh();
  await flush();
  h.unmount();
  const count = h.writes.length;
  h.requests[0].reject(new Error("late failure"));
  await Promise.all([first, queued, refresh()]);
  assert.equal(h.writes.length, count);
  assert.equal(h.errors.length, 0);
  assert.equal(h.requests.length, 1);
});

test("effect replay before dispatch skips old GET and permits new owner", async () => {
  const h = harness(),
    refresh = h.render(),
    old = refresh();
  h.replay();
  const current = refresh();
  await old;
  await flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.loading, true);
  h.requests[0].resolve(attempt("ACCEPTED"));
  await current;
  assert.equal(h.state.loading, false);
});

test("queued ownership survives the completion-to-follow-up microtask gap", async () => {
  const h = harness(),
    refresh = h.render(),
    first = refresh();
  await flush();
  // The reaction attached before queueing runs after the old GET settles but
  // before the follow-up reaction starts. It must join that follow-up.
  let intervening;
  const gap = first.then(() => {
    intervening = refresh();
  });
  const queued = refresh();
  h.requests[0].resolve(attempt("RUNNING"));
  await gap;
  await flush();
  assert.equal(intervening, queued);
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(attempt("ACCEPTED"));
  await queued;
});

test("failures settle loading, preserve available history, and allow queued recovery", async () => {
  const h = harness(),
    refresh = h.render();
  let first = refresh();
  await flush();
  h.requests[0].reject(new Error("offline"));
  await first;
  assert.equal(h.state.history, "unavailable");
  assert.equal(h.state.loading, false);
  first = refresh();
  await flush();
  h.requests[1].resolve(attempt("ACCEPTED"));
  await first;
  first = refresh();
  const queued = refresh();
  await flush();
  h.requests[2].reject(new Error("offline again"));
  await first;
  await flush();
  assert.equal(h.state.history, "stale");
  assert.equal(h.state.attempts[0].status, "ACCEPTED");
  assert.equal(h.state.loading, true);
  h.requests[3].resolve(attempt("ACCEPTED"));
  await queued;
  assert.equal(h.state.history, "available");
  assert.equal(h.state.loading, false);
});

test("missing session or active question does not fetch", async () => {
  const h = harness();
  await h.render(null)();
  await h.render("A", 0, [])();
  assert.equal(h.requests.length, 0);
  assert.equal(h.writes.length, 0);
});

test("an older history response cannot erase an accepted POST receipt", async () => {
  const h = harness();
  const refresh = h.render();
  const pending = refresh();
  await flush();
  // The POST finishes while this earlier GET is still on the wire.
  const receipt = { id: "new-attempt", status: "QUEUED", testcases: [] };
  // Obtain the owner through the test's useRef so this is the real refresh path.
  h.owner().accepted.set(receipt.id, receipt);
  h.requests[0].resolve([]);
  await pending;
  assert.equal(h.state.attempts[0].id, receipt.id);
  const next = refresh();
  await flush();
  h.requests[1].resolve([{ ...receipt, status: "COMPLETED" }]);
  await next;
  assert.equal(h.state.attempts.length, 1);
  assert.equal(h.state.attempts[0].status, "COMPLETED");
  assert.equal(h.owner().accepted.size, 0);
});

// B-08: the history endpoint answers a window. What an earlier reply showed
// must still be on screen when later submissions push it out of that window.
test("a full history reply reads each problem once and keeps what it has already seen", async () => {
  const h = harness();
  const row = (id, problem) => ({ id, problem_id: problem, status: "COMPLETED", testcases: [] });
  const refresh = h.render();
  const first = refresh();
  await flush();
  assert.equal(h.requests[0].label, undefined);
  h.requests[0].resolve([row("b3", "B"), row("b2", "B"), row("b1", "B")]); // full: limit is 3
  await flush();
  assert.equal(h.requests[1].label, "A");
  h.requests[1].resolve([row("a1", "A")]);
  await flush();
  assert.equal(h.requests[2].label, "B");
  h.requests[2].resolve([row("b3", "B"), row("b2", "B"), row("b1", "B")]);
  await first;
  const shown = () =>
    h.state.attempts
      .map((a) => a.id)
      .sort()
      .join(" ");
  assert.equal(shown(), "a1 b1 b2 b3");

  // Later refreshes are one request each: no problem is read twice.
  const second = refresh();
  await flush();
  assert.equal(h.requests.length, 4);
  h.requests[3].resolve([row("b6", "B"), row("b5", "B"), row("b4", "B")]);
  await second;
  assert.equal(h.requests.length, 4);
  assert.equal(shown(), "a1 b1 b2 b3 b4 b5 b6");

  // Another session starts with nothing remembered.
  const other = h.render("B")();
  await flush();
  h.requests[4].resolve([]);
  await other;
  assert.equal(h.state.attempts.length, 0);
});

// 10,000 candidates: waiting for one verdict used to re-read up to 200 judged
// rows with their tests every two seconds.
const judged = (id, problem, status, minute) => ({
  id,
  problem_id: problem,
  problem_label: problem,
  status,
  created_at: new Date(Date.UTC(2026, 11, 15, 10, minute)).toISOString(),
  testcases: [],
});
test("the verdict poll reads only the pending problem's newest rows", async () => {
  const h = harness();
  const refresh = h.render();
  const first = refresh(true);
  await flush();
  // Nothing read yet: even a poll reads the whole history.
  assert.equal(h.requests[0].label, undefined);
  h.requests[0].resolve([judged("a2", "A", "running", 2), judged("a1", "A", "completed", 1)]);
  await first;
  const poll = refresh(true);
  await flush();
  assert.equal(h.requests.length, 2);
  assert.deepEqual([h.requests[1].label, h.requests[1].limit], ["A", 1]);
  h.requests[1].resolve([judged("a2", "A", "completed", 2)]);
  await poll;
  assert.equal(h.requests.length, 2);
  // The older attempt is still listed, and the verdict has landed.
  const listed = h.state.attempts.map((a) => `${a.id} ${a.status}`).sort();
  assert.equal(listed.join(", "), "a1 completed, a2 completed");
  // A receipt no reply has included yet is read the same way.
  const receipt = judged("b1", "B", "QUEUED", 3);
  h.owner().accepted.set("b1", receipt);
  const next = refresh(true);
  await flush();
  assert.deepEqual([h.requests[2].label, h.requests[2].limit], ["B", 1]);
  h.requests[2].resolve([judged("b1", "B", "running", 3)]);
  await next;
  assert.equal(h.owner().accepted.size, 0);
  assert.equal(h.state.attempts.length, 3);
});

test("a poll reply without the pending row falls back to the whole history", async () => {
  const h = harness();
  const refresh = h.render();
  const first = refresh();
  await flush();
  h.requests[0].resolve([judged("a1", "A", "running", 1)]);
  await first;
  const poll = refresh(true);
  await flush();
  // Another device submitted A meanwhile.
  h.requests[1].resolve([judged("a2", "A", "queued", 2)]);
  await flush();
  assert.equal(h.requests[2].label, undefined);
  h.requests[2].resolve([judged("a2", "A", "queued", 2), judged("a1", "A", "completed", 1)]);
  await poll;
  const again = refresh(true);
  await flush();
  assert.deepEqual([h.requests[3].label, h.requests[3].limit], ["A", 1]);
  h.requests[3].resolve([judged("a2", "A", "completed", 2)]);
  await again;
  assert.equal(h.requests.length, 4);
});

test("a whole read asked for during a poll is not narrowed to it", async () => {
  const h = harness();
  const refresh = h.render();
  const first = refresh();
  await flush();
  h.requests[0].resolve([judged("a1", "A", "running", 1)]);
  await first;
  const poll = refresh(true);
  refresh(true);
  const whole = refresh();
  await flush();
  h.requests[1].resolve([judged("a1", "A", "running", 1)]);
  await poll;
  await flush();
  assert.equal(h.requests[2].label, undefined);
  h.requests[2].resolve([judged("a1", "A", "completed", 1)]);
  await whole;
});

test("failed reads are counted with the server's Retry-After until one succeeds", async () => {
  const h = harness();
  const refresh = h.render();
  for (let n = 0; n < 2; n++) {
    const read = refresh();
    await flush();
    h.requests[n].reject(new h.ApiError("busy"));
    await read;
  }
  assert.deepEqual([h.owner().failures, h.owner().retryAfterSeconds], [2, 30]);
  const read = refresh();
  await flush();
  h.requests[2].resolve([]);
  await read;
  assert.deepEqual([h.owner().failures, h.owner().retryAfterSeconds], [0, 0]);
});

// B-09: the rail is the only place a candidate on B can see A's verdict, so
// the verdict poll must run while a submission on any problem is pending.
// One timer at a time: the next read is scheduled when the last has answered.
function pollHarness(attempts, activeLabel, nowMs, owner = {}) {
  const from = source.indexOf("  const activeQLabel = questions[activeQ]?.id");
  const to = source.indexOf("  const toggleExpandAttempt", from);
  assert.ok(from >= 0 && to > from);
  const { outputText: js } = ts.transpileModule(
    `function render(questions, activeQ, allSubmissionsList, sessionId) {${source.slice(from, to)}}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
  );
  const poll = { fetches: [], timers: new Map(), now: nowMs, cleanups: [] };
  poll.owner = {
    sessionId: "session-1",
    fullAt: 0,
    failures: 0,
    retryAfterSeconds: 0,
    history: { unreachable: new Set() },
    ...owner,
  };
  let nextTimer = 0;
  const context = {
    useMemo: (fn) => fn(),
    useRef: (current) => ({ current }),
    useEffect: (effect) => {
      const cleanup = effect();
      if (cleanup) poll.cleanups.push(cleanup);
    },
    performance: { now: () => 30_000 },
    submissionRefreshRef: { current: poll.owner },
    attemptsForProblem,
    isPendingSubmissionStatus,
    failedPollDelayMs,
    // The middle of the jitter.
    verdictPollDelayMs: (rows, active, now, unreachable) =>
      verdictPollDelayMs(rows, active, now, unreachable, () => 0.5),
    serverNow: () => poll.now,
    fetchSubmissions: async (pendingOnly) => {
      poll.fetches.push(pendingOnly);
    },
    setTimeout: (fn, ms) => {
      poll.timers.set(++nextTimer, { fn, ms });
      return nextTimer;
    },
    clearTimeout: (id) => poll.timers.delete(id),
  };
  vm.runInNewContext(js, context);
  context.render(
    [{ id: "A" }, { id: "B" }],
    ["A", "B"].indexOf(activeLabel),
    attempts,
    "session-1"
  );
  poll.waits = () => [...poll.timers.values()].map((timer) => timer.ms);
  poll.fire = async () => {
    const due = [...poll.timers.values()];
    poll.timers.clear();
    due.forEach((timer) => timer.fn());
    await flush();
  };
  poll.unmount = () => poll.cleanups.forEach((cleanup) => cleanup());
  return poll;
}
const NOW = Date.parse("2026-12-15T10:00:00Z");
const onA = (status, ageMs = 5_000) => ({
  id: "a-1",
  problem_id: "A",
  attempt_no: 1,
  status,
  created_at: new Date(NOW - ageMs).toISOString(),
});

test("a verdict pending on another problem keeps arriving while the candidate works elsewhere", async () => {
  const poll = pollHarness([onA("QUEUED")], "B", NOW);
  assert.deepEqual(poll.waits(), [5000]);
  await poll.fire();
  assert.deepEqual(poll.fetches, [true], "the poll must not re-read the whole history");
  // Old and still queued: slower, but never dropped.
  assert.deepEqual(pollHarness([onA("QUEUED", 10 * 60_000)], "B", NOW).waits(), [15_000]);
  // Nothing pending anywhere: no poll.
  assert.deepEqual(pollHarness([onA("COMPLETED")], "B", NOW).waits(), []);
});

test("the poll slows with the submission's age and stops once it settles", async () => {
  const row = onA("QUEUED");
  const poll = pollHarness([row], "A", NOW);
  assert.deepEqual(poll.waits(), [1500]);
  poll.now = NOW + 60_000;
  await poll.fire();
  assert.deepEqual(poll.waits(), [5000], "one timer, at the slower rate");
  row.status = "COMPLETED";
  await poll.fire();
  assert.deepEqual(poll.waits(), []);
  const unmounted = pollHarness([onA("QUEUED")], "A", NOW);
  const fire = unmounted.fire();
  unmounted.unmount();
  await fire;
  assert.deepEqual(unmounted.waits(), [], "an answer after unmount armed a new poll");
});

test("failed reads wait longer, and at least the server's Retry-After", () => {
  const failing = { failures: 3, retryAfterSeconds: 60 };
  assert.deepEqual(pollHarness([onA("QUEUED")], "A", NOW, failing).waits(), [60_000]);
});

test("a problem switch reads the history again only when it is old or failed", () => {
  // The clock in the harness reads 30 s.
  assert.deepEqual(pollHarness([], "A", NOW).fetches, []);
  assert.equal(pollHarness([], "A", NOW, { fullAt: null }).fetches.length, 1);
  assert.equal(pollHarness([], "A", NOW, { fullAt: -31_000 }).fetches.length, 1);
  assert.equal(pollHarness([], "A", NOW, { failures: 1 }).fetches.length, 1);
  assert.equal(pollHarness([], "A", NOW, { sessionId: "other" }).fetches.length, 1);
});

test("a pending row no read can reach does not keep the poll running", () => {
  const history = { unreachable: new Set(["a-1"]) };
  assert.deepEqual(pollHarness([onA("QUEUED", 60 * 60_000)], "A", NOW, { history }).waits(), []);
});

test("a poll without news leaves the room as it is, and one with news does not", async () => {
  const h = harness();
  const refresh = h.render();
  const read = async (pendingOnly, ...answers) => {
    const from = h.requests.length;
    const done = refresh(pendingOnly);
    await flush();
    for (let i = 0; i < answers.length; i++) {
      h.requests[from + i].resolve(answers[i]);
      await flush();
    }
    await done;
    assert.equal(h.requests.length, from + answers.length);
  };
  await read(false, [judged("b1", "B", "QUEUED", 2), judged("a1", "A", "QUEUED", 1)]);
  assert.ok(h.writes.includes("loading"), "a whole read says that it is loading");
  const shown = h.state.attempts;

  // Two submissions wait at once, and nothing has happened to either.
  h.writes.length = 0;
  await read(true, [judged("b1", "B", "QUEUED", 2)], [judged("a1", "A", "QUEUED", 1)]);
  assert.equal(h.state.attempts, shown);
  assert.equal(h.state.loading, false);

  // One verdict lands, the other submission goes on waiting; then the last one.
  await read(true, [judged("b1", "B", "COMPLETED", 2)], [judged("a1", "A", "QUEUED", 1)]);
  const statuses = () => h.state.attempts.map((row) => `${row.id} ${row.status}`).sort();
  assert.deepEqual([...statuses()], ["a1 QUEUED", "b1 COMPLETED"]);
  await read(true, [judged("a1", "A", "COMPLETED", 1)]);
  assert.deepEqual([...statuses()], ["a1 COMPLETED", "b1 COMPLETED"]);
});
