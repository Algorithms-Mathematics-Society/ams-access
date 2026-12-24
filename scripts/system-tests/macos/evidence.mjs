import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { run } from "../lib/process.mjs";
import { photographScreen, reportsSince, screenState } from "./mac-app.mjs";

const APP_FOLDERS = ["AMS Access", "com.ams.access"];

/**
 * What the Mac shows at this moment: the screen, the windows, the processes.
 * Each part is kept without the others. Macs are scarce: a failure has to
 * explain itself without a second run.
 */
export async function keepMoment(folder) {
  mkdirSync(folder, { recursive: true });
  const keep = (name, text) => writeFileSync(path.join(folder, name), text);
  await Promise.allSettled([
    photographScreen(path.join(folder, "screen.png")),
    screenState().then((state) => keep("windows.json", JSON.stringify(state, null, 2))),
    run("ps", ["-axww", "-o", "pid=,ppid=,stat=,etime=,command="]).then(({ stdout }) =>
      keep("processes.txt", stdout)
    ),
  ]);
}

/** Every crash report since `began`, of any program: the web view is not the app's own process. */
export function keepCrashReports(artefacts, began) {
  for (const file of reportsSince(began)) copy(file, path.join(artefacts, "crash-reports"));
}

/** What the app wrote down and what the system says about it and about certificates. */
export async function keepLogs(artefacts, began) {
  for (const name of APP_FOLDERS) {
    copy(path.join(homedir(), "Library/Application Support", name), path.join(artefacts, "app"));
  }
  const minutes = Math.ceil((Date.now() - began) / 60_000);
  const about = [
    ...['process == "ams-access"', 'process == "com.ams.access.networkhelper"'],
    ...['process == "ReportCrash"', 'process == "authd"', 'eventMessage CONTAINS "ams-access"'],
    // Who was given the front, and who was refused it.
    '(eventMessage CONTAINS "SetFrontProcess" OR eventMessage CONTAINS "SETFRONT")',
    '((process == "trustd" OR process == "tccd") AND (messageType == error OR messageType == fault))',
  ];
  const question = ["show", "--last", `${minutes}m`, "--style", "compact"];
  // Straight into the file: what was found before the time is up stays.
  const toFile = 'exec /usr/bin/log "$@" >"$0" 2>&1';
  const file = path.join(artefacts, "system-log.txt");
  await run(
    ...[
      "sudo",
      ["-n", "/bin/sh", "-c", toFile, file, ...question, "--predicate", about.join(" OR ")],
    ],
    { timeoutMs: 50_000, allowFailure: true }
  );
}

/** Best effort: a file this user may not read must not hide the rest. */
function copy(source, folder) {
  if (!existsSync(source)) return;
  try {
    cpSync(source, path.join(folder, path.basename(source)), { recursive: true });
  } catch (error) {
    console.log(`not kept: ${source}: ${error.message}`);
  }
}
