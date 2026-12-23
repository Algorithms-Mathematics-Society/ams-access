import assert from "node:assert/strict";
import test from "node:test";
import { Checks, summaryTable } from "./checks.mjs";

const quiet = () => {};

test("passes only when every declared check ran and passed", async () => {
  const checks = new Checks({ a: "first", b: "second" }, {}, quiet);
  await checks.run("a", () => "seen");
  assert.equal(checks.report().ok, false);
  assert.equal(checks.report().checks[1].evidence, "never reached");
  await checks.run("b", async () => {});
  assert.deepEqual(checks.report().totals, { passed: 2, failed: 0, skipped: 0 });
  assert.equal(checks.report().ok, true);
});

test("a run in which nothing happened is a failure", () => {
  assert.throws(() => new Checks({}), /at least one check/);
  assert.equal(new Checks({ a: "first" }, {}, quiet).report().ok, false);
});

test("a run in which everything was skipped is a failure", () => {
  const checks = new Checks({ a: "first" }, { a: "No camera." }, quiet);
  checks.skip("a", "none found");
  assert.deepEqual(checks.report().totals, { passed: 0, failed: 0, skipped: 1 });
  assert.equal(checks.report().ok, false);
});

test("a skip needs a declared reason", () => {
  const checks = new Checks({ a: "first", b: "second" }, { a: "No camera." }, quiet);
  checks.skip("a", "none found");
  checks.skip("b", "did not feel like it");
  const [first, second] = checks.report().checks;
  assert.equal(first.outcome, "skipped");
  assert.equal(first.evidence, "No camera. Observed: none found");
  assert.equal(second.outcome, "failed");
});

test("a failing check is recorded and reported, not thrown", async () => {
  const checks = new Checks({ a: "first" }, {}, quiet);
  const passed = await checks.run("a", () => {
    throw new Error("no window");
  });
  assert.equal(passed, false);
  assert.equal(checks.report().checks[0].evidence, "no window");
});

test("undeclared and repeated checks are programming errors", async () => {
  const checks = new Checks({ a: "first" }, {}, quiet);
  await checks.run("a", quiet);
  await assert.rejects(checks.run("a", quiet), /ran twice/);
  await assert.rejects(checks.run("b", quiet), /undeclared/);
  assert.throws(() => new Checks({ a: "first" }, { b: "why" }), /undeclared/);
});

test("the summary keeps evidence inside its table cell", async () => {
  const checks = new Checks({ a: "first" }, {}, quiet);
  await checks.run("a", () => "one | two\nthree");
  const table = summaryTable("suite", checks.report());
  assert.match(table, /\| a \| passed \| first \| one \\\| two three \|/);
});
