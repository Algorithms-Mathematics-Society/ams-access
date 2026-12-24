/**
 * The Windows app, installed from the CI build and started for real.
 *
 *   node scripts/system-tests/windows/app.mjs <setup.exe> <test program.exe>
 *
 * Part one starts the app as it ships and looks at it from outside, because it
 * must not accept remote control. Part two puts the test program in its place:
 * the same code with the cargo feature `webdriver`, which leaves WebView2's
 * remote control on, so that commands can be sent to its page.
 *
 * It installs software, changes the hosts file and covers the screen: only for
 * a throwaway machine.
 */
import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { replaceLiveApi } from "../lib/live-host.mjs";
import { countColours } from "../lib/png.mjs";
import { POINTER_TARGET, usePointer } from "../lib/pointer-checks.mjs";
import { alive, expect, run, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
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
  refusesRemoteControl,
  startApp,
  startSecondCopy,
  stopAll,
  webViewWindows,
} from "./windows-app.mjs";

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
  "shipped.no-remote-control":
    "the switch that lets another program drive the page has no effect on the shipped app",
  "shipped.closes": "closing the window ends the app with exit code 0",
  "start.sign-in": "the test program accepts the same switch, and shows sign-in",
  "start.painted": "the window shows a page, not an empty surface",
  "start.commands": "commands return real answers about this computer and the bundled model",
  "start.second-copy": "a second copy only shows a message and leaves the first alone",
  "lock.enters": "the exam window engages",
  "lock.covers-screen": "the exam window covers the whole screen and stays on top",
  "lock.settings": "Task Manager, game capture and touchpad gestures are switched off",
  "lock.keyboard": "Windows calls the keyboard hook, and a key the app rejects goes no further",
  "lock.copies":
    "a copy made in the exam is recorded as the exam's own, and one of another program is not",
  "lock.pointer":
    "during the exam the pointer moves, clicks, right clicks, selects text and scrolls in small steps",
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
    const shippedRuns = await checks.run("shipped.starts", () => launchScreen(shipped, api, began));
    // A closed port proves nothing about an app whose page never ran.
    if (shippedRuns) await checks.run("shipped.no-remote-control", refusesRemoteControl);
    await checks.run("shipped.closes", async () => {
      await closeApp(shipped);
      expect(shipped.exitCode === 0, `exit ${shipped.exitCode}`);
    });

    // Part two: the test program, where the installer put the shipped one.
    await stopAll();
    copyFileSync(testProgram, INSTALLED_PROGRAM);
    let app = await startApp();
    let page;
    const connected = await checks.run("start.sign-in", async () => {
      page = await app.page();
      await until("the sign-in screen", () =>
        page.evaluate("location.pathname.startsWith('/login')")
      );
      return until("its text", () => page.evaluate("document.body.innerText.trim().slice(0, 200)"));
    });
    if (!connected) return;
    await checks.run("start.painted", () =>
      until("the window shows a page", async () => {
        const picture = await page.screenshot();
        writeFileSync(inArtefacts("sign-in.png"), picture);
        const colours = countColours(picture);
        return colours >= PAINTED_COLOURS && `${colours} colours`;
      })
    );
    await checks.run("start.commands", async () => {
      const system = await page.invoke("get_platform");
      expect(system.os === "windows" && system.arch === "x86_64", JSON.stringify(system));
      expect((await page.invoke("count_monitors")) >= 1, "no display found");
      const model = await page.invoke("verify_face_model_assets");
      expect(model.ok, JSON.stringify(model));
      return system;
    });
    await checks.run("start.second-copy", async () => {
      const second = startSecondCopy();
      const dialog = await until("the second copy's message", async () => {
        const { windows } = await desktopState(second.pid);
        return windows.find(({ className }) => className === "#32770");
      });
      const { windows } = await desktopState(second.pid);
      await killApp(second);
      expect(windows.length === 1, `it opened more than a message: ${JSON.stringify(windows)}`);
      expect(alive(app.pid), "the first copy is gone");
      return dialog;
    });

    const { window: unlockedWindow } = await windowOf(app.pid);
    const hookCalls = async () =>
      (await page.invoke("get_windows_hook_diagnostics")).callback_count;
    const lock = async () => {
      expect(await page.invoke("lock_desktop"), "the app reports no lockdown");
      expect(await page.invoke("is_lockdown_engaged"), "the lockdown is not engaged");
    };

    /** Move, click, right click, drag and scroll, as Windows makes them and the page sees them. */
    const pointerWorks = async () => {
      await page.evaluate(POINTER_TARGET);
      const { window } = await windowOf(app.pid);
      return usePointer({
        target: (action) => page.evaluate(`pointerTarget.${action}()`),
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
      const hook = await page.invoke("get_windows_hook_diagnostics");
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
        (await page.invoke("get_proctoring_log")).filter(({ payload }) => payload?.format);
      const recorded = async (what, copy) => {
        const already = (await copies()).length;
        await copy();
        return until(what, async () => (await copies())[already]?.payload);
      };
      const own = await recorded("the page's copy", () => page.copy("copied in the exam"));
      expect(own.owner_is_exam && own.severity === "info", JSON.stringify(own));
      const other = await recorded("the other program's copy", () =>
        run("clip", [], { input: "x" })
      );
      expect(!other.owner_is_exam && other.severity !== "info", JSON.stringify(other));
      return { own, other };
    });

    await checks.run("unlock.leaves", async () => {
      await page.invoke("unlock_desktop");
      expect(!(await page.invoke("is_lockdown_engaged")), "the lockdown is still engaged");
      return until("the window has its old size", async () => {
        const { window } = await windowOf(app.pid);
        const same = ["width", "height"].every((side) => window[side] === unlockedWindow[side]);
        return same && !window.topmost && window;
      });
    });
    await checks.run("unlock.settings", () => settingsAre(before.settings));
    await checks.run("unlock.keyboard", async () => {
      await until("the hook is removed", async () => {
        const { status } = await page.invoke("get_windows_hook_diagnostics");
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
      app = await startApp();
      page = await app.page();
      await settingsAre(before.settings);
      const left = await page.invoke("get_lockdown_restore_status");
      expect(!left.pending, JSON.stringify(left));
      await lock();
    });
    await checks.run("crash.pointer", pointerWorks);
    await checks.run("exit.while-locked", async () => {
      expect(await page.invoke("is_lockdown_engaged"), "there is no lockdown to leave");
      await closeApp(app);
      return settingsAre(before.settings);
    });
    await checks.run("exit.clean", async () => {
      app = await startApp();
      await app.page();
      await closeApp(app);
      expect(app.exitCode === 0, `exit ${app.exitCode}`);
    });
    // Last, in a copy of its own: an open menu takes the next click and key.
    await checks.run("menu.only-editing", async () => {
      app = await startApp();
      page = await app.page();
      const field = await until("a text field", () =>
        page.evaluate(`(() => {
          const box = document.querySelector("input")?.getBoundingClientRect();
          return box?.width && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`)
      );
      const without = await webViewWindows();
      await page.rightClick(5, 5);
      await sleep(2_000);
      const onPage = await webViewWindows();
      expect(onPage.length === without.length, `a menu on the page: ${JSON.stringify(onPage)}`);
      await page.rightClick(field.x, field.y);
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
