// Adapting the API's submissions into the shape the room reads.
//
// This existed as an `as unknown as` cast, which compiled and matched
// nothing: the Attempts panel, verdict chips, rail badges, judging lockout
// and late-verdict recovery were all fed an empty list, permanently, and no
// type error was possible.
//
// The two cases worth most here are the ones a rename alone would not have
// fixed, lowercase wire statuses, and a synthesised attempt number.

import test from "node:test";
import assert from "node:assert/strict";

import {
  isPendingStatus,
  newSubmissionHistory,
  normalizeStatus,
  refreshSubmissionHistory,
  toAttemptRecords,
} from "./attempt-adapter.ts";

function submission(overrides = {}) {
  return {
    uid: "s-1",
    problem_label: "A",
    language: "cpp23",
    status: "completed",
    created_at: "2026-05-01T10:00:00Z",
    verdict: "AC",
    score: 100,
    passed_count: 3,
    total_count: 3,
    max_runtime_ms: 12,
    max_memory_kb: 2048,
    compile_output: "",
    testcases: [],
    ...overrides,
  };
}

test("the field renames the cast was hiding", () => {
  const [record] = toAttemptRecords([submission()]);
  assert.equal(record.id, "s-1");
  assert.equal(record.problem_id, "A");
  assert.equal(record.final_verdict, "AC");
  assert.equal(record.runtime_ms, 12);
  assert.equal(record.memory_kb, 2048);
});

test("wire statuses are lowercase and are uppercased", () => {
  // The half the rename would have missed: every check in the room compares
  // against "QUEUED"/"RUNNING", so without this the judging lockout stays
  // dead and un-judged rows render as errors.
  assert.equal(normalizeStatus("queued"), "QUEUED");
  assert.equal(normalizeStatus("running"), "RUNNING");
  assert.equal(normalizeStatus("completed"), "COMPLETED");
  assert.equal(normalizeStatus("failed"), "FAILED");
  assert.equal(normalizeStatus("pending"), "QUEUED");
});

test("an unknown status is not treated as finished", () => {
  // Mapping it to a terminal state would show a verdict for a submission
  // still being judged.
  assert.equal(normalizeStatus("reticulating"), "RETICULATING");
  assert.equal(isPendingStatus("reticulating"), false);
  assert.equal(isPendingStatus("queued"), true);
  assert.equal(isPendingStatus("PENDING"), true);
});

test("attempt numbers count from one, per problem, oldest first", () => {
  const records = toAttemptRecords([
    submission({ uid: "a1", problem_label: "A", created_at: "2026-05-01T10:00:00Z" }),
    submission({ uid: "b1", problem_label: "B", created_at: "2026-05-01T10:05:00Z" }),
    submission({ uid: "a2", problem_label: "A", created_at: "2026-05-01T10:10:00Z" }),
    submission({ uid: "a3", problem_label: "A", created_at: "2026-05-01T10:15:00Z" }),
  ]);
  const numberOf = (uid) => records.find((r) => r.id === uid).attempt_no;

  // Interleaved work must not make "attempt 3 of A" mean something else.
  assert.equal(numberOf("a1"), 1);
  assert.equal(numberOf("a2"), 2);
  assert.equal(numberOf("a3"), 3);
  assert.equal(numberOf("b1"), 1);
});

test("attempt numbers are stable regardless of arrival order", () => {
  const chronological = toAttemptRecords([
    submission({ uid: "a1", created_at: "2026-05-01T10:00:00Z" }),
    submission({ uid: "a2", created_at: "2026-05-01T10:10:00Z" }),
  ]);
  const reversed = toAttemptRecords([
    submission({ uid: "a2", created_at: "2026-05-01T10:10:00Z" }),
    submission({ uid: "a1", created_at: "2026-05-01T10:00:00Z" }),
  ]);
  const numbers = (list) =>
    Object.fromEntries(list.map((record) => [record.id, record.attempt_no]));

  assert.deepEqual(numbers(chronological), { a1: 1, a2: 2 });
  assert.deepEqual(numbers(reversed), { a1: 1, a2: 2 });
});

test("the list comes back newest first", () => {
  const records = toAttemptRecords([
    submission({ uid: "old", created_at: "2026-05-01T10:00:00Z" }),
    submission({ uid: "new", created_at: "2026-05-01T11:00:00Z" }),
  ]);
  assert.deepEqual(
    records.map((r) => r.id),
    ["new", "old"]
  );
});

test("a queued submission carries no verdict", () => {
  const [record] = toAttemptRecords([submission({ status: "queued", verdict: null, score: 0 })]);
  assert.equal(record.status, "QUEUED");
  assert.equal(record.final_verdict, null);
});

test("testcases ride along for the family breakdown", () => {
  // So the verdict panel does not need a second round trip, and cannot
  // disagree with the row it is rendering under.
  const cases = [{ kind: "io", label: "1", verdict: "AC", testcase_no: 1 }];
  const [record] = toAttemptRecords([submission({ testcases: cases })]);
  assert.deepEqual(record.testcases, cases);
});

test("an empty compile output becomes null rather than an empty panel", () => {
  const [record] = toAttemptRecords([submission({ compile_output: "" })]);
  assert.equal(record.compile_output, null);
});

test("a judging failure carries the server's message to the run pane", async () => {
  // Hard-coded to null, a failed run showed a bare "System error" with
  // nothing telling the candidate it wasn't their fault or what to do.
  const { normalizeAttemptForRunResult } = await import("./submission-state.ts");
  const message = "System error: the judge could not finish this submission.";
  const [record] = toAttemptRecords([
    submission({ status: "failed", verdict: null, error_message: message }),
  ]);
  assert.equal(record.status, "FAILED");
  assert.equal(record.error_message, message);
  const run = normalizeAttemptForRunResult(record);
  assert.equal(run.status, "SE");
  assert.equal(run.compile_output, message);
});

test("an older API without error_message still adapts", () => {
  const [record] = toAttemptRecords([submission({ status: "failed", verdict: null })]);
  assert.equal(record.error_message, null);
});

test("an empty list stays empty", () => {
  assert.deepEqual(toAttemptRecords([]), []);
});

test("list results replace pending cases while preserving the separately polled run", async () => {
  const { mergeAttemptTestResults } = await import("./attempt-adapter.ts");
  const runCases = [{ verdict: "AC" }];
  const previous = { run: runCases, scored: [] };
  const cases = [{ verdict: "WA" }];
  const merged = mergeAttemptTestResults(previous, [{ id: "scored", testcases: cases }]);
  assert.equal(merged.run, runCases);
  assert.equal(merged.scored, cases);
  assert.deepEqual(previous.scored, []);
});

test("equivalent refreshed testcases keep array identity per attempt", async () => {
  const { mergeAttemptTestResults } = await import("./attempt-adapter.ts");
  const cases = [
    {
      kind: "io",
      testcase_no: 1,
      label: "sample",
      verdict: "AC",
      runtime_ms: 12,
      memory_kb: 2048,
      checker_message: "ok",
      stdout_text: null,
      stderr_text: "",
    },
  ];
  const previous = { a: cases, run: [{ verdict: "AC" }] };
  const refreshed = cases.map((row) => ({ ...row }));
  const result = mergeAttemptTestResults(previous, [{ id: "a", testcases: refreshed }]);
  assert.equal(result.a, cases);
  assert.equal(result.run, previous.run);
  assert.equal(previous.a, cases);
});

test("changes to every testcase field publish the new result", async () => {
  const { mergeAttemptTestResults } = await import("./attempt-adapter.ts");
  const row = {
    kind: "io",
    testcase_no: 1,
    label: "sample",
    verdict: "AC",
    runtime_ms: 12,
    memory_kb: 2048,
    checker_message: "ok",
    stdout_text: null,
    stderr_text: "",
  };
  for (const key of Object.keys(row)) {
    const changed = [{ ...row, [key]: typeof row[key] === "number" ? 99 : "changed" }];
    const previous = { a: [row] };
    assert.equal(
      mergeAttemptTestResults(previous, [{ id: "a", testcases: changed }]).a,
      changed,
      key
    );
    assert.equal(previous.a[0], row);
  }
});

test("different attempts, reordered or shortened cases retain distinct identities", async () => {
  const { mergeAttemptTestResults } = await import("./attempt-adapter.ts");
  const cases = [
    { testcase_no: 1, verdict: "AC" },
    { testcase_no: 2, verdict: "WA" },
  ];
  const previous = { a: cases };
  for (const incoming of [cases.slice().reverse(), cases.slice(0, 1), []]) {
    assert.equal(mergeAttemptTestResults(previous, [{ id: "a", testcases: incoming }]).a, incoming);
  }
  const other = cases.map((row) => ({ ...row }));
  assert.equal(mergeAttemptTestResults(previous, [{ id: "b", testcases: other }]).b, other);
});

test("two attempt lists are the same only if every field and every test is", async () => {
  const { mergeAttemptTestResults, sameAttempts } = await import("./attempt-adapter.ts");
  const row = (more = {}, test = {}) => ({
    id: "s1",
    status: "RUNNING",
    score: 0,
    testcases: [{ kind: "io", testcase_no: 1, label: null, verdict: "WA", ...test }],
    ...more,
  });
  const results = { s1: row().testcases };
  assert.equal(mergeAttemptTestResults(results, [row()]), results, "no news, no new object");
  assert.notEqual(mergeAttemptTestResults(results, [row({}, { verdict: "AC" })]), results);
  assert.equal(sameAttempts([row()], [row()]), true);
  for (const other of [
    [],
    [row(), row({ id: "s2" })],
    [row({ status: "COMPLETED" })],
    [row({ score: 10 })],
    [row({}, { verdict: "AC" })],
    [row({}, { stdout_text: "1" })],
    [row({ testcases: [] })],
    [row({ added_later: 1 })],
  ])
    assert.equal(sameAttempts([row()], other), false, JSON.stringify(other));
});

// B-08. ams-api `session_submissions` (api/routes/participant.py): newest
// first, `limit` default 100 and capped at 200, optional `problem_label`, no
// offset. AC on A, then 250 attempts on B, is more than one reply can hold.
function historyServer() {
  const t0 = Date.parse("2026-12-15T10:00:00Z");
  const all = [];
  const add = (label, verdict) =>
    all.push(
      submission({
        uid: `s-${all.length}`,
        problem_label: label,
        verdict,
        created_at: new Date(t0 + all.length * 60_000).toISOString(),
      })
    );
  const calls = [];
  let failing = null;
  const list = async (label) => {
    calls.push(label ?? "*");
    if (label && label === failing) throw new Error("timeout");
    return all
      .filter((row) => !label || row.problem_label === label)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, 200)
      .map((row) => ({ ...row }));
  };
  return { all, add, calls, list, fail: (label) => (failing = label) };
}
const onProblem = (rows, label) =>
  toAttemptRecords(rows)
    .filter((attempt) => attempt.problem_id === label)
    .sort((a, b) => b.attempt_no - a.attempt_no);

test("an accepted problem stays accepted and numbers keep counting past the history window", async () => {
  const server = historyServer();
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B", "C"], 200, server.list);
  server.add("A", "AC");
  for (let i = 0; i < 120; i++) server.add("B", "WA");
  let rows = await refresh();
  assert.deepEqual(server.calls, ["*"], "under the window: one request, as before");
  assert.equal(onProblem(rows, "B")[0].attempt_no, 120);

  // The candidate keeps going: A's row leaves the newest 200.
  for (let i = 0; i < 130; i++) server.add("B", i === 129 ? "AC" : "WA");
  server.calls.length = 0;
  rows = await refresh();
  assert.equal(onProblem(rows, "A").length, 1);
  assert.equal(onProblem(rows, "A")[0].final_verdict, "AC");
  assert.equal(onProblem(rows, "B")[0].attempt_no, 250);
  assert.equal(onProblem(rows, "B")[0].final_verdict, "AC");
  // Each problem was read once, and is not read again on the next poll.
  assert.deepEqual(server.calls, ["*", "A", "B", "C"]);
  server.calls.length = 0;
  await refresh();
  await refresh();
  assert.deepEqual(server.calls, ["*", "*"]);
});

test("after a restart a full window is completed from each problem's own history", async () => {
  const server = historyServer();
  server.add("A", "AC");
  for (let i = 0; i < 199; i++) server.add("B", "WA");
  for (let i = 0; i < 30; i++) server.add("C", "WA");
  const history = newSubmissionHistory(); // nothing remembered
  const rows = await refreshSubmissionHistory(history, ["A", "B", "C"], 200, server.list);
  assert.equal(rows.length, 230);
  assert.equal(onProblem(rows, "A")[0].final_verdict, "AC");
  assert.equal(onProblem(rows, "B")[0].attempt_no, 199);
  assert.equal(onProblem(rows, "C")[0].attempt_no, 30);
});

test("a per-problem read that fails is retried one request at a time, never as a burst", async () => {
  const server = historyServer();
  for (const label of ["A", "B", "C"]) server.add(label, "AC");
  for (let i = 0; i < 100; i++) server.add("B", "WA");
  for (let i = 0; i < 150; i++) server.add("C", "WA");
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B", "C"], 200, server.list);
  server.fail("B");
  let rows = await refresh();
  // The newest rows still arrive; the read stops at the failure.
  assert.deepEqual(server.calls, ["*", "A", "B"]);
  assert.equal(onProblem(rows, "A").length, 1);
  assert.equal(onProblem(rows, "B").length, 50, "only what the newest 200 held");
  server.calls.length = 0;
  rows = await refresh();
  assert.deepEqual(server.calls, ["*", "B"]);
  server.fail(null);
  server.calls.length = 0;
  rows = await refresh();
  assert.deepEqual(server.calls, ["*", "B", "C"]);
  assert.equal(onProblem(rows, "B").length, 101);
  assert.equal(onProblem(rows, "C")[0].attempt_no, 151);
});

// V-03: a row read once through its problem's own history, outside the newest
// 200, was never read again. Pending there, it stayed queued for good.
test("a pending submission outside the newest 200 is re-read until it settles", async () => {
  const server = historyServer();
  const pending = (label) => {
    server.add(label, null);
    Object.assign(server.all.at(-1), { status: "queued", verdict: null });
    return server.all.at(-1);
  };
  const a = pending("A");
  const c = pending("C");
  for (let i = 0; i < 200; i++) server.add("B", "WA");
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B", "C"], 200, server.list);
  await refresh();
  assert.deepEqual(server.calls, ["*", "A", "B", "C"]);
  // Both are judged meanwhile.
  Object.assign(a, { status: "completed", verdict: "AC" });
  Object.assign(c, { status: "completed", verdict: "WA" });
  server.calls.length = 0;
  let rows = await refresh();
  assert.deepEqual(server.calls, ["*", "A"], "one problem's history per refresh, not a burst");
  assert.equal(onProblem(rows, "A")[0].final_verdict, "AC");
  assert.equal(onProblem(rows, "C")[0].status, "QUEUED");
  server.calls.length = 0;
  rows = await refresh();
  assert.deepEqual(server.calls, ["*", "C"]);
  assert.equal(onProblem(rows, "C")[0].final_verdict, "WA");
  // Settled: nothing left to re-read.
  server.calls.length = 0;
  await refresh();
  assert.deepEqual(server.calls, ["*"]);
});

test("a pending row its own problem's full history no longer holds is not re-read for ever", async () => {
  const server = historyServer();
  server.add("A", null);
  Object.assign(server.all.at(-1), { status: "queued", verdict: null });
  for (let i = 0; i < 200; i++) server.add("B", "WA");
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B"], 200, server.list);
  await refresh();
  // 200 newer attempts on A itself: A's own reply no longer holds the row.
  for (let i = 0; i < 200; i++) server.add("A", "WA");
  for (let i = 0; i < 200; i++) server.add("B", "WA");
  server.calls.length = 0;
  await refresh();
  assert.deepEqual(server.calls, ["*", "A"], "read once more");
  server.calls.length = 0;
  await refresh();
  await refresh();
  assert.deepEqual(server.calls, ["*", "*"], "nothing more can be learned from A's history");
});

test("re-reads take every problem in turn even as the list changes", async () => {
  const server = historyServer();
  const pending = (label) => {
    server.add(label, null);
    Object.assign(server.all.at(-1), { status: "queued", verdict: null });
    return server.all.at(-1);
  };
  const a = pending("A");
  pending("B");
  pending("C");
  for (let i = 0; i < 200; i++) server.add("D", "WA");
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B", "C", "D"], 200, server.list);
  await refresh();
  server.calls.length = 0;
  Object.assign(a, { status: "completed", verdict: "AC" });
  await refresh(); // A, which settles: the list shrinks to B, C
  await refresh();
  await refresh();
  // A counter over the shrinking list went to C and skipped B.
  assert.deepEqual(
    server.calls.filter((call) => call !== "*"),
    ["A", "B", "C"]
  );
});

test("a re-read that fails leaves the rest of the refresh intact", async () => {
  const server = historyServer();
  server.add("A", null);
  Object.assign(server.all.at(-1), { status: "queued", verdict: null });
  for (let i = 0; i < 200; i++) server.add("B", "WA");
  const history = newSubmissionHistory();
  const refresh = () => refreshSubmissionHistory(history, ["A", "B"], 200, server.list);
  await refresh();
  server.fail("A");
  server.add("B", "AC");
  const rows = await refresh();
  assert.equal(onProblem(rows, "B")[0].final_verdict, "AC");
  assert.equal(onProblem(rows, "A")[0].status, "QUEUED");
});

test("a newer reply replaces what was remembered about the same submission", async () => {
  const history = newSubmissionHistory();
  const pages = [
    [submission({ uid: "s-9", status: "queued", verdict: null })],
    [submission({ uid: "s-9", status: "completed", verdict: "AC" })],
  ];
  const list = async () => pages.shift();
  await refreshSubmissionHistory(history, ["A"], 200, list);
  const rows = await refreshSubmissionHistory(history, ["A"], 200, list);
  assert.equal(rows.length, 1);
  assert.equal(toAttemptRecords(rows)[0].final_verdict, "AC");
});

test("the history request asks for the API's largest page", async () => {
  const { readFileSync } = await import("node:fs");
  const api = readFileSync(new URL("../../../lib/proctor-api.ts", import.meta.url), "utf8");
  assert.match(api, /export const SUBMISSION_HISTORY_LIMIT = 200;/);
  // The verdict poll asks for fewer; every other caller gets the largest page.
  assert.match(api, /limit: number = SUBMISSION_HISTORY_LIMIT/);
  assert.match(api, /\/submissions\?limit=\$\{limit\}\$\{label\}/);
  assert.match(api, /`&problem_label=\$\{encodeURIComponent\(problemLabel\)\}`/);
});
