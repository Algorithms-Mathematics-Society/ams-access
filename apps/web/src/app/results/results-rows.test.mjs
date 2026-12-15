import test from "node:test";
import assert from "node:assert/strict";
import { attemptHeading, resultRows } from "./results-rows.ts";

// V-04. The Results page read only the session-wide page (the newest 200), so
// an old accepted problem behind 200 newer attempts read "Not submitted".
const t0 = Date.parse("2026-12-15T10:00:00Z");
const row = (i, label, verdict) => ({
  uid: `s-${i}`,
  problem_label: label,
  language: "cpp23",
  status: "completed",
  created_at: new Date(t0 + i * 60_000).toISOString(),
  verdict,
  testcases: [],
});
function server() {
  const all = [row(0, "A", "AC")];
  for (let i = 1; i <= 200; i++) all.push(row(i, "B", "WA"));
  const calls = [];
  let failing = null;
  const list = async (label) => {
    calls.push(label ?? "*");
    if (label && label === failing) throw new Error("timeout");
    return all
      .filter((r) => !label || r.problem_label === label)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, 200);
  };
  return { calls, list, fail: (label) => (failing = label) };
}
const problems = [
  { label: "A", title: "Alpha" },
  { label: "B", title: "Beta" },
  { label: "C", title: "Gamma" },
];

test("an accepted problem older than the newest 200 attempts is still shown", async () => {
  const s = server();
  const rows = await resultRows(problems, 200, s.list);
  const a = rows.find((r) => r.label === "A");
  assert.equal(a.attempts.length, 1);
  assert.equal(a.attempts[0].final_verdict, "AC");
  assert.equal(a.incomplete, false);
  assert.equal(rows.find((r) => r.label === "B").attempts.length, 200);
  assert.equal(rows.find((r) => r.label === "C").attempts.length, 0);
  assert.equal(rows.find((r) => r.label === "C").incomplete, false);
  assert.deepEqual(s.calls, ["*", "A", "B", "C"]);
});

test("a problem whose history could not be read is marked incomplete, not unsubmitted", async () => {
  const s = server();
  s.fail("A");
  const rows = await resultRows(problems, 200, s.list);
  assert.equal(rows.find((r) => r.label === "A").incomplete, true);
  assert.equal(rows.find((r) => r.label === "C").incomplete, true, "not read after the failure");
});

test("a session under the window is read in one request and is complete", async () => {
  const list = async (label) => (label ? [] : [row(0, "A", "AC")]);
  const rows = await resultRows(problems, 200, list);
  assert.deepEqual(
    rows.map((r) => [r.label, r.attempts.length, r.incomplete]),
    [
      ["A", 1, false],
      ["B", 0, false],
      ["C", 0, false],
    ]
  );
});

// Review item 5: a problem's own history is also a window of 200. More than
// that on one problem is not shown as an exact count or exact numbers.
test("250 attempts on one problem are shown as at least 200, without attempt numbers", async () => {
  const all = [];
  for (let i = 0; i < 250; i++) all.push(row(i, "B", "WA"));
  const list = async (label) =>
    all
      .filter((r) => !label || r.problem_label === label)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, 200);
  const [b] = await resultRows([{ label: "B", title: "Beta" }], 200, list);
  assert.equal(b.attempts.length, 200);
  assert.equal(b.incomplete, true);
  assert.equal(attemptHeading(b.attempts[0], b.incomplete), "Latest attempt");
  // A complete row keeps its numbers.
  const [a] = await resultRows([{ label: "A", title: "Alpha" }], 200, async () => [
    row(0, "A", "AC"),
  ]);
  assert.equal(attemptHeading(a.attempts[0], a.incomplete), "Attempt 1");
});
