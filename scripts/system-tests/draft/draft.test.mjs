import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { jobsOf } from "../../workflow-files.mjs";
import { readSums } from "./files.mjs";
import { JOBS, page, rowsOf, sourceRows, whyNothing } from "./result.mjs";

const workflow = readFileSync(
  new URL("../../../.github/workflows/linux-lab.yml", import.meta.url),
  "utf8"
);

test("the list of checksums is read with either line ending", () => {
  const sum = "a".repeat(64);
  assert.deepEqual(
    [...readSums(`${sum}  one.exe\r\n${sum}  two.msi\n`)],
    [
      ["one.exe", sum],
      ["two.msi", sum],
    ]
  );
});

test("the last job knows the others by the names and folders they have", () => {
  const jobs = [...jobsOf(workflow).values()];
  for (const [name, [folder, suites]] of Object.entries(JOBS)) {
    const job = jobs.find((one) => one.includes(`\n    name: ${name}\n`));
    assert.ok(job, name);
    assert.ok(job.includes(`name: draft-evidence-${folder}\n`), name);
    for (const suite of suites) assert.ok(job.includes(`/evidence/${suite}\n`), `${name} ${suite}`);
  }
});

test("a part without a report is not ok, and a Mac that never came is named as that", () => {
  const jobs = [{ name: "Draft files (macOS)", conclusion: "cancelled", runner_name: "" }];
  const good = {
    problems: [],
    checks: [{ id: "a", outcome: "passed", proves: "b", evidence: "c" }],
  };
  const rows = rowsOf({ jobs, readReport: (job) => (job === "macos" ? null : good) });
  assert.equal(rows.filter((row) => row[2] === "passed").length, 5);
  const missing = rows.filter((row) => row[2] === "failed");
  assert.equal(missing.length, 4);
  for (const row of missing) assert.match(row[4], /never got a computer/);
  assert.match(page(rows), /^### The files of the draft: NOT OK\n\n5 ok, 4 not ok/);
  assert.doesNotMatch(whyNothing({ conclusion: "cancelled", runner_name: "x" }), /never got/);
});

test("an error of the test itself is not ok although every check passed", () => {
  const rows = rowsOf({ jobs: [], readReport: () => ({ checks: [], problems: ["it stopped"] }) });
  assert.ok(rows.length > 0 && rows.every((row) => row[2] === "failed"));
});

test("a run of another commit or workflow is noticed", () => {
  const run = (file, commit) => ({
    path: `.github/workflows/${file}`,
    head_sha: commit,
    event: "push",
  });
  const outcomes = (release, ci) => sourceRows({ commit: "a", release, ci }).map((row) => row[2]);
  assert.deepEqual(outcomes(run("release.yml", "a"), run("ci.yml", "a")), ["passed", "passed"]);
  assert.deepEqual(outcomes(run("ci.yml", "a"), run("ci.yml", "b")), ["failed", "failed"]);
});

test("a long answer of GitHub is read to its end", { skip: process.platform === "win32" }, () => {
  // The commit of a big merge names every changed file and is longer than 1 MB.
  const folder = mkdtempSync(path.join(tmpdir(), "draft-result-"));
  try {
    const answer = JSON.stringify({ sha: "abc", jobs: [], files: "x".repeat(3 * 1024 * 1024) });
    writeFileSync(path.join(folder, "answer.json"), answer);
    writeFileSync(path.join(folder, "gh"), `#!/bin/sh\ncat "${folder}/answer.json"\n`, {
      mode: 0o755,
    });
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("result.mjs", import.meta.url)), folder],
      {
        encoding: "utf8",
        maxBuffer: 1 << 28,
        env: {
          ...process.env,
          PATH: `${folder}${path.delimiter}${process.env.PATH}`,
          GITHUB_STEP_SUMMARY: "",
        },
      }
    );
    assert.doesNotMatch(result.stderr, /ENOBUFS/);
    assert.match(result.stdout, /Draft files \(macOS\)/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
