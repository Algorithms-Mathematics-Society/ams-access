/**
 * The offline installer on a computer without WebView2 and without a way to
 * Microsoft's download, as in some college labs.
 *
 *   node scripts/system-tests/windows/offline-installer.mjs <offline setup.exe> <normal setup.exe>
 *
 * It removes WebView2 from the machine: only for a throwaway machine.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { replaceLiveApi } from "../lib/live-host.mjs";
import { expect, run } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
import { expectInstalled, remove, silentInstall } from "./installation.mjs";
import {
  closeApp,
  INSTALLED_PROGRAM,
  installedState,
  launchScreen,
  photographScreen,
  readState,
  startApp,
  stopAll,
} from "./windows-app.mjs";

/** Where WebView2 and its small installer come from. */
const DOWNLOADS = [
  "go.microsoft.com",
  "msedge.api.cdp.microsoft.com",
  "msedge.sf.dl.delivery.mp.microsoft.com",
  "msedge.sf.tlu.dl.delivery.mp.microsoft.com",
  "msedge.b.tlu.dl.delivery.mp.microsoft.com",
  "msedge.f.tlu.dl.delivery.mp.microsoft.com",
  "msedge.f.dl.delivery.mp.microsoft.com",
  "msedge.b.dl.delivery.mp.microsoft.com",
];
const PLAN = {
  "lab.no-webview": "this computer has no WebView2 and cannot download one",
  "normal.stops": "the normal installer cannot finish there, and leaves no half installed app",
  "offline.installs": "the offline installer brings WebView2 and the app, without a question",
  "offline.starts": "the installed app starts, loads its launch screen and closes",
  "offline.normal-over-it":
    "the normal installer, as an update uses it, installs over it: one entry, and the app starts",
  "offline.removes": "removal leaves no program, entry or shortcut, and WebView2 stays",
};
const [offline, normal] = process.argv.slice(2);
const webView = (...options) => readState("web-view-runtime.ps1", ...options);

await runSuite({
  suite: "windows-offline-installer",
  plan: PLAN,
  timeoutMs: 15 * 60_000,
  async body({ checks, artefacts, defer }) {
    expect(process.platform === "win32", "this test needs Windows");
    expect(offline && normal, "usage: offline-installer.mjs <offline setup.exe> <setup.exe>");
    const version = workspaceVersion();
    defer("stop every copy of the app", stopAll);
    defer("photograph the screen", () => photographScreen(path.join(artefacts, "at-the-end.png")));
    const api = await replaceLiveApi({ version, defer });
    const startAndClose = async () => {
      const since = Date.now();
      const app = await startApp();
      await launchScreen(app, api, since);
      await closeApp(app);
      expect(app.exitCode === 0, `exit ${app.exitCode}`);
    };

    const ready = await checks.run("lab.no-webview", async () => {
      const before = await webView();
      const { version: left, ended } = await webView("-Remove");
      expect(!left, `WebView2 ${left} is still there, its removal ended with ${ended}`);
      const hostsFile = path.join(process.env.SystemRoot, "System32", "drivers", "etc", "hosts");
      const hosts = readFileSync(hostsFile);
      defer("give the download addresses back", () => writeFileSync(hostsFile, hosts));
      appendFileSync(hostsFile, DOWNLOADS.map((name) => `\r\n127.0.0.1 ${name}`).join(""));
      await run("ipconfig", ["/flushdns"]);
      const answer = await fetch("https://go.microsoft.com/fwlink/p/?LinkId=2124703").catch(
        () => null
      );
      expect(answer === null, `Microsoft's download still answers with ${answer?.status}`);
      return { removed: before.version, ended };
    });
    if (!ready) return;

    await checks.run("normal.stops", async () => {
      const { code } = await run(path.resolve(normal), ["/S"], {
        timeoutMs: 180_000,
        allowFailure: true,
      });
      const { entries } = await installedState();
      expect(code !== 0, "it says that it installed the app");
      expect(entries.length === 0 && !existsSync(INSTALLED_PROGRAM), JSON.stringify(entries));
      expect(!(await webView()).version, "it got WebView2 from somewhere");
      return `exit ${code}`;
    });
    await checks.run("offline.installs", async () => {
      const began = Date.now();
      await silentInstall("nsis", offline);
      const seconds = Math.round((Date.now() - began) / 1000);
      const { version: brought } = await webView();
      expect(brought, "there is still no WebView2");
      return { webView: brought, seconds, ...(await expectInstalled("nsis", version)) };
    });
    await checks.run("offline.starts", startAndClose);
    await checks.run("offline.normal-over-it", async () => {
      await silentInstall("nsis", normal);
      await expectInstalled("nsis", version);
      await startAndClose();
    });
    await checks.run("offline.removes", async () => {
      await remove("nsis", artefacts);
      const { version: stays } = await webView();
      expect(stays, "WebView2 is gone, and other programs may need it");
      return stays;
    });
  },
});
