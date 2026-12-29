// What ci.yml promises about the order of its jobs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { jobsOf, scriptOf, stepsOf } from "./workflow-files.mjs";

const ci = jobsOf(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));

test("every job that starts on a Mac to test the app waits for the app", () => {
  const users = [...ci].filter(([, job]) => /^ {10}name: macos-apps\n {10}path: build$/m.test(job));
  assert.deepEqual(
    users.map(([name]) => name),
    ["system-macos-app", "system-macos-network"]
  );
  for (const [name, job] of users) {
    assert.match(job, /^ {4}needs: macos-app-built$/m, name);
    // A condition of its own would start it although there is no app.
    assert.doesNotMatch(job, /^ {4}if:/m, name);
  }
});

/** The question for the app as written, with a stand-in for `gh` that prints a number. */
function askForTheApp(answer, status = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-ci-workflow-"));
  try {
    writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho '${answer}'\nexit ${status}\n`);
    chmodSync(path.join(dir, "gh"), 0o755);
    const step = stepsOf(ci.get("macos-app-built")).get("Look for the app of this run");
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", scriptOf(step)], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/n", GITHUB_RUN_ID: "1" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("without the app there is one red job that says why", () => {
  assert.equal(askForTheApp(1).status, 0);
  assert.equal(askForTheApp(2).status, 0, "one of each attempt");
  const none = askForTheApp(0);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /^::error::There is no macOS app[^\n]*no free Mac[^\n]*Re-run/);
  assert.notEqual(askForTheApp("", 1).status, 0, "GitHub did not answer");
});

/** The options of every test run, and where it runs: they have to do the same. */
const testRuns = [
  ".github/workflows/ci.yml",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/api-client/package.json",
].map((file) => {
  const url = new URL(`../${file}`, import.meta.url);
  const text = readFileSync(url, "utf8");
  const runs = text.match(/node --test\b(?: --\S+(?: \S+\/test-file-ends\.mjs)?)*/g) ?? [];
  const folder = file.endsWith("package.json") ? new URL(".", url) : new URL("..", import.meta.url);
  return { file, runs, cwd: fileURLToPath(folder) };
});

/** Runs these test files with the options of `run`, but waits only a second for a test. */
function runFiles({ runs, cwd }, files) {
  const folder = mkdtempSync(path.join(tmpdir(), "ams-test-run-"));
  try {
    const names = Object.entries(files).map(([name, text]) => {
      writeFileSync(path.join(folder, name), `import test from "node:test";\n${text}`);
      return path.join(folder, name);
    });
    const options = runs[0].replace("--test-timeout=120000", "--test-timeout=1000").split(" ");
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    return spawnSync(process.execPath, [...options.slice(1), "--test-reporter=tap", ...names], {
      ...{ cwd, env, encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28 },
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("every test run has the same limits", () => {
  for (const { file, runs } of testRuns) {
    assert.ok(runs.length > 0, file);
    for (const run of runs)
      assert.match(
        run,
        /^node --test --test-timeout=120000 --import (\.|\.\.\/\.\.)\/scripts\/test-file-ends\.mjs\b/,
        file
      );
  }
});

test("a test run counts every result, also the last ones of a file", () => {
  const many = `for (let i = 0; i < 150; i++) test(\`\${i} \${"x".repeat(200)}\`, () => {});`;
  const files = Object.fromEntries(
    Array.from({ length: 32 }, (_, i) => [`many-${i}.test.mjs`, many])
  );
  const { status, stdout } = runFiles(testRuns[0], files);
  assert.equal(/^# tests (\d+)$/m.exec(stdout)?.[1], String(32 * 150));
  assert.equal(status, 0);
});

test("every test run ends by itself and names the test or the file that hangs", () => {
  for (const run of testRuns) {
    const hangs = runFiles(run, {
      "never.test.mjs":
        'test("never", () => new Promise(() => setInterval(() => {}, 1000)));\ntest("next", () => {});',
      "open.test.mjs": 'test("leaves a timer", () => void setInterval(() => {}, 1000));',
      "closed.test.mjs": 'test("closes", () => {});',
    });
    assert.equal(hangs.error, undefined, `${run.file}: the run does not end`);
    assert.equal(hangs.status, 1, run.file);
    assert.match(hangs.stdout, /not ok \d+ - never\n[^]*timed out/, run.file);
    assert.match(hangs.stdout, /ok \d+ - next\n/, run.file);
    assert.match(hangs.stdout, /ok \d+ - closes\n/, run.file);
    const said = /open\.test\.mjs: every test is done, but something is still open: .*Timeout/;
    assert.match(hangs.stdout + hangs.stderr, said, run.file);
    // Alone: beside a test that fails, the run would be red without it.
    const open = runFiles(run, {
      "open.test.mjs": 'test("leaves a timer", () => void setInterval(() => {}, 1000));',
    });
    assert.equal(open.status, 1, `${run.file}: a file that leaves something open passes`);
  }
});

for (const [job, count] of [
  ["team-round-ui", 5],
  ["exam-room-ui", 2],
  ["setup-ui", 3],
])
  test(`the browser tests of ${job} find Playwright where it is installed`, () => {
    const steps = [...stepsOf(ci.get(job))];
    const at = (text) => steps.findIndex(([, step]) => step.includes(text));
    const names = steps.filter(([, step]) => /PLAYWRIGHT_MODULE|CHROMIUM_PATH/.test(step));
    assert.deepEqual(
      names.map(([name]) => name),
      ["Say where Playwright is"],
      "one place names it"
    );
    const folder = /PLAYWRIGHT_MODULE=\$PWD\/(.+)\/node_modules\//.exec(names[0][1])?.[1];
    const installed = at(`${folder}/node_modules/.bin/playwright install`);
    const said = at("PLAYWRIGHT_MODULE");
    assert.ok(installed >= 0 && installed < said, "installed there, and before");
    const users = steps.filter(([, step]) =>
      /node (apps\/web\/)?scripts\/\S+-verify\.mjs/.test(step)
    );
    assert.equal(users.length, count);
    for (const [name] of users) assert.ok(steps.findIndex(([n]) => n === name) > said, name);
  });
