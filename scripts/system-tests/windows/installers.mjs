/**
 * Both Windows installers from the CI build: first installation, upgrade over
 * the public releases, and removal.
 *
 *   node scripts/system-tests/windows/installers.mjs <setup.exe> <package.msi> <test program.exe>
 *
 * The installed app is only watched from outside, because it accepts no remote
 * control. The test program, which uses the same data folder, reads the stored
 * value after the upgrade.
 *
 * It installs and removes AMS Access several times: only for a throwaway machine.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { replaceLiveApi } from "../lib/live-host.mjs";
import { expect, run, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
import { downloadInstaller, upgradeBases } from "./public-release.mjs";
import {
  APP_DATA,
  closeApp,
  desktopState,
  INSTALLED_PROGRAM,
  installedState,
  killApp,
  launchScreen,
  photographScreen,
  startApp,
  stopAll,
} from "./windows-app.mjs";

const INSTALL_MS = 180_000;
/** The kind the bundler writes into the program, which an updater relies on. */
const BUNDLE_MARKER = {
  nsis: "__TAURI_BUNDLE_TYPE_VAR_NSS",
  msi: "__TAURI_BUNDLE_TYPE_VAR_MSI",
};
/** Where the app keeps the settings from before: registry_recovery.rs. */
const JOURNAL = path.join(process.env.LOCALAPPDATA ?? "", "AMSAccess", "windows-lockdown.json");
const KEPT = { key: "ams-system-test", value: "written before the upgrade" };

const version = workspaceVersion();
const [setup, msi, testProgram] = process.argv.slice(2);
const built = { nsis: setup, msi };
const bases = upgradeBases(version);

const plan = {};
for (const kind of ["nsis", "msi"]) {
  plan[`${kind}.first.installs`] = `${kind}: installs without a question, one entry, right version`;
  plan[`${kind}.first.starts`] =
    `${kind}: the installed app starts, loads its launch screen and closes`;
  plan[`${kind}.first.crashes`] = `${kind}: an app killed in a lockdown leaves its settings behind`;
  plan[`${kind}.first.removes`] =
    `${kind}: removal leaves no program, entry, shortcut or autostart`;
  plan[`${kind}.first.restores`] = `${kind}: that removal has put every setting back`;
  for (const base of bases) {
    const step = `${kind}.over-${base.version}`;
    plan[`${step}.base`] =
      `${kind}: the public ${base.version} installs, starts and stores a value`;
    plan[`${step}.upgrades`] = `${kind}: installing over it leaves one entry and the new program`;
    plan[`${step}.keeps-data`] = `${kind}: the new app starts and still has the stored value`;
    plan[`${step}.removes`] = `${kind}: removal leaves no program, entry, shortcut or autostart`;
  }
}

await runSuite({
  suite: "windows-installers",
  plan,
  timeoutMs: 20 * 60_000,
  async body({ checks, artefacts, defer }) {
    expect(process.platform === "win32", "this test needs Windows");
    expect(
      setup && msi && testProgram,
      "usage: installers.mjs <setup.exe> <msi> <test program.exe>"
    );
    const downloads = mkdtempSync(path.join(tmpdir(), "ams-public-"));
    defer("stop every copy of the app", stopAll);
    defer("photograph the screen", () => photographScreen(path.join(artefacts, "at-the-end.png")));
    const api = await replaceLiveApi({ version, defer });
    const startAndClose = async () => {
      const since = Date.now();
      const app = await startApp();
      await launchScreen(app, api, since);
      await closeInOrder(app);
    };

    const install = (kind, file) => silentInstall(kind, file, artefacts);
    for (const kind of ["nsis", "msi"]) {
      let ended;
      const removes = (id) =>
        checks.run(id, async () => {
          ended = await remove(kind, artefacts);
          rmSync(APP_DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
          return ended;
        });

      await checks.run(`${kind}.first.installs`, async () => {
        await install(kind, built[kind]);
        return expectInstalled(kind, version);
      });
      await checks.run(`${kind}.first.starts`, startAndClose);
      const { settings: before } = await desktopState();
      await checks.run(`${kind}.first.crashes`, async () => {
        const app = await openPage(path.resolve(testProgram));
        expect(await app.opened.invoke("lock_desktop"), "the app reports no lockdown");
        await killApp(app);
        const { settings } = await desktopState();
        expect(settings.DisableTaskMgr === 1, JSON.stringify(settings));
        expect(existsSync(JOURNAL), `there is no ${JOURNAL}`);
      });
      await removes(`${kind}.first.removes`);
      // By the program that was installed. The MSI runs it as the system.
      await checks.run(`${kind}.first.restores`, async () => {
        const { settings } = await desktopState();
        const journal = existsSync(JOURNAL);
        const seen = JSON.stringify({ settings, journal, ended });
        expect(JSON.stringify(settings) === JSON.stringify(before) && !journal, seen);
        return seen;
      });

      for (const base of bases) {
        const step = `${kind}.over-${base.version}`;
        await checks.run(`${step}.base`, async () => {
          await install(kind, await downloadInstaller(base, kind, downloads));
          const { key, value } = KEPT;
          await usePage(INSTALLED_PROGRAM, (page) =>
            page.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`)
          );
          return expectOneEntry(base.version);
        });
        await checks.run(`${step}.upgrades`, async () => {
          const old = readFileSync(INSTALLED_PROGRAM);
          await install(kind, built[kind]);
          expect(!old.equals(readFileSync(INSTALLED_PROGRAM)), "the old program is still there");
          return expectInstalled(kind, version);
        });
        await checks.run(`${step}.keeps-data`, async () => {
          await startAndClose();
          await usePage(path.resolve(testProgram), async (page) => {
            const kept = await page.evaluate(`localStorage.getItem(${JSON.stringify(KEPT.key)})`);
            expect(kept === KEPT.value, `the stored value is now ${kept}`);
          });
        });
        await removes(`${step}.removes`);
      }
    }
  },
});

async function silentInstall(kind, file, artefacts) {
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

async function expectOneEntry(wanted) {
  const state = await installedState();
  expect(state.entries.length === 1, `entries: ${JSON.stringify(state.entries)}`);
  expect(state.entries[0].version === wanted, `listed as ${state.entries[0].version}`);
  return state;
}

async function expectInstalled(kind, wanted) {
  const state = await expectOneEntry(wanted);
  expect(state.version?.startsWith(wanted), `the program says it is ${state.version}`);
  expect(state.shortcuts.length > 0, "there is no shortcut to start it");
  const marker = Buffer.from(BUNDLE_MARKER[kind]);
  expect(readFileSync(INSTALLED_PROGRAM).includes(marker), `the program is not marked as ${kind}`);
  return { entry: state.entries[0], shortcuts: state.shortcuts };
}

async function remove(kind, artefacts) {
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

/** Start a program that accepts remote control, wait for sign-in, use its page. */
async function usePage(program, use) {
  const app = await openPage(program);
  await use(app.opened);
  await closeInOrder(app);
}

async function openPage(program) {
  const app = await startApp(program);
  const opened = await app.page();
  await until("the sign-in screen", () =>
    opened.evaluate("location.pathname.startsWith('/login')")
  );
  return Object.assign(app, { opened });
}

async function closeInOrder(app) {
  await closeApp(app);
  expect(app.exitCode === 0, `exit ${app.exitCode}`);
}
