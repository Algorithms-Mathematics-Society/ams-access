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
import { homedir } from "node:os";
import path from "node:path";
import { nameLeadsHere, replaceLiveApi } from "../lib/live-host.mjs";
import { countColours } from "../lib/png.mjs";
import { usePointer } from "../lib/pointer-checks.mjs";
import { openProbeChannel } from "../lib/probe-channel.mjs";
import { alive, expect, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";
import { keepCrashReports, keepLogs, keepMoment } from "./evidence.mjs";
import { optionsMissing, takeTheFront } from "./front.mjs";
import {
  covers,
  crashReports,
  hasEnded,
  installApp,
  installFromDiskImage,
  largestWindow,
  photographScreen,
  photographWindow,
  pointer,
  prepareOverlay,
  preparePointer,
  prepareRival,
  prepareScreenState,
  runningApp,
  screenState,
  startApp,
  startOverlay,
  startRival,
  typeLetter,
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
  "lock.pointer":
    "during the exam the pointer moves, clicks, right clicks, selects text and scrolls in small steps",
  "lock.back-in-front":
    "when an ordinary app starts, is opened again or clicked, the exam has the front back within a second each time, Dock and switching are off again, and every leaving is recorded",
  "lock.back-with-keys": "after that a letter goes to the exam and not to the other app",
  "lock.back-from-full-screen":
    "the exam is to be seen again, with Dock and switching off, each time an app in full screen takes the front",
  "lock.no-idle-quit": "the quit button for signed-out screens is refused during a lockdown",
  "lock.overlay-noticed":
    "a window of an unknown program in front of the exam is recorded once, and nothing else happens",
  "lock.overlay-false-name": "a program that borrows an id of Apple is recorded as that",
  "lock.program-in-front": "a program from the list that lies on top of the exam is named as that",
  "lock.overlay-honest": "the window of an input method and those of macOS itself are not recorded",
  "unlock.leaves": "the window, the watchdog and the sleep guard go back to normal",
  "unlock.pointer": "the pointer does all of that after the exam too",
  "setup.typing": "a letter reaches the page in the full screen of setup without a click before",
  "setup.pointer": "in the full screen of setup, which the page asks for itself, it does too",
  "crash.cleans-up": "after a kill during a lockdown nothing of the app keeps running",
  "crash.restarts": "the next start finds nothing left to restore and can lock again",
  "crash.pointer": "after a crash the pointer does all of that in the next lockdown",
  "relaunch.one-new-copy": "the app opens itself again: one copy runs, it is new and in front",
  "relaunch.back-in-front":
    "the exam comes back in front of an ordinary app also when macOS itself opened the exam app",
  "quit.clean": "quit ends the app with exit code 0 and leaves no process",
  "all.no-crash-report": "macOS wrote no crash report for any of this",
};
const NO_POINTER = "Only a person or the runner image can allow a program to make pointer input.";
const ALLOWED_SKIPS = {
  "lock.pointer": NO_POINTER,
  "lock.back-with-keys": NO_POINTER,
  "unlock.pointer": NO_POINTER,
  "setup.typing": NO_POINTER,
  "setup.pointer": NO_POINTER,
  "crash.pointer": NO_POINTER,
  "lock.keyboard":
    "The keyboard filter needs the Accessibility permission, which only a person or the runner image can grant.",
};

const idsOf = (...groups) =>
  Object.keys(PLAN).filter((id) => groups.some((group) => id.startsWith(`${group}.`)));
const WAY_BACK = idsOf("lock").filter((id) => id.startsWith("lock.back-"));
/** The checks that need the engaged exam window, and all that need the test build's page. */
const EXAM_WINDOW = idsOf("lock", "unlock", "setup").filter((id) => id !== "lock.enters");
const TEST_APP = idsOf("probe", "lock", "unlock", "setup", "crash", "relaunch", "quit").filter(
  (id) => id !== "probe.page"
);

const [diskImage, testBuild] = process.argv.slice(2);

await runSuite({
  suite: "macos-app",
  plan: PLAN,
  allowedSkips: ALLOWED_SKIPS,
  timeoutMs: 16 * 60_000,
  async body({ checks, artefacts, attempt, defer }) {
    expect(process.platform === "darwin", "this test needs macOS");
    expect(diskImage && testBuild, "usage: app.mjs <shipped>.dmg <test build>.app");
    const began = Date.now();
    const picture = (name) => path.join(artefacts, `${name}.png`);
    const started = [];
    const start = () => {
      const app = startApp();
      started.push(app);
      return app;
    };
    const stopAll = async () => {
      const { main, helpers } = await runningApp();
      for (const { pid } of [...main, ...helpers]) if (alive(pid)) process.kill(pid, "SIGKILL");
    };
    defer("keep the logs", () => checks.report().ok || keepLogs(artefacts, began));
    defer("keep the crash reports", () => keepCrashReports(artefacts, began));
    defer("stop every copy of the app", stopAll);
    defer("keep what the app printed", () =>
      writeFileSync(
        path.join(artefacts, "app-output.txt"),
        started.map(({ pid, exitCode, output }) => `${pid} exit ${exitCode}\n${output}`).join("\n")
      )
    );
    checks.onFailure = (id) => keepMoment(path.join(artefacts, `failed-${id}`));

    await attempt("compile the program that lists the windows", prepareScreenState);
    const mayPoint = await attempt("compile the program that uses the pointer", preparePointer);
    await attempt("compile the program that shows a window", prepareOverlay);
    await attempt("compile the app that takes the front", prepareRival);
    const api = await attempt("replace the exam server", () =>
      replaceLiveApi({ version: workspaceVersion(), defer })
    );
    defer("photograph the screen", () => photographScreen(picture("at-the-end")));
    const windowOf = ({ pid }) => {
      const look = async () => {
        expect(alive(pid), `process ${pid} has ended`);
        return largestWindow(await screenState(), pid);
      };
      return until("the app's window", look, { timeoutMs: 45_000, everyMs: 1_000 });
    };

    // Part one: the app as it ships.
    const shippedApp = async () => {
      // Whatever else is missing, the app must not get to the live server.
      await nameLeadsHere();
      await installFromDiskImage(diskImage);
      const shipped = start();
      await checks.run("shipped.window", async () => {
        const window = await windowOf(shipped);
        expect(window.width >= 800 && window.height >= 600, JSON.stringify(window));
        return window;
      });
      await checks.run("shipped.page", () => pageAsksForVersion(api));
      await checks.run("shipped.painted", async () =>
        paintedWindow(await windowOf(shipped), picture("launch-screen"))
      );
      await checks.run("shipped.quits", async () => {
        expect(alive(shipped.pid), `it had ended before, with ${shipped.exitCode}`);
        process.kill(shipped.pid, "SIGTERM");
        await hasEnded(shipped.pid);
        expect(shipped.exitCode === 0, `exit ${shipped.exitCode}`);
      });
    };
    await attempt("the app as it ships", shippedApp, idsOf("shipped"));
    await attempt("stop what is left of the app", stopAll);

    // Part two: the test build.
    const testApp = async () => {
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
      if (!connected) return checks.block(TEST_APP, "the page of the test build never connected");

      /** Every step needs a running app without a lockdown, whatever the step before did. */
      const readyApp = async () => {
        const { main } = await runningApp();
        if (main.length === 0) {
          const pages = channel.pageCount();
          app = start();
          await channel.nextPage(pages);
        } else if (!main.some(({ pid }) => pid === app.pid)) app = main[0];
        if (await channel.invoke("is_lockdown_engaged")) await channel.invoke("unlock_desktop");
      };
      const lock = async () => {
        const engaged = await channel.invoke("lock_desktop");
        if (!engaged) {
          const log = await channel.invoke("get_proctoring_log").catch(() => []);
          throw new Error(`the app reports no lockdown: ${JSON.stringify(log.slice(-3))}`);
        }
        expect(await channel.invoke("is_lockdown_engaged"), "the lockdown is not engaged");
      };
      /** Move, click, right click, drag and scroll, as macOS makes them and the page sees them. */
      const checkPointer = async (id) => {
        if (mayPoint === false) return checks.skip(id, "CGPreflightPostEventAccess is false");
        await checks.run(id, async () => {
          // The app gives the page its pointer back within a tenth of a second.
          await sleep(500);
          const window = await windowOf(app);
          return usePointer({
            target: channel.pointerTarget,
            pointer,
            inside: {
              x: Math.round(window.x + window.width / 2),
              y: Math.round(window.y + window.height / 2),
            },
            // Core Graphics counts in points, and so do the pixels of a page.
            screenPixels: () => 1,
          });
        });
      };
      const guards = async (pid) => {
        const { helpers, all } = await runningApp();
        const sleepGuard = all.filter(({ command }) =>
          command.startsWith(`/usr/bin/caffeinate -d -i -w ${pid}`)
        );
        return { watchdog: helpers.length, sleepGuard: sleepGuard.length };
      };

      await checks.run("probe.commands", async () => {
        const system = await channel.invoke("get_platform");
        expect(system.os === "macos" && system.arch === expectedArch(), JSON.stringify(system));
        expect((await channel.invoke("count_monitors")) >= 1, "no display found");
        const model = await channel.invoke("verify_face_model_assets");
        expect(model.ok, JSON.stringify(model));
        return system;
      });
      await checks.run("probe.second-copy", async () => {
        const pages = channel.pageCount();
        const second = start();
        try {
          await hasEnded(second.pid, 15_000);
        } finally {
          if (alive(second.pid)) process.kill(second.pid, "SIGKILL");
        }
        expect(second.exitCode === 0, `the second copy ended with ${second.exitCode}`);
        // Its last words may arrive a moment after its end.
        await until(
          "the second copy says why",
          () => {
            expect(/already running/.test(second.output), `it said: ${second.output}`);
            return true;
          },
          { timeoutMs: 2_000 }
        );
        expect(alive(app.pid), "the first copy is gone");
        expect(channel.pageCount() === pages, "the second copy opened a page");
      });

      const KINDS = ["unknown_window_over_exam", "program_with_false_name", "program_in_front"];
      const recorded = async () =>
        (await channel.invoke("get_proctoring_log")).filter(({ kind }) => KINDS.includes(kind));
      /** Show a window, wait until it is in front of the exam, and leave it for a while. */
      const inFront = async (overlay, body) => {
        try {
          await until(`the window of ${overlay.name}`, async () =>
            largestWindow(await screenState(), overlay.pid)
          );
          return await body();
        } finally {
          overlay.end();
        }
      };
      const checkWindowsInFront = async () => {
        // Nothing is recorded about programs before there is a session.
        const session = (sessionId) =>
          channel.invoke("configure_event_stream", {
            apiUrl: "https://exam.invalid",
            sessionId,
            token: "system-test",
          });
        await session("system-test");
        const aboutProgram = async (name) =>
          (await recorded()).filter(({ payload }) => payload?.program === name);
        await checks.run("lock.overlay-noticed", async () =>
          inFront(await startOverlay("AMS Test Note", "org.ams.system-test.note"), async () => {
            const look = async () => (await aboutProgram("AMS Test Note"))[0];
            const record = await until("the window is recorded", look, { timeoutMs: 30_000 });
            expect(record.kind === KINDS[0], JSON.stringify(record));
            const { severity, state, signature, over_exam, covers } = record.payload;
            const facts = [severity, state, signature, over_exam].join(" ");
            expect(facts === "info start none yes", JSON.stringify(record));
            expect(covers > 0 && covers < 20, JSON.stringify(record));
            expect(/ \[ams1 [^\[\]]*\]$/.test(record.detail), JSON.stringify(record));
            await sleep(10_000);
            expect((await aboutProgram("AMS Test Note")).length === 1, "it was recorded again");
            expect(await channel.invoke("is_lockdown_engaged"), "the exam ended");
            return record;
          })
        );
        await checks.run("lock.overlay-false-name", async () =>
          inFront(await startOverlay("AMS Test Helper", "com.apple.ams-system-test"), async () => {
            const look = async () => (await aboutProgram("AMS Test Helper"))[0];
            const record = await until("the program is recorded", look, { timeoutMs: 40_000 });
            expect(record.kind === KINDS[1], JSON.stringify(record));
            return record;
          })
        );
        await checks.run("lock.program-in-front", async () =>
          inFront(await startOverlay("Chromium", "org.chromium.Chromium"), async () => {
            const look = async () => (await aboutProgram("Chromium"))[0];
            const record = await until("the program is recorded", look, { timeoutMs: 30_000 });
            const { severity, key, place } = record.payload;
            const facts = [record.kind, severity, key, place].join(" ");
            expect(facts === `${KINDS[2]} warning chromium on_top`, JSON.stringify(record));
            return record;
          })
        );
        await checks.run("lock.overlay-honest", async () => {
          const folder = path.join(homedir(), "Library/Input Methods");
          const typing = await startOverlay(
            "AMS Test Typing",
            "org.ams.inputmethod.typing",
            folder
          );
          return inFront(typing, async () => {
            await sleep(12_000);
            // Whatever else is on this Mac's screen belongs to macOS.
            const ours = ["AMS Test Note", "AMS Test Helper", "Chromium"];
            const wrong = (await recorded()).filter(
              ({ payload }) => !ours.includes(payload?.program)
            );
            expect(wrong.length === 0, JSON.stringify(wrong));
            const { windows } = await screenState();
            return { layersOnScreen: [...new Set(windows.map(({ layer }) => layer))] };
          });
        });
        await session(null);
      };

      /** Without a hand on the pointer the other app is only opened, never clicked. */
      const clickOn = async (rival) => {
        const window = await until("the window of the other app", async () =>
          largestWindow(await screenState(), rival.pid)
        );
        const x = Math.round(window.x + window.width / 2);
        await pointer("click", { x, y: Math.round(window.y + window.height * 0.7) });
      };
      const comesBackFrom = (rival) =>
        takeTheFront(rival, app.pid, mayPoint === false ? undefined : () => clickOn(rival));
      const leavings = async () =>
        (await channel.invoke("get_proctoring_log")).filter(({ kind }) => kind === "focus_loss")
          .length;
      const checkWayBack = async () => {
        const before = await leavings();
        const rival = await startRival();
        try {
          await checks.run("lock.back-in-front", async () => {
            const back = await comesBackFrom(rival);
            const recorded = await until("every leaving is recorded", async () => {
              const count = (await leavings()) - before;
              expect(count >= back.leavings, `${count} of ${JSON.stringify(back)}`);
              return count;
            });
            expect(await channel.invoke("is_lockdown_engaged"), "the exam ended");
            return { ...back, recorded };
          });
          if (mayPoint === false) {
            checks.skip("lock.back-with-keys", "CGPreflightPostEventAccess is false");
          } else {
            await checks.run("lock.back-with-keys", async () => {
              const before = rival.changes().at(-1).keys;
              await channel.pointerTarget("show");
              await typeLetter();
              return until("the exam gets the letter", async () => {
                const { keys } = await channel.pointerTarget("seen");
                expect(keys > 0, "no letter in the exam");
                expect(rival.changes().at(-1).keys === before, "the other app got it");
                return { keys };
              }).finally(() => channel.pointerTarget("hide"));
            });
          }
        } finally {
          rival.end();
        }
        await checks.run("lock.back-from-full-screen", async () => {
          const large = await startRival({ fullScreen: true });
          try {
            const waits = [];
            for (const take of [undefined, large.show, large.show]) {
              await take?.();
              await sleep(4_000); // The way to full screen and back takes macOS a while.
              const since = Date.now();
              await until("the exam is in front and to be seen", async () => {
                const state = await screenState();
                const window = largestWindow(state, app.pid);
                const changes = large.changes();
                const seen = JSON.stringify({ state, changes: changes.slice(-20) });
                const inSight = window && covers(window, state.display);
                expect(state.frontmost === app.pid && inSight, seen);
                expect(!optionsMissing(changes.at(-1)), `not switched off again: ${seen}`);
                return true;
              });
              waits.push(Date.now() - since);
            }
            return { waits, changes: large.changes().length };
          } finally {
            large.end();
          }
        });
      };

      const examWindow = async () => {
        await readyApp();
        const accessibility = await channel.invoke("check_accessibility_permission");
        const unlocked = await attempt("the window before the lockdown", () => windowOf(app));
        if (!(await checks.run("lock.enters", lock))) {
          return checks.block(EXAM_WINDOW, "the exam window did not engage");
        }
        await checks.run("lock.covers-screen", async () => {
          const found = await until("the exam window covers the display", async () => {
            const state = await screenState();
            const window = largestWindow(state, app.pid);
            const seen = JSON.stringify({ window, display: state.display });
            expect(window && covers(window, state.display) && window.layer > 0, seen);
            return { display: state.display, window };
          });
          // The picture is for a person: its absence says nothing about the window.
          await photographWindow(found.window.id, picture("locked")).catch(({ message }) =>
            console.log(`no picture of the exam window: ${message}`)
          );
          return found;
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
        await checkPointer("lock.pointer");
        await checkWindowsInFront();
        await attempt("the way back to the exam", checkWayBack, WAY_BACK);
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
          await until("watchdog and sleep guard end", async () => {
            const { watchdog, sleepGuard } = await guards(app.pid);
            expect(watchdog === 0 && sleepGuard === 0, JSON.stringify({ watchdog, sleepGuard }));
            return true;
          });
          expect(unlocked, "the size before the lockdown is not known");
          await until("the window has its old size", async () => {
            const window = largestWindow(await screenState(), app.pid);
            const same = window?.width === unlocked.width && window.height === unlocked.height;
            expect(same, JSON.stringify({ before: unlocked, now: window }));
            return true;
          });
        });
        await checkPointer("unlock.pointer");
        const fullScreen = (value) =>
          channel.invoke("plugin:window|set_simple_fullscreen", { label: "main", value });
        await fullScreen(true);
        await sleep(1_000);
        if (mayPoint === false) {
          checks.skip("setup.typing", "CGPreflightPostEventAccess is false");
        } else {
          await checks.run("setup.typing", async () => {
            await channel.pointerTarget("show");
            await typeLetter();
            return until("the page gets the letter", async () => {
              const now = await channel.pointerTarget("seen");
              expect(now.keys > 0, JSON.stringify(now));
              return now;
            }).finally(() => channel.pointerTarget("hide"));
          });
        }
        await checkPointer("setup.pointer");
        await fullScreen(false);
      };
      await attempt("the exam window", examWindow, ["lock.enters", ...EXAM_WINDOW]);

      await checks.run("crash.cleans-up", async () => {
        await readyApp();
        await lock();
        const { pid } = app;
        process.kill(pid, "SIGKILL");
        const allEnded = async () => {
          const { main, helpers } = await runningApp();
          const left = { main, helpers, guards: await guards(pid) };
          expect(main.length + helpers.length + left.guards.sleepGuard === 0, JSON.stringify(left));
          return true;
        };
        await until("every process of the app ends", allEnded, { timeoutMs: 45_000 });
      });
      await checks.run("crash.restarts", async () => {
        // After a failed crash check the app may still be there: this is about a new start.
        await stopAll();
        await until("no copy runs", async () => (await runningApp()).main.length === 0);
        const pages = channel.pageCount();
        app = start();
        await channel.nextPage(pages);
        const left = await channel.invoke("get_lockdown_restore_status");
        expect(!left.pending, JSON.stringify(left));
        await lock();
        await channel.invoke("unlock_desktop");
      });
      await attempt(
        "the pointer after a crash",
        async () => {
          await readyApp();
          await lock();
          await checkPointer("crash.pointer");
          await channel.invoke("unlock_desktop");
        },
        ["crash.pointer"]
      );

      await checks.run("relaunch.one-new-copy", async () => {
        await readyApp();
        const pages = channel.pageCount();
        const { pid } = app;
        // The page may be gone before the answer is: only the new page counts.
        channel.invoke("relaunch_app").catch(() => {});
        await hasEnded(pid);
        await channel.nextPage(pages);
        const { main } = await runningApp();
        expect(main.length === 1 && main[0].pid !== pid, JSON.stringify(main));
        app = main[0];
        const inFront = async () => {
          const { frontmost } = await screenState();
          expect(frontmost === app.pid, `process ${frontmost} is in front, not ${app.pid}`);
          return true;
        };
        await until("the new copy is in front", inFront, { timeoutMs: 30_000, everyMs: 1_000 });
      });
      await checks.run("relaunch.back-in-front", async () => {
        await readyApp();
        await lock();
        const rival = await startRival();
        try {
          return await comesBackFrom(rival);
        } finally {
          rival.end();
          await channel.invoke("unlock_desktop");
        }
      });
      await checks.run("quit.clean", async () => {
        const quit = async ({ pid }) => {
          channel.invoke("quit_macos_when_idle").catch(() => {});
          await hasEnded(pid);
        };
        await readyApp();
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
    };
    await attempt("the test build", testApp, ["probe.page", ...TEST_APP]);

    await sleep(10_000); // ReportCrash writes its file a moment after the end.
    await checks.run("all.no-crash-report", async () => {
      const reports = crashReports(began);
      expect(reports.length === 0, reports.join(", "));
    });
  },
});

/** The page's own request: the updater in the app asks the same address, without an origin. */
async function pageAsksForVersion(api) {
  expect(api, "the exam server could not be replaced on this Mac");
  const { way, problem } = api.trust;
  const turnedAway = `${api.refusals.length} connections ended at the certificate`;
  expect(way, `this Mac does not trust the test authority: ${problem}. ${turnedAway}`);
  const request = await until(
    "the launch screen asks for the version",
    () => {
      const { requests, refusals } = api;
      const isPage = ({ path, origin }) =>
        path === "/client/version" && origin.startsWith("tauri://");
      const found = requests.find(isPage);
      expect(found, `seen: ${JSON.stringify({ requests, refusals }).slice(0, 2_000)}`);
      return found;
    },
    { timeoutMs: 45_000 }
  );
  return { ...request, authority: way };
}

async function paintedWindow(window, file) {
  return until(
    "the window shows a page",
    async () => {
      await photographWindow(window.id, file);
      // Without the title bar and the round corners, which have colours of their own.
      const page = { top: 0.1, bottom: 0.06, sides: 0.05 };
      const colours = countColours(readFileSync(file), 7, page);
      expect(colours >= PAINTED_COLOURS, `${colours} colours in ${file}`);
      return `${colours} colours`;
    },
    { timeoutMs: 30_000, everyMs: 1_000 }
  );
}

function expectedArch() {
  return { arm64: "aarch64", x64: "x86_64" }[process.arch];
}
