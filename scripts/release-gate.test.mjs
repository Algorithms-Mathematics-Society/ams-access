import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gate } from "./release-gate.mjs";
import { checkNamesOf, jobsOf, stepsOf } from "./workflow-files.mjs";

const workflow = (file) =>
  readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");

const required = ["Rust (macos-latest)", "Web tests"];
const done = (name, conclusion = "success", runner_name = "GitHub Actions 7") => ({
  name,
  status: "completed",
  conclusion,
  runner_name,
});
const web = done("Web tests");
const run = (id) => ({ id, html_url: `https://example.test/runs/${id}` });

/** The gate for one run with these jobs, on main. */
const ask = (jobs, more = {}) =>
  gate({ position: "behind", runs: [run(1)], jobsOfRun: () => jobs, required, ...more });

test("a commit on main with every check green passes", () => {
  const green = [done("Rust (macos-latest)"), web];
  assert.equal(ask(green).id, 1);
  assert.equal(ask(green, { position: "identical" }).id, 1);
  // A job that ci.yml no longer has, or has besides, decides nothing.
  assert.equal(ask([...green, done("Something else", "failure")]).id, 1);
});

test("a commit that is not on main is refused, however green", () => {
  const green = [done("Rust (macos-latest)"), web];
  for (const position of ["ahead", "diverged", undefined]) {
    assert.throws(() => ask(green, { position }), /not on main\. Merge it/);
  }
});

test("anything but success is red, and the message names the job and the way out", () => {
  for (const conclusion of ["failure", "timed_out", "cancelled", "skipped", "neutral", null]) {
    assert.throws(
      () => ask([done("Rust (macos-latest)", conclusion), web]),
      ({ message }) => {
        assert.match(message, new RegExp(`Rust \\(macos-latest\\): ${conclusion}`));
        assert.doesNotMatch(message, /Web tests/);
        assert.match(message, /Re-run failed jobs/);
        assert.match(message, /example\.test\/runs\/1/);
        return true;
      }
    );
  }
});

test("a Mac job that never got a computer is not green", () => {
  assert.throws(
    () => ask([done("Rust (macos-latest)", "cancelled", ""), web]),
    /never got a computer from GitHub[^]*open the run, choose "Re-run failed jobs"/
  );
});

test("an unfinished check says wait, a missing one says that it did not run", () => {
  const unfinished = { name: "Rust (macos-latest)", status: "in_progress", conclusion: null };
  assert.throws(() => ask([unfinished, web]), /not finished[^]*still running\. Wait/);
  assert.throws(() => ask([web]), /Rust \(macos-latest\): did not run/);
  assert.throws(() => ask([], { runs: [] }), /CI has not run for this commit/);
  assert.throws(() => ask([web], { required: [] }), /names no job/);
});

test("of several runs for one commit the newest counts", () => {
  const jobsOfRun = (id) => [done("Rust (macos-latest)", id === 2 ? "failure" : "success"), web];
  assert.throws(() => ask([], { runs: [run(2), run(1)], jobsOfRun }), /runs\/2/);
  assert.equal(ask([], { runs: [run(2), run(3)], jobsOfRun }).id, 3);
});

test("the jobs of ci.yml have the names that GitHub shows", () => {
  const names = checkNamesOf(workflow("ci.yml"));
  assert.equal(new Set(names).size, names.length);
  for (const name of [
    "Rust (ubuntu-22.04)",
    "Rust (windows-latest)",
    "Rust (macos-latest)",
    "Bundle smoke (macos-latest)",
    "Web tests",
    "RPM install smoke (Fedora 43)",
    "System test (macOS network lockdown)",
    "MSIX package",
  ]) {
    assert.ok(names.includes(name), name);
  }
  for (const name of names) assert.doesNotMatch(name, /\$\{\{/);
});

test("release.yml asks before it installs or builds anything", () => {
  const job = jobsOf(workflow("release.yml")).get("release-gate");
  const names = [...stepsOf(job).keys()];
  const asked = names.indexOf("Only a green commit of main is released");
  assert.ok(asked > 0 && asked < names.indexOf("Install dependencies"));
  assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}actions: read$/m);
});

// The command, with a stand-in for `gh` that answers from files.
function command(jobs) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-release-gate-"));
  try {
    const put = (name, text) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    };
    put(".github/workflows/ci.yml", "jobs:\n  web:\n    name: Web tests\n    steps:\n");
    put("bin/git", "#!/bin/sh\necho abc123\n");
    put(
      "bin/gh",
      `#!/bin/sh
case "$2" in
  'repos/owner/name/compare/main...abc123') echo '{"status":"behind"}' ;;
  'repos/owner/name/actions/workflows/ci.yml/runs?head_sha=abc123&branch=main&event=push')
    echo '{"workflow_runs":[{"id":5,"html_url":"https://example.test/runs/5"}]}' ;;
  'repos/owner/name/actions/runs/5/jobs?filter=latest&per_page=100') echo '${JSON.stringify({ jobs })}' ;;
  *) exit 9 ;;
esac
`
    );
    for (const name of ["git", "gh"]) chmodSync(path.join(dir, "bin", name), 0o755);
    const script = fileURLToPath(new URL("release-gate.mjs", import.meta.url));
    return spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}/bin:${process.env.PATH}`,
        GITHUB_REPOSITORY: "owner/name",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the command asks GitHub and stops the release with one readable message", () => {
  const green = command([web]);
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /^OK abc123 is on main/);
  const red = command([done("Web tests", "failure")]);
  assert.equal(red.status, 1);
  assert.match(red.stderr, /^::error::CI is not green[^\n]*Web tests: failure[^\n]*\n$/);
});
