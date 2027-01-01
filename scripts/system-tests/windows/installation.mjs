// Installing and removing the app without a question, and what that leaves.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, run, until } from "../lib/process.mjs";
import { INSTALLED_PROGRAM, installedState } from "./windows-app.mjs";

/** The offline installer also installs WebView2, which takes minutes on a slow disk. */
const INSTALL_MS = 300_000;
/** The kind the bundler writes into the program, which an updater relies on. */
const BUNDLE_MARKER = {
  nsis: "__TAURI_BUNDLE_TYPE_VAR_NSS",
  msi: "__TAURI_BUNDLE_TYPE_VAR_MSI",
};

export async function silentInstall(kind, file, artefacts) {
  const program = path.resolve(file);
  if (kind === "nsis") return run(program, ["/S"], { timeoutMs: INSTALL_MS });
  return msiexec("/i", program, artefacts);
}

/** msiexec, with a log that explains a failure. 3010 asks for a restart: a file was in use. */
async function msiexec(action, subject, artefacts) {
  const log = path.join(artefacts, `msi-${Date.now()}.log`);
  const args = [action, subject, "/qn", "/norestart", "/l*v", log];
  const { code } = await run("msiexec", args, { timeoutMs: INSTALL_MS, allowFailure: true });
  expect(code === 0, `msiexec ${action} ended with ${code}, see ${path.basename(log)}`);
  return log;
}

/** How the app ended that puts the settings back: Windows Installer only writes numbers other than 0. */
function restoreNumber(log) {
  const line = readFileSync(log, "utf16le").match(
    /RestoreComputer returned actual error code (-?\d+)/
  );
  return `restore_before_removal ended with ${line?.[1] ?? 0}`;
}

export async function expectOneEntry(wanted) {
  const state = await installedState();
  expect(state.entries.length === 1, `entries: ${JSON.stringify(state.entries)}`);
  expect(state.entries[0].version === wanted, `listed as ${state.entries[0].version}`);
  return state;
}

export async function expectInstalled(kind, wanted) {
  const state = await expectOneEntry(wanted);
  expect(state.version?.startsWith(wanted), `the program says it is ${state.version}`);
  expect(state.shortcuts.length > 0, "there is no shortcut to start it");
  const marker = Buffer.from(BUNDLE_MARKER[kind]);
  expect(readFileSync(INSTALLED_PROGRAM).includes(marker), `the program is not marked as ${kind}`);
  return { entry: state.entries[0], shortcuts: state.shortcuts };
}

export async function remove(kind, artefacts) {
  const { entries } = await installedState();
  expect(entries.length === 1, `nothing to remove: ${JSON.stringify(entries)}`);
  const [{ key, uninstall }] = entries;
  let ended = "only Windows Installer keeps the number";
  if (kind === "msi") ended = restoreNumber(await msiexec("/x", key, artefacts));
  // The NSIS uninstaller copies itself away and returns at once.
  else await run(uninstall.replaceAll('"', ""), ["/S"], { timeoutMs: INSTALL_MS });

  await until(
    "every trace is gone",
    async () => {
      const left = await installedState();
      const traces = [...left.entries.map((one) => one.key), ...left.shortcuts, ...left.files];
      if (left.autostart) traces.push("autostart");
      expect(traces.length === 0, `left behind: ${traces.join(", ")}`);
      return true;
    },
    { timeoutMs: 60_000, everyMs: 2_000 }
  );
  expect(!existsSync(path.dirname(INSTALLED_PROGRAM)), "the program folder is left");
  return ended;
}
