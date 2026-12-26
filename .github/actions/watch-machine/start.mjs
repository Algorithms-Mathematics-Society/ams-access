/**
 * Starts scripts/system-tests/watch/watch.mjs beside the job. It has to be an action,
 * because only an action is given what it takes to upload while other steps run.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";

const { GITHUB_WORKSPACE, GITHUB_ENV, INPUT_NAME } = process.env;
const folder = path.join(GITHUB_WORKSPACE, "evidence", "watch");
mkdirSync(folder, { recursive: true });
const said = openSync(path.join(folder, "watch.log"), "a");
const script = path.join(GITHUB_WORKSPACE, "scripts/system-tests/watch/watch.mjs");
spawn(process.execPath, [script, folder, INPUT_NAME], {
  detached: true,
  windowsHide: true,
  stdio: ["ignore", said, said],
}).unref();
// Where lib/checks.mjs writes when each check begins and ends.
appendFileSync(GITHUB_ENV, `SYSTEM_TEST_TIMES=${path.join(folder, "checks.log")}\n`);
