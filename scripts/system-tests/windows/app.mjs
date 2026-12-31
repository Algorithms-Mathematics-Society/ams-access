/**
 * The Windows app, installed from the CI build and started for real.
 *
 *   node scripts/system-tests/windows/app.mjs <setup.exe> <test program.exe>
 *
 * Part one starts the app exactly as it ships and looks at it from outside.
 * Part two puts the test program in its place: the same code with a page that
 * carries out commands (see probe-app/).
 *
 * It installs software, changes the hosts file and covers the screen: only for
 * a throwaway machine.
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expectOneEntryEach } from "../lib/leavings.mjs";
import { replaceLiveApi } from "../lib/live-host.mjs";
import { countColours } from "../lib/png.mjs";
import { usePointer } from "../lib/pointer-checks.mjs";
import { openProbeChannel } from "../lib/probe-channel.mjs";
import { alive, expect, run, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
import { expectBackEachTime, TIMES } from "./front-checks.mjs";
import {
  closeApp,
  crashEvents,
  desktopState,
  INSTALLED_PROGRAM,
  killApp,
  launchScreen,
  photographScreen,
  pointer,
  pressKey,
  startApp,
  startSecondCopy,
  stopAll,
  takeFront,
  tapKey,
  webViewWindows,
} from "./windows-app.mjs";

/** Fewer colours than this in a window's picture means that nothing was drawn. */
const PAINTED_COLOURS = 8;
/** What a lockdown writes: packages/platform-rs/src/windows/registry_recovery.rs. */
const LOCKED_SETTINGS = {
  DisableTaskMgr: 1,
  AppCaptureEnabled: 0,
  GameDVR_Enabled: 0,
  UseNexusForGameBarEnabled: 0,
  ThreeFingerSlideEnabled: 0,
  FourFingerSlideEnabled: 0,
};

const PLAN = {
  "shipped.starts": "the installed app opens a window, and its page asks for the version",
  "shipped.painted": "the window shows a page, not an empty surface",
  "shipped.closes": "closing the window ends the app with exit code 0",
  "probe.page": "the test program's page is served by the app itself and has the command bridge",
  "probe.commands": "commands return real answers about this computer and the bundled model",
  "probe.second-copy": "a second copy only shows a message and leaves the first alone",
  "lock.enters": "the exam window engages",
  "lock.covers-screen": "the exam window covers the whole screen and stays on top",
  "lock.settings": "Task Manager, game capture and touchpad gestures are switched off",
  "lock.keyboard": "Windows calls the keyboard hook, and a key the app rejects goes no further",
  "lock.copies":
    "a copy made in the exam is recorded as the exam's own, and one of another program is not",
  "lock.pointer":
    "during the exam the pointer moves, clicks, right clicks, selects text and scrolls in small steps",
  "lock.back-from-window":
    "the exam is back within half a second each time an ordinary window of another program is clicked",
  "lock.back-from-window-on-top": "the same for a window that stays above all others",
  "lock.leaving-recorded": "staff have an entry for each time the exam was left and was back",
  "unlock.leaves": "the window returns to its former size and is no longer on top",
  "unlock.settings": "every changed setting has its former value",
  "unlock.keyboard": "the same key press reaches Windows again",
  "unlock.pointer": "the pointer does all of that after the exam too",
  "unlock.taskbar": "the taskbar is where it was",
  "crash.settings-stay": "a killed app leaves its settings behind, so that recovery has work to do",
  "crash.recovers": "the next start puts every setting back and can lock again",
  "crash.pointer": "after a crash and a new lockdown the pointer does all of that",
  "exit.while-locked": "closing the window during a lockdown puts every setting back",
  "exit.clean": "closing the window ends the app with exit code 0",
  "keys.only-editing":
    "the keys of a browser (load again, print, find, move with a caret) do nothing, typing and undo work",
  "menu.only-editing":
    "a right click on the page opens no menu, and one in a text field still opens a menu",
  "all.no-crash-event": "Windows recorded no crash or hang of the app",
};
const ALLOWED_SKIPS = {
  "unlock.taskbar": "A hosted machine may run without the Windows shell, which owns the taskbar.",
};

const [installer, testProgram] = process.argv.slice(2);

await runSuite({
  suite: "windows-app",
  plan: PLAN,
  allowedSkips: ALLOWED_SKIPS,
  timeoutMs: 10 * 60_000,
  async body({ checks, artefacts, defer }) {
    expect(process.platform === "win32", "this test needs Windows");
    expect(installer && testProgram, "usage: app.mjs <setup.exe> <test program.exe>");
    const began = Date.now();
    const inArtefacts = (name) => path.join(artefacts, name);
    defer("stop every copy of the app", stopAll);
    defer("photograph the screen", () => photographScreen(inArtefacts("at-the-end.png")));

    const api = await replaceLiveApi({ version: workspaceVersion(), defer });
    await run(path.resolve(installer), ["/S"], { timeoutMs: 120_000 });
    const before = await desktopState();
    writeFileSync(inArtefacts("desktop-before.json"), JSON.stringify(before, null, 2));
    const settingsAre = async (wanted) => {
      const { settings } = await desktopState();
      const wrong = Object.keys(wanted).filter((name) => settings[name] !== wanted[name]);
      expect(wrong.length === 0, `${wrong}: ${JSON.stringify(settings)}`);
      return settings;
    };
    const windowOf = async (pid) => {
      const { windows, screen } = await desktopState(pid);
      const [window] = windows.sort((a, b) => b.width * b.height - a.width * a.height);
      return { window, screen };
    };

    // Part one: the app as it ships.
    const shipped = await startApp();
    await checks.run("shipped.starts", () => launchScreen(shipped, api, began));
    await checks.run("shipped.painted", () =>
      until("the window shows a page", async () => {
        const { window } = await windowOf(shipped.pid);
        const file = inArtefacts("launch-screen.png");
        await photographScreen(file, pageOf(window));
        const colours = countColours(readFileSync(file));
        return colours >= PAINTED_COLOURS && `${colours} colours`;
      })
    );
    await checks.run("shipped.closes", async () => {
      await closeApp(shipped);
      expect(shipped.exitCode === 0, `exit ${shipped.exitCode}`);
    });

    // Part two: the test program, where the installer put the shipped one.
    await stopAll();
    copyFileSync(testProgram, INSTALLED_PROGRAM);
    const channel = await openProbeChannel();
    defer("close the channel to the app", channel.close);
    const startProbe = async () => {
      const pages = channel.pageCount();
      const app = await startApp();
      await channel.nextPage(pages);
      return app;
    };
    let app = await startApp();
    const connected = await checks.run("probe.page", async () => {
      const page = await channel.nextPage(0);
      expect(page.href.startsWith("http://tauri.localhost"), `served from ${page.href}`);
      expect(page.bridge === "function", "the page has no command bridge");
      return page;
    });
    if (!connected) return;
    await checks.run("probe.commands", async () => {
      const system = await channel.invoke("get_platform");
      expect(system.os === "windows" && system.arch === "x86_64", JSON.stringify(system));
      expect((await channel.invoke("count_monitors")) >= 1, "no display found");
      const model = await channel.invoke("verify_face_model_assets");
      expect(model.ok, JSON.stringify(model));
      return system;
    });
    await checks.run("probe.second-copy", async () => {
      const second = startSecondCopy();
      const dialog = await until("the second copy's message", async () => {
        const { windows } = await desktopState(second.pid);
        return windows.find(({ className }) => className === "#32770");
      });
      const { windows } = await desktopState(second.pid);
      await killApp(second);
      expect(windows.length === 1, `it opened more than a message: ${JSON.stringify(windows)}`);
      expect(channel.pageCount() === 1, "the second copy opened a page");
      expect(alive(app.pid), "the first copy is gone");
      return dialog;
    });

    const { window: unlockedWindow } = await windowOf(app.pid);
    const hookCalls = async () =>
      (await channel.invoke("get_windows_hook_diagnostics")).callback_count;
    const lock = async () => {
      expect(await channel.invoke("lock_desktop"), "the app reports no lockdown");
      expect(await channel.invoke("is_lockdown_engaged"), "the lockdown is not engaged");
    };

    /** Move, click, right click, drag and scroll, as Windows makes them and the page sees them. */
    const pointerWorks = async () => {
      const { window } = await windowOf(app.pid);
      return usePointer({
        target: channel.pointerTarget,
        pointer,
        inside: {
          x: Math.round(window.x + window.width / 2),
          y: Math.round(window.y + window.height / 2),
        },
      });
    };

    const through = (presses) => presses.filter(({ shortcut }) => shortcut).length;
    const unlocked = await pressKey();
    const locked = await checks.run("lock.enters", lock);
    if (!locked) return;
    await checks.run("lock.covers-screen", async () => {
      const covering = await until("the exam window covers the screen", async () => {
        const { window, screen } = await windowOf(app.pid);
        const covers = window.width >= screen.width && window.height >= screen.height;
        return covers && window.topmost && { window, screen };
      });
      await photographScreen(inArtefacts("locked.png"));
      return covering;
    });
    await checks.run("lock.settings", () => settingsAre(LOCKED_SETTINGS));
    await checks.run("lock.keyboard", async () => {
      const calls = await hookCalls();
      const presses = await pressKey();
      const hook = await channel.invoke("get_windows_hook_diagnostics");
      const seen = JSON.stringify({ unlocked, locked: presses, calls, hook });
      expect(through(unlocked) === 3, `the key does not work without the lockdown either: ${seen}`);
      expect(through(presses) === 0, `the key got through: ${seen}`);
      // Down and up of every press.
      expect(hook.callback_count >= calls + 6, `the hook was not called each time: ${seen}`);
      return seen;
    });
    await checks.run("lock.pointer", pointerWorks);

    await checks.run("lock.copies", async () => {
      const copies = async () =>
        (await channel.invoke("get_proctoring_log")).filter(({ payload }) => payload?.format);
      const recorded = async (what, copy) => {
        const already = (await copies()).length;
        await copy();
        return until(what, async () => (await copies())[already]?.payload);
      };
      const own = await recorded("the page's copy", async () => {
        const { x, y } = await channel.place("#copy");
        await pointer("click", { x, y });
      });
      expect(own.owner_is_exam && own.severity === "info", JSON.stringify(own));
      const other = await recorded("the other program's copy", () =>
        run("clip", [], { input: "x" })
      );
      expect(!other.owner_is_exam && other.severity !== "info", JSON.stringify(other));
      return { own, other };
    });

    // Nothing is told about leavings before there is a session.
    const session = (sessionId) =>
      channel.invoke("configure_event_stream", {
        apiUrl: "https://exam.invalid",
        sessionId,
        token: "system-test",
      });
    await session("system-test");
    // The pointer and the copies above may have left the exam as well.
    const log = () => channel.invoke("get_proctoring_log");
    const already = new Set((await log()).map(({ seq }) => seq));
    await checks.run("lock.back-from-window", async () =>
      expectBackEachTime(await takeFront("ordinary", app.pid, TIMES))
    );
    await checks.run("lock.back-from-window-on-top", async () =>
      expectBackEachTime(await takeFront("on-top", app.pid, TIMES))
    );
    await checks.run("lock.leaving-recorded", () =>
      expectOneEntryEach(async () => (await log()).filter(({ seq }) => !already.has(seq)), {
        least: 2 * TIMES,
      })
    );
    await session(null);

    await checks.run("unlock.leaves", async () => {
      await channel.invoke("unlock_desktop");
      expect(!(await channel.invoke("is_lockdown_engaged")), "the lockdown is still engaged");
      return until("the window has its old size", async () => {
        const { window } = await windowOf(app.pid);
        const same = ["width", "height"].every((side) => window[side] === unlockedWindow[side]);
        return same && !window.topmost && window;
      });
    });
    await checks.run("unlock.settings", () => settingsAre(before.settings));
    await checks.run("unlock.keyboard", async () => {
      await until("the hook is removed", async () => {
        const { status } = await channel.invoke("get_windows_hook_diagnostics");
        return status === "inactive";
      });
      const presses = await pressKey();
      expect(through(presses) === 3, `the key still does not work: ${JSON.stringify(presses)}`);
    });
    await checks.run("unlock.pointer", pointerWorks);
    if (before.taskbar) {
      await checks.run("unlock.taskbar", async () => {
        const { taskbar } = await desktopState();
        expect(JSON.stringify(taskbar) === JSON.stringify(before.taskbar), JSON.stringify(taskbar));
        return taskbar;
      });
    } else {
      checks.skip("unlock.taskbar", "no window of class Shell_TrayWnd before the test");
    }

    await checks.run("crash.settings-stay", async () => {
      await lock();
      await killApp(app);
      return settingsAre(LOCKED_SETTINGS);
    });
    await checks.run("crash.recovers", async () => {
      app = await startProbe();
      await settingsAre(before.settings);
      const left = await channel.invoke("get_lockdown_restore_status");
      expect(!left.pending, JSON.stringify(left));
      await lock();
    });
    await checks.run("crash.pointer", pointerWorks);
    await checks.run("exit.while-locked", async () => {
      expect(await channel.invoke("is_lockdown_engaged"), "there is no lockdown to leave");
      await closeApp(app);
      return settingsAre(before.settings);
    });
    await checks.run("exit.clean", async () => {
      app = await startProbe();
      await closeApp(app);
      expect(app.exitCode === 0, `exit ${app.exitCode}`);
    });
    await checks.run("keys.only-editing", async () => {
      app = await startProbe();
      const pages = channel.pageCount();
      const { x, y } = await channel.place("#answer");
      await pointer("click", { x, y });
      const text = () => channel.valueOf("#answer");
      const before = await text();
      const without = (await webViewWindows()).length;
      const wrong = [];
      for (const key of ["F5", "Ctrl+R", "Ctrl+P", "Ctrl+F", "F3", "F7"]) {
        await tapKey(key);
        await sleep(1_500);
        const windows = await webViewWindows();
        if (windows.length !== without) wrong.push({ key, windows });
        if (channel.pageCount() !== pages) wrong.push({ key, pages: channel.pageCount() });
        if (wrong.length) break;
      }
      if (wrong.length) await photographScreen(inArtefacts("keys.png"));
      expect(wrong.length === 0, JSON.stringify(wrong));
      // The same keyboard writes, so the keys above did reach the page.
      await tapKey("X");
      const typed = await until("the letter is typed", async () => {
        const now = await text();
        return now !== before && now;
      });
      await tapKey("Ctrl+Z");
      await until("it is undone", async () => (await text()) === before);
      await killApp(app);
      return { before, typed };
    });
    // Last, in a copy of its own: an open menu takes the next click and key.
    await checks.run("menu.only-editing", async () => {
      app = await startProbe();
      const rightClick = async (selector) => {
        const { x, y } = await channel.place(selector);
        const click = await pointer("right-click", { x, y });
        await until(`the right click on ${selector}`, async () => {
          const pressed = await channel.lastPress();
          const arrived = pressed?.button === 2 && `#${pressed.id}` === selector;
          expect(arrived, JSON.stringify({ click, pressed }));
          return true;
        });
      };
      const without = await webViewWindows();
      await rightClick("#state");
      await sleep(2_000);
      const onPage = await webViewWindows();
      expect(onPage.length === without.length, `a menu on the page: ${JSON.stringify(onPage)}`);
      await rightClick("#answer");
      const inField = await until("a menu in the text field", async () => {
        const windows = await webViewWindows();
        return windows.length > without.length && windows;
      });
      await photographScreen(inArtefacts("menu.png"));
      await killApp(app);
      return inField;
    });
    await checks.run("all.no-crash-event", async () => {
      const events = await crashEvents(began);
      expect(events.length === 0, JSON.stringify(events));
    });
  },
});

/** The part of a window below its title bar, which has colours of its own. */
function pageOf({ x, y, width, height }) {
  const [border, title] = [16, 48];
  return {
    x: x + border,
    y: y + title,
    width: width - 2 * border,
    height: height - title - border,
  };
}
