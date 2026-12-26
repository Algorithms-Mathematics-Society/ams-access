/**
 * Runs beside a job: writes what machine.ps1 sees every few seconds, and uploads all of it
 * whenever a check has begun or ended, or half a minute has passed. What was uploaded
 * survives a machine that is lost.
 *
 *   node watch.mjs <folder with the notes> <beginning of the artifact names>
 */
import { spawn } from "node:child_process";
import { existsSync, globSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [folder, name] = process.argv.slice(2);
const LEAST_MS = 9_000;
const MOST_MS = 30_000;
const say = (text) => console.log(`${new Date().toISOString()} ${text}`);

// The action that every other job uses for its evidence, already on this disk.
const [uploader] = globSync("actions/upload-artifact/*/dist/upload/index.js", {
  cwd: path.join(process.env.RUNNER_WORKSPACE, "..", "_actions"),
}).map((file) => path.join(process.env.RUNNER_WORKSPACE, "..", "_actions", file));
if (!uploader) say("upload-artifact is not on this machine: nothing can be uploaded");

spawn(
  "pwsh",
  ["-NoProfile", "-NonInteractive", "-File", path.join(import.meta.dirname, "machine.ps1"), folder],
  { stdio: "inherit", windowsHide: true }
).on("exit", (code) => say(`machine.ps1 ended with ${code}`));

function upload(number) {
  const output = path.join(tmpdir(), "watch-output.txt");
  writeFileSync(output, "");
  const env = {
    ...process.env,
    GITHUB_OUTPUT: output,
    INPUT_NAME: `${name}-${String(number).padStart(3, "0")}`,
    INPUT_PATH: folder,
    "INPUT_IF-NO-FILES-FOUND": "warn",
    "INPUT_RETENTION-DAYS": "3",
    "INPUT_COMPRESSION-LEVEL": "6",
    INPUT_OVERWRITE: "false",
    "INPUT_INCLUDE-HIDDEN-FILES": "false",
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [uploader], { env, windowsHide: true, timeout: 60_000 });
    let end = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text) => (end = (end + text).slice(-300)));
    child.on("error", (error) => resolve(error.message));
    child.on("close", (code) => resolve(code === 0 ? "" : `ended with ${code}: ${end}`));
  });
}

const checks = path.join(folder, "checks.log");
const written = () => (existsSync(checks) ? statSync(checks).size : 0);
let last = { at: 0, size: 0 };
for (let number = 1; uploader; ) {
  await sleep(500);
  const waited = Date.now() - last.at;
  const news = written() !== last.size;
  if (!(waited > MOST_MS || (news && waited > LEAST_MS))) continue;
  last = { at: Date.now(), size: written() };
  const problem = await upload(number);
  say(`upload ${number}: ${problem || "done"} (${Date.now() - last.at} ms)`);
  number += 1;
}
