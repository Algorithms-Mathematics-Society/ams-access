import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

/** Run a suite in its own process, as CI does, and read what it leaves. */
function runBody(body, { timeoutMs = 5_000 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-suite-"));
  const suite = pathToFileURL(path.join(import.meta.dirname, "suite.mjs"));
  const file = path.join(dir, "example.mjs");
  writeFileSync(
    file,
    `import { runSuite } from ${JSON.stringify(suite)};
     await runSuite({ suite: "example", plan: { a: "first" }, timeoutMs: ${timeoutMs},
       body: async ({ checks, attempt, defer }) => { ${body} } });`
  );
  const env = { ...process.env, SYSTEM_TEST_ARTEFACTS: dir, GITHUB_STEP_SUMMARY: "" };
  const { status, stdout, stderr } = spawnSync(process.execPath, [file], { env, encoding: "utf8" });
  const report = JSON.parse(readFileSync(path.join(dir, "report.json"), "utf8"));
  return { status, stdout, stderr, report };
}

test("exit code 0 for a suite that proved everything", () => {
  const { status, report } = runBody(`await checks.run("a", () => "yes");`);
  assert.equal(status, 0);
  assert.equal(report.ok, true);
});

test("a body that returns early fails the job", () => {
  const { status, stderr } = runBody(`return;`);
  assert.equal(status, 1);
  assert.match(stderr, /::error title=example::a: never reached/);
});

test("an error outside the checks fails the job", () => {
  const { status, report } = runBody(`await checks.run("a", () => {}); throw new Error("lost");`);
  assert.equal(status, 1);
  assert.match(report.problems[0], /lost/);
});

test("a part that breaks fails the run and its checks, and the next part still runs", () => {
  const { status, stdout, report } = runBody(
    `const value = await attempt("part one", () => { throw new Error("lost"); }, ["a"]);
     console.log("part two", value, await attempt("part two", () => 2));`
  );
  assert.equal(status, 1);
  assert.match(stdout, /part two undefined 2/);
  assert.match(report.problems[0], /^part one: Error: lost/);
  assert.equal(report.checks[0].evidence, "not tried: part one: lost");
});

test("cleanup runs in reverse order, also after a timeout", () => {
  const { status, stdout, report } = runBody(
    `defer("one", () => console.log("undo one"));
     defer("two", () => { console.log("undo two"); throw new Error("stuck"); });
     await new Promise(() => setInterval(() => {}, 1000));`,
    { timeoutMs: 200 }
  );
  assert.equal(status, 1);
  assert.match(stdout, /undo two\nundo one/);
  assert.match(report.problems.join(), /did not finish within 0\.2 s.*cleanup "two": stuck/s);
});
