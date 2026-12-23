/**
 * The macOS app, started for real.
 *
 *   node scripts/system-tests/macos/app.mjs <shipped>.dmg <test build>.app
 *
 * Part one starts the app exactly as it ships, from its disk image, and looks at
 * it from outside. Part two starts the test build, which is the same program
 * with a page that carries out commands (see probe-app/), and takes it through
 * the exam window, a crash, a relaunch and a clean quit.
 *
 * It covers the screen and changes /etc/hosts: only for a throwaway machine.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { replaceLiveApi } from "../lib/live-host.mjs";
import { countColours } from "../lib/png.mjs";
import { openProbeChannel } from "../lib/probe-channel.mjs";
import { alive, expect, run, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
import {
  crashReports,
  hasEnded,
  INSTALLED_APP,
  installApp,
  installFromDiskImage,
  largestWindow,
  photographWindow,
  runningApp,
  screenState,
  startApp,
} from "./mac-app.mjs";

/** Fewer colours than this in a window's picture means that nothing was drawn. */
const PAINTED_COLOURS = 8;

const PLAN = {
  "shipped.window": "the app from the disk image opens a window",
  "shipped.page": "its page runs and asks for the version, as the launch screen does first",
  "shipped.painted": "the window shows a page, not an empty surface",
  "shipped.quits": "a request to end is carried out in order, with exit code 0",
  "probe.page": "the test build's page is served by the app itself and has the command bridge",
  "probe.commands": "commands return real answers about this Mac and the bundled model",
  "probe.second-copy": "a second copy says so, ends by itself and leaves the first alone",
  "lock.enters": "the exam window engages",
  "lock.covers-screen": "the exam window covers the whole display, above ordinary windows",
  "lock.guards": "the watchdog and the sleep guard run during the lockdown",
  "lock.keyboard": "the keyboard filter is active",
  "lock.no-idle-quit": "the quit button for signed-out screens is refused during a lockdown",
  "unlock.leaves": "the window, the watchdog and the sleep guard go back to normal",
  "crash.cleans-up": "after a kill during a lockdown nothing of the app keeps running",
  "crash.restarts": "the next start finds nothing left to restore and can lock again",
  "relaunch.one-new-copy": "the app opens itself again: one copy runs, it is new and in front",
  "quit.clean": "quit ends the app with exit code 0 and leaves no process",
  "all.no-crash-report": "macOS wrote no crash report for any of this",
};
const ALLOWED_SKIPS = {
  "lock.keyboard":
    "The keyboard filter needs the Accessibility permission, which only a person or the runner image can grant.",
};

const [diskImage, testBuild] = process.argv.slice(2);

await runSuite({
  suite: "macos-app",
  plan: PLAN,
  allowedSkips: ALLOWED_SKIPS,
  timeoutMs: 12 * 60_000,
  async body({ checks, artefacts, defer }) {
    expect(process.platform === "darwin", "this test needs macOS");
    expect(diskImage && testBuild, "usage: app.mjs <shipped>.dmg <test build>.app");
    const began = Date.now();
    const picture = (name) => path.join(artefacts, `${name}.png`);
    const started = [];
    const start = (env) => {
      const app = startApp(INSTALLED_APP, env);
      started.push(app);
      return app;
    };
    defer("stop every copy of the app", async () => {
      const { main, helpers } = await runningApp();
      for (const { pid } of [...main, ...helpers]) if (alive(pid)) process.kill(pid, "SIGKILL");
    });
    defer("keep what the app printed", () =>
      writeFileSync(
        path.join(artefacts, "app-output.txt"),
        started.map(({ pid, exitCode, output }) => `${pid} exit ${exitCode}\n${output}`).join("\n")
      )
    );
    defer("photograph the screen", () => run("screencapture", ["-x", picture("at-the-end")]));

    const api = await replaceLiveApi({ version: workspaceVersion(), defer });
    const windowOf = (pid) =>
      until("the app's window", async () => largestWindow(await screenState(), pid), {
        timeoutMs: 45_000,
        everyMs: 1_000,
      });

    // Part one: the app as it ships.
    await installFromDiskImage(diskImage);
    const shipped = start();
    await checks.run("shipped.window", async () => {
      const window = await windowOf(shipped.pid);
      expect(window.width >= 800 && window.height >= 600, JSON.stringify(window));
      return window;
    });
    await checks.run("shipped.page", async () => {
      await until("the launch screen asks for the version", () => api.asked("/client/version"));
      return api.requests.find(({ path }) => path === "/client/version");
    });
    await checks.run("shipped.painted", () => paintedWindow(shipped.pid, picture("launch-screen")));
    await checks.run("shipped.quits", async () => {
      process.kill(shipped.pid, "SIGTERM");
      await hasEnded(shipped.pid);
      expect(shipped.exitCode === 0, `exit ${shipped.exitCode}`);
    });

    // Part two: the test build.
    await installApp(testBuild);
    const channel = await openProbeChannel();
    defer("close the channel to the app", channel.close);
    let app = start();
    const connected = await checks.run("probe.page", async () => {
      const page = await channel.nextPage(0);
      expect(page.href.startsWith("tauri://localhost"), `served from ${page.href}`);
      expect(page.bridge === "function", "the page has no command bridge");
      return page;
    });
    if (!connected) return;
    await checks.run("probe.commands", async () => {
      const system = await channel.invoke("get_platform");
      expect(system.os === "macos" && system.arch === expectedArch(), JSON.stringify(system));
      expect((await channel.invoke("count_monitors")) >= 1, "no display found");
      const model = await channel.invoke("verify_face_model_assets");
      expect(model.ok, JSON.stringify(model));
      return system;
    });
    await checks.run("probe.second-copy", async () => {
      const second = start();
      await hasEnded(second.pid, 15_000);
      expect(second.exitCode === 0, `the second copy ended with ${second.exitCode}`);
      expect(/already running/.test(second.output), `it said: ${second.output}`);
      expect(alive(app.pid), "the first copy is gone");
      expect(channel.pageCount() === 1, "the second copy opened a page");
    });

    const unlocked = await windowOf(app.pid);
    const accessibility = await channel.invoke("check_accessibility_permission");
    const guards = async (pid) => {
      const { helpers, all } = await runningApp();
      const sleepGuard = all.filter(({ command }) =>
        command.startsWith(`/usr/bin/caffeinate -d -i -w ${pid}`)
      );
      return { watchdog: helpers.length, sleepGuard: sleepGuard.length };
    };
    const lock = async () => {
      expect(await channel.invoke("lock_desktop"), "the app reports no lockdown");
      expect(await channel.invoke("is_lockdown_engaged"), "the lockdown is not engaged");
    };

    const locked = await checks.run("lock.enters", lock);
    if (!locked) return;
    await checks.run("lock.covers-screen", async () => {
      const { display, window } = await until("the exam window covers the display", async () => {
        const state = await screenState();
        const window = largestWindow(state, app.pid);
        const covers = window.width >= state.display.width && window.height >= state.display.height;
        return covers && window.layer > 0 && { display: state.display, window };
      });
      await photographWindow(window.id, picture("locked"));
      return { display, window };
    });
    await checks.run("lock.guards", async () => {
      const found = await guards(app.pid);
      expect(found.watchdog === 1 && found.sleepGuard === 1, JSON.stringify(found));
    });
    if (accessibility) {
      await checks.run("lock.keyboard", async () => {
        const keyboard = await channel.invoke("enable_keyboard_intercept");
        expect(keyboard.active, JSON.stringify(keyboard));
        return keyboard;
      });
    } else {
      checks.skip("lock.keyboard", "check_accessibility_permission answered false");
    }
    await checks.run("lock.no-idle-quit", async () => {
      const refusal = await channel.invoke("quit_macos_when_idle").then(
        () => "",
        (error) => error.message
      );
      expect(/exit control/.test(refusal), `not refused: ${refusal}`);
      expect(alive(app.pid), "the app is gone");
    });
    await checks.run("unlock.leaves", async () => {
      await channel.invoke("unlock_desktop");
      expect(!(await channel.invoke("is_lockdown_engaged")), "the lockdown is still engaged");
      await until("the window has its old size", async () => {
        const window = largestWindow(await screenState(), app.pid);
        return window.width === unlocked.width && window.height === unlocked.height;
      });
      await until("watchdog and sleep guard end", async () => {
        const { watchdog, sleepGuard } = await guards(app.pid);
        return watchdog === 0 && sleepGuard === 0;
      });
    });

    await checks.run("crash.cleans-up", async () => {
      await lock();
      process.kill(app.pid, "SIGKILL");
      await until(
        "every process of the app ends",
        async () => {
          const { main, helpers } = await runningApp();
          return main.length + helpers.length + (await guards(app.pid)).sleepGuard === 0;
        },
        { timeoutMs: 45_000 }
      );
    });
    await checks.run("crash.restarts", async () => {
      const pages = channel.pageCount();
      app = start();
      await channel.nextPage(pages);
      const left = await channel.invoke("get_lockdown_restore_status");
      expect(!left.pending, JSON.stringify(left));
      await lock();
      await channel.invoke("unlock_desktop");
    });

    await checks.run("relaunch.one-new-copy", async () => {
      const pages = channel.pageCount();
      // The page may be gone before the answer is: only the new page counts.
      channel.invoke("relaunch_app").catch(() => {});
      await hasEnded(app.pid);
      await channel.nextPage(pages);
      const { main } = await runningApp();
      expect(main.length === 1 && main[0].pid !== app.pid, JSON.stringify(main));
      app = main[0];
      const inFront = async () => {
        const { frontmost } = await screenState();
        expect(frontmost === app.pid, `process ${frontmost} is in front, not ${app.pid}`);
        return true;
      };
      await until("the new copy is in front", inFront, { timeoutMs: 30_000, everyMs: 1_000 });
    });
    await checks.run("quit.clean", async () => {
      const quit = async ({ pid }) => {
        channel.invoke("quit_macos_when_idle").catch(() => {});
        await hasEnded(pid);
      };
      await quit(app);
      // The relaunched copy was not started here, so only a new one has an exit code.
      const pages = channel.pageCount();
      const last = start();
      await channel.nextPage(pages);
      await quit(last);
      expect(last.exitCode === 0, `exit ${last.exitCode}`);
      const { main, helpers } = await runningApp();
      expect(main.length + helpers.length === 0, "a process of the app is left");
    });

    await sleep(5_000); // ReportCrash writes its file a moment after the end.
    await checks.run("all.no-crash-report", async () => {
      const reports = crashReports(began);
      for (const file of reports) await run("cp", [file, artefacts]);
      expect(reports.length === 0, reports.join(", "));
    });
  },
});

async function paintedWindow(pid, file) {
  return until(
    "the window shows a page",
    async () => {
      const window = largestWindow(await screenState(), pid);
      const colours = countColours(readFileSync(await photographWindow(window.id, file)));
      return colours >= PAINTED_COLOURS && `${colours} colours`;
    },
    { timeoutMs: 30_000, everyMs: 1_000 }
  );
}

function expectedArch() {
  return { arm64: "aarch64", x64: "x86_64" }[process.arch];
}
