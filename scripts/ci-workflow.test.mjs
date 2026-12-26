// What ci.yml promises about the order of its jobs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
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

test("every test run ends by itself and names the test that hangs", () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const files = [
    ".github/workflows/ci.yml",
    "apps/desktop/package.json",
    "apps/web/package.json",
    "packages/api-client/package.json",
  ];
  for (const file of files) {
    const runs = read(file).match(/node --test\b.*/g) ?? [];
    assert.ok(runs.length > 0, file);
    // The limit stops the test, the second one also ends a file with a timer left open.
    for (const run of runs) {
      assert.match(run, /^node --test --test-timeout=120000 --test-force-exit /, file);
    }
  }
});

for (const [job, count] of [
  ["team-round-ui", 5],
  ["setup-ui", 2],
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
