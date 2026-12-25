// A Rust test marked `#[ignore]` is run by nobody unless somebody sees to it. Every one
// of them has to be in TESTS, which a CI job runs, or in NOT_HERE with a reason.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { jobsOf } from "../../workflow-files.mjs";
import { hasPassed, NOT_HERE, TESTS } from "./ignored-tests.mjs";

const root = new URL("../../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");

/** The ignored tests of a Rust file, also those that are ignored on some systems only. */
const ignoredIn = (source) =>
  [...source.matchAll(/#\[(?:cfg_attr\([^\n]*\b)?ignore\b[\s\S]*?\bfn (\w+)/g)].map(
    (found) => found[1]
  );

test("every ignored test is run by a job or has a reason", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  const sources = files.split("\0").filter(Boolean).map(read);
  assert.ok(sources.length > 50, "the Rust files were not found");
  const placed = [...TESTS.map(([, name]) => name.split("::").at(-1)), ...Object.keys(NOT_HERE)];
  assert.deepEqual(sources.flatMap(ignoredIn).sort(), placed.sort());
});

test("the ways to write it", () => {
  const written = `
    #[test]
    #[ignore]
    fn one() {}
    #[ignore = "a reason"]
    #[test]
    pub fn two() {}
    #[cfg_attr(windows, ignore = "a reason")]
    fn three() {}
    // to ignore something is no mark
    fn four() {}`;
  assert.deepEqual(ignoredIn(written), ["one", "two", "three"]);
});

test("the Linux job runs them, and the other places are called", () => {
  const job = jobsOf(read(".github/workflows/ci.yml")).get("rust");
  assert.match(job, /^ {8}run: node scripts\/system-tests\/linux\/ignored-tests\.mjs$/m);
  for (const [name, { why, file, calls }] of Object.entries(NOT_HERE)) {
    assert.ok(why, name);
    if (file) assert.ok(read(file).includes(calls), `${file} does not run ${name}`);
  }
});

test("no test is not a passed test", () => {
  const says = (stdout, status = 0) => hasPassed({ stdout, status });
  assert.ok(says("test result: ok. 1 passed; 0 failed; 0 ignored;"));
  assert.ok(!says("test result: ok. 0 passed; 0 failed; 0 ignored;"));
  assert.ok(!says("test result: FAILED. 0 passed; 1 failed; 0 ignored;", 101));
  assert.ok(!says("", 124));
});
