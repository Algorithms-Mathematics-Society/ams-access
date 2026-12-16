import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { newSubmissionHistory, refreshSubmissionHistory } from "./attempt-adapter.ts";
import * as submissionState from "./submission-state.ts";
const { attemptsForProblem, isPendingSubmissionStatus } = submissionState;
// Absent before the B-09 fix; the harness then runs the effect as it was.
const shouldPollVerdicts = submissionState.shouldPollVerdicts;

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
    listMySubmissions: (session, label) =>
      new Promise((resolve, reject) => requests.push({ session, label, resolve, reject })),
    // The real history fold; the fixtures' rows are already in the room's shape.
    newSubmissionHistory,
    refreshSubmissionHistory: (history, labels, limit, list) =>
      refreshSubmissionHistory(history, labels, limit, async (label) =>
        (await list(label)).map((row) => ({ uid: row.id, ...row }))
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

// B-09: the rail is the only place a candidate on B can see A's verdict, so
// the verdict poll must run while a recent submission on any problem is pending.
function pollHarness(attempts, activeLabel, nowMs, unreachable = new Set()) {
  const from = source.indexOf("  const activeQLabel = questions[activeQ]?.id");
  const to = source.indexOf("  const toggleExpandAttempt", from);
  assert.ok(from >= 0 && to > from);
  const { outputText: js } = ts.transpileModule(
    `function render(questions, activeQ, allSubmissionsList, sessionId) {${source.slice(from, to)}}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
  );
  const poll = { fetches: 0, timers: new Map(), now: nowMs, cleanups: [], unreachable };
  let nextTimer = 0;
  const context = {
    useMemo: (fn) => fn(),
    useRef: (current) => ({ current }),
    // Mount effects only; the first one is the fetch on a problem switch.
    useEffect: (effect) => {
      const cleanup = effect();
      if (cleanup) poll.cleanups.push(cleanup);
    },
    VERDICT_POLL_MS: submissionState.VERDICT_POLL_MS,
    submissionRefreshRef: { current: { history: { unreachable: poll.unreachable } } },
    attemptsForProblem,
    isPendingSubmissionStatus,
    shouldPollVerdicts,
    serverNow: () => poll.now,
    fetchSubmissions: () => poll.fetches++,
    setInterval: (fn) => {
      poll.timers.set(++nextTimer, fn);
      return nextTimer;
    },
    clearInterval: (id) => poll.timers.delete(id),
  };
  vm.runInNewContext(js, context);
  context.render(
    [{ id: "A" }, { id: "B" }],
    ["A", "B"].indexOf(activeLabel),
    attempts,
    "session-1"
  );
  poll.fetches = 0; // discount the switch fetch
  // One tick is one 2 s step of the interval.
  poll.tick = () => [...poll.timers.values()].forEach((fn) => fn());
  poll.unmount = () => poll.cleanups.forEach((cleanup) => cleanup());
  return poll;
}
const NOW = Date.parse("2026-12-15T10:00:00Z");
const onA = (status, ageMs = 10_000) => ({
  id: "a-1",
  problem_id: "A",
  attempt_no: 1,
  status,
  created_at: new Date(NOW - ageMs).toISOString(),
});

test("a verdict pending on another problem keeps arriving while the candidate works elsewhere", () => {
  const poll = pollHarness([onA("QUEUED")], "B", NOW);
  assert.equal(poll.timers.size, 1, "no poll was armed for A's pending submission");
  poll.tick();
  assert.equal(poll.fetches, 1);
  // Nothing pending anywhere: no poll.
  assert.equal(pollHarness([onA("COMPLETED")], "B", NOW).timers.size, 0);
});

test("a verdict pending on another problem keeps arriving after 3 minutes, every 15 s", () => {
  // Old and still queued on A while the candidate is on B: one interval,
  // fetching about every 15 s, not every 2 s.
  const old = pollHarness([onA("QUEUED", 10 * 60_000)], "B", NOW);
  assert.equal(old.timers.size, 1, "an old pending row on another problem was never fetched again");
  for (let step = 0; step < 7; step++) old.tick();
  assert.equal(old.fetches, 0, "fetched faster than every 15 s");
  old.tick();
  assert.equal(old.fetches, 1);
  for (let step = 0; step < 8; step++) old.tick();
  assert.equal(old.fetches, 2);
  assert.equal(old.timers.size, 1, "one poller, not one per rate");

  // A recent row is fetched every 2 s, then slows down once 3 minutes old.
  const row = onA("QUEUED", 60_000);
  const poll = pollHarness([row], "B", NOW);
  poll.tick();
  poll.tick();
  assert.equal(poll.fetches, 2);
  poll.now = NOW + 10 * 60_000;
  for (let step = 0; step < 7; step++) poll.tick();
  assert.equal(poll.fetches, 2);
  poll.tick();
  assert.equal(poll.fetches, 3);
  // Settled: the poll stops itself.
  row.status = "COMPLETED";
  poll.tick();
  assert.equal(poll.timers.size, 0);
  assert.equal(poll.fetches, 3);

  // Unmount clears it.
  const unmounted = pollHarness([onA("QUEUED", 10 * 60_000)], "B", NOW);
  unmounted.unmount();
  assert.equal(unmounted.timers.size, 0);

  // The problem on screen is polled every 2 s for as long as it is pending.
  const active = pollHarness([onA("RUNNING", 10 * 60_000)], "A", NOW);
  assert.equal(active.timers.size, 1);
  active.tick();
  assert.equal(active.fetches, 1);
});

test("a pending row no read can reach does not keep the poll running", () => {
  const poll = pollHarness([onA("QUEUED", 60 * 60_000)], "A", NOW, new Set(["a-1"]));
  assert.equal(poll.timers.size, 0);
});
