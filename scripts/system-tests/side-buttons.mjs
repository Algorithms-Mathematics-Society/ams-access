/**
 * The buttons on the side of a mouse, back and forward, pressed through the system while
 * the computer is locked: the exam stays on the screen and the lock stays on.
 *
 *   node scripts/system-tests/side-buttons.mjs <installer> <test program>
 *
 * On Windows <setup.exe> and <test program.exe>, on macOS <shipped>.dmg and <test build>.app,
 * as for windows/app.mjs and macos/app.mjs. The files of any build will do.
 *
 * Part one is the app as it ships, with the exam server of the Linux lab in place of the
 * live one: a candidate signs in, goes through setup and enters the exam, so its history
 * is the real one. Part two is the test program, whose page says which button arrived. It
 * has nothing behind it in its history, so it alone would show nothing.
 *
 * It installs software, changes the hosts file and covers the screen: only for a
 * throwaway machine.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { replaceLiveApi } from "./lib/live-host.mjs";
import { openProbeChannel } from "./lib/probe-channel.mjs";
import { expect, sleep, until } from "./lib/process.mjs";
import { runSuite } from "./lib/suite.mjs";
import {
  describe,
  goThroughSetup,
  headings,
  IN_ROOM,
  paperIsOpen,
  screenOf,
  shows,
  signIn,
  WAITING,
} from "./room/candidate.mjs";
import { PERMITTED, startExamServer } from "./room/exam-server.mjs";

const PLAN = {
  "room.entered": "the app as it ships takes a candidate through setup into the exam",
  "room.locked": "the system itself says that the computer is locked then",
  "room.forward.page": "after the forward button the exam is still on the screen",
  "room.forward.lock": "after the forward button the computer is still locked",
  "room.back.page": "after the back button the exam is still on the screen",
  "room.back.lock": "after the back button the computer is still locked",
  "room.again.page": "the same after six more presses of both",
  "room.again.lock": "the computer is still locked after them",
  "room.goes-on": "the exam still answers: another problem opens",
  "room.submission.arrives":
    "presses while two submissions wait for their answer: the exam shows both results",
  "room.submission.once":
    "the exam server has each of the two once, and no request of the app was cut",
  "waiting.entered": "setup is done before the start, and the app waits for it",
  "waiting.locked": "the system itself says that the computer is locked then",
  "waiting.back.page": "after the back button the app still waits for the start",
  "waiting.back.lock": "after the back button the computer is still locked",
  "program.arrives":
    "both presses reach the page of the test program during a lockdown, or the app holds them back from it",
  "program.stays": "and nothing else happens there: the same page, and the computer locked",
};
// All parts, or for repeats only those named, as in "waiting,program".
const parts = (process.env.SIDE_BUTTONS_PARTS || "room,waiting,program").split(",");
for (const id of Object.keys(PLAN)) if (!parts.includes(id.split(".")[0])) delete PLAN[id];
const idsOf = (group) => Object.keys(PLAN).filter((id) => id.startsWith(`${group}.`));

const [installer, testProgram] = process.argv.slice(2);
const system = await import(
  process.platform === "win32" ? "./windows/side-buttons.mjs" : "./macos/side-buttons.mjs"
);

await runSuite({
  suite: "side-buttons",
  plan: PLAN,
  timeoutMs: 20 * 60_000,
  async body({ checks, artefacts, attempt, defer }) {
    expect(["win32", "darwin"].includes(process.platform), "this test needs Windows or macOS");
    expect(installer && testProgram, "usage: side-buttons.mjs <installer> <test program>");
    let photographs = 0;
    // Windows leaves the exam window out of every picture, as the app asks it to. What was
    // on the screen is in the screen-*.json files.
    const photograph = (name) =>
      system
        .photograph(path.join(artefacts, `${String(++photographs).padStart(2, "0")}-${name}.png`))
        .catch(({ message }) => console.log(`no picture ${name}: ${message}`));
    defer("stop every copy of the app", system.stopAll);
    defer("photograph the screen", () => photograph("at-the-end"));
    checks.onFailure = (id) => photograph(`failed-${id}`);

    await system.prepare();
    let server;
    const api = await replaceLiveApi({
      defer,
      serve: async (options) => (server = await startExamServer(options)),
    });
    expect(!api.trust?.problem, `the exam server is not trusted: ${api.trust?.problem}`);
    defer("keep what the exam server saw", async () =>
      writeFileSync(path.join(artefacts, "exam-server.json"), JSON.stringify(await server.order(), null, 1))
    );

    const keepScreen = (name, seen) =>
      writeFileSync(path.join(artefacts, `screen-${name}.json`), JSON.stringify(seen, null, 1));
    const isLocked = async (app) => {
      const state = await system.lockState(app);
      expect(Object.values(state).every(Boolean), `not locked: ${JSON.stringify(state)}`);
      return state;
    };
    /** Below the middle and left of it: a question of the system stands in the middle. */
    const placeIn = async (app) => {
      const { x, y, width, height } = await system.windowOf(app);
      const place = { x: Math.round(x + width * 0.3), y: Math.round(y + height * 0.8) };
      if (system.windowAt) {
        const top = await system.windowAt(place);
        expect(top?.pid === app.pid, `the press would go to another window: ${JSON.stringify(top)}`);
      }
      return place;
    };
    /**
     * Presses buttons, waits until the app has done whatever it does then, and checks the
     * page and the lock apart. Returns whether the page stayed.
     */
    const pressSide = async ({ app, buttons, group, stays }) => {
      const place = await placeIn(app);
      for (const button of buttons) {
        await system.pointer(button, place);
        await sleep(1_000);
      }
      await sleep(8_000);
      await photograph(group);
      const seen = await system.look(app);
      keepScreen(group, seen);
      const { events } = await server.order();
      writeFileSync(path.join(artefacts, `events-${group}.json`), JSON.stringify(events, null, 1));
      const stayed = await checks.run(`${group}.page`, () => {
        expect(stays(seen), `on the screen now: ${describe(seen)}`);
        return { address: seen.address, headings: headings(seen) };
      });
      await checks.run(`${group}.lock`, () => isLocked(app));
      return stayed;
    };
    const lookAtFailure = async (app, error) => {
      keepScreen(`failed-${++photographs}`, await system.look(app).catch(({ message }) => message));
      throw error;
    };
    /** Starts the app and takes it into the exam, or to the wait before it. */
    const candidate = async ({ startsInMinutes, stopAt }) => {
      await system.stopAll();
      await server.order({
        reset: true,
        waived_checks: PERMITTED,
        started_hours_ago: -startsInMinutes / 60,
      });
      const app = await system.start();
      const screen = screenOf(system, app);
      const enter = async () => {
        await until("the app's window", () => system.windowOf(app), { timeoutMs: 45_000 });
        await signIn(screen);
        await photograph("home");
        return goThroughSetup(screen, { stopAt });
      };
      const way = await enter().catch((error) => lookAtFailure(app, error));
      return { app, screen, way };
    };

    await system.install(installer);

    /** Submits both problems, the open one first, and presses while the answers are late. */
    const submissions = async ({ app, screen }) => {
      const LATE_SECONDS = 12;
      const place = await placeIn(app);
      const sent = [];
      const byName = (seen, pattern) =>
        seen.elements.find(({ role, name, enabled }) => role === "button" && enabled && pattern.test(name));
      const pressNamed = async (pattern) =>
        screen.press(await until(`the button ${pattern}`, async () => byName(await screen.look(), pattern)));
      const answers = async () => (await server.order()).answers;
      const isSubmission = ({ path: to }) => to.endsWith("/submissions");
      await checks.run("room.submission.arrives", async () => {
        await server.order({ slow: LATE_SECONDS });
        for (const problem of ["Balanced Brackets", "Add Two Numbers"]) {
          if (sent.length > 0) await pressNamed(new RegExp(problem));
          const before = (await answers()).filter(isSubmission).length;
          await pressNamed(/^Submit .* for scoring$/);
          await until("the submission is sent", async () =>
            (await answers()).filter(isSubmission)[before]
          );
          const during = [];
          for (const button of ["back", "forward", "back"]) {
            await system.pointer(button, place);
            const waiting = (await answers()).filter(({ answered, cut }) => !answered && !cut);
            during.push(waiting.map(({ method, path: to }) => `${method} ${to.split("/").pop()}`));
          }
          expect(
            during.every((ways) => ways.some((way) => way === "POST submissions")),
            `the answer came before the presses were over: ${JSON.stringify(during)}`
          );
          sent.push({ problem, during });
          await until(
            `the result of ${problem}`,
            async () => byName(await screen.look(), new RegExp(`${problem}.*Accepted submission`)),
            { timeoutMs: 40_000, everyMs: 1_000 }
          );
        }
        return sent;
      });
      await photograph("submissions");
      keepScreen("submissions", await screen.look());
      await checks.run("room.submission.once", async () => {
        const { answers: all, submissions: judged } = await server.order({ slow: 0 });
        writeFileSync(path.join(artefacts, "answers.json"), JSON.stringify(all, null, 1));
        const problems = Object.values(judged)
          .flat()
          .map(({ problem_label: label }) => label);
        const cut = all.filter((one) => one.cut);
        expect(cut.length === 0, `cut: ${JSON.stringify(cut)}`);
        expect(problems.toSorted().join() === "A,B", `judged: ${JSON.stringify(problems)}`);
        expect(all.filter(isSubmission).length === 2, "a submission was sent again");
        return { judged: problems, answered: all.length, cut: 0 };
      });
    };

    const room = async () => {
      let app;
      let screen;
      const entered = await checks.run("room.entered", async () => {
        const found = await candidate({ startsInMinutes: -5 });
        ({ app, screen } = found);
        await paperIsOpen(screen);
        await photograph("room");
        return found.way.join(", ");
      });
      if (!entered) return checks.block(idsOf("room"), "the exam was not reached");
      await checks.run("room.locked", () => isLocked(app));
      const stays = (seen) => IN_ROOM.test(seen.address) && shows(seen, "Statement of problem A");
      const left = "the exam had been left before";
      // There is nowhere to go forward to at first. After "back" there may be.
      for (const [group, buttons] of [
        ["room.forward", ["forward"]],
        ["room.back", ["back"]],
        ["room.again", ["back", "forward", "back", "back", "forward", "back"]],
      ])
        if (!(await pressSide({ app, buttons, group, stays }))) return checks.block(idsOf("room"), left);
      await checks.run("room.goes-on", async () => {
        const seen = await screen.look();
        const other = seen.elements.find(
          ({ role, name }) => role === "button" && name?.includes("Balanced Brackets")
        );
        expect(other, `no button for the other problem: ${describe(seen)}`);
        await screen.press(other);
        return until("the other problem", async () =>
          shows(await screen.look(), "Statement of problem B")
        );
      });
      await submissions({ app, screen });
    };
    if (parts.includes("room")) await attempt("the exam room", room, idsOf("room"));

    const waiting = async () => {
      let app;
      const entered = await checks.run("waiting.entered", async () => {
        const found = await candidate({ startsInMinutes: 12, stopAt: WAITING });
        app = found.app;
        return found.way.join(", ");
      });
      if (!entered) return checks.block(idsOf("waiting"), "the wait was not reached");
      await checks.run("waiting.locked", () => isLocked(app));
      const stays = (seen) => shows(seen, WAITING);
      await pressSide({ app, buttons: ["back"], group: "waiting.back", stays });
    };
    if (parts.includes("waiting"))
      await attempt("the wait before the start", waiting, idsOf("waiting"));

    const program = async () => {
      await system.stopAll();
      const channel = await openProbeChannel();
      defer("close the channel to the test program", channel.close);
      defer("keep what went over the channel", () =>
        writeFileSync(path.join(artefacts, "channel.json"), JSON.stringify(channel.notes(), null, 1))
      );
      const app = await system.startTest(testProgram);
      // The page itself writes what it does last, and why it lost the channel.
      const whenSilent = async (error) => {
        keepScreen("silent", await system.look(app).catch(({ message }) => message));
        const later = await channel.lastPress(20_000).catch(({ message }) => message);
        throw new Error(
          `${error.message}; asked once more: ${JSON.stringify(later)}, ${channel.pageCount()} pages`
        );
      };
      await channel.nextPage(0);
      expect(await channel.invoke("lock_desktop"), "the app reports no lockdown");
      await sleep(3_000); // The window takes a moment to cover the screen.
      const place = await placeIn(app);
      await checks.run("program.arrives", async () => {
        const got = {};
        const lastButton = async () => (await channel.lastPress().catch(whenSilent))?.button;
        for (const [button, number] of [
          ["back", 3],
          ["forward", 4],
        ]) {
          // The page sees an ordinary click at this place. So if it then sees no side button,
          // the app has held that one back, and it has not gone elsewhere.
          await system.pointer("click", place);
          await until("the page gets a click", async () => (await lastButton()) === 0);
          await system.pointer(button, place);
          await sleep(1_000);
          const seen = await lastButton();
          expect([number, 0].includes(seen), `the last press is ${seen}`);
          got[button] = seen || "held back by the app";
        }
        // For repeats: ask on for so many seconds, to see whether a question gets lost.
        got.asked = 0;
        const end = Date.now() + 1_000 * Number(process.env.SIDE_BUTTONS_ASK_ON ?? 0);
        for (; Date.now() < end; await sleep(250)) {
          await lastButton();
          got.asked += 1;
        }
        return got;
      });
      await checks.run("program.stays", async () => {
        await sleep(3_000);
        expect(channel.pageCount() === 1, `the page was loaded ${channel.pageCount()} times`);
        expect(await channel.invoke("is_lockdown_engaged"), "the app says that it is not locked");
        return isLocked(app);
      });
    };
    if (parts.includes("program")) await attempt("the test program", program, idsOf("program"));
  },
});
