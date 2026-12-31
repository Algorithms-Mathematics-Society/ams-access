/**
 * The whole exam room in a browser, against a server that fails on demand.
 *
 * The rules of the room have their own tests. What they cannot show is whether
 * the room uses them: a candidate must never lose work and never get stuck,
 * whichever request fails. Every scene here enters the real page through its own
 * gate, breaks something, goes on like a candidate, and looks at the result.
 *
 * Run: serve `apps/web/out` (or start `next dev`), then
 *   PLAYWRIGHT_MODULE=<playwright> node scripts/exam-room-ui-verify.mjs http://127.0.0.1:3210
 * `--only <text>` runs the scenes whose name contains the text.
 * EXAM_ROOM_BROWSER=webkit uses the engine family of the Mac and Linux apps.
 *
 * A scene with `knownFault` shows a fault that is not fixed yet: it is expected
 * to fail with that message, and the run fails as soon as it does not, so that
 * the mark goes with the fix. Nothing here reaches a real server.
 */
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { brotliDecompressSync } from "node:zlib";
import path from "node:path";
import { ATTEMPT, CONTEST, ExamServer, SESSION, T0 } from "./exam-room-server.mjs";
import { reconnecting, TOOLBAR_NARROW, TOOLBAR_SIZES, toolbarStays } from "./toolbar-place.mjs";

const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.EXAM_ROOM_BROWSER || "chromium";
const base = new URL(process.argv[2] || "http://127.0.0.1:3210");
assert(["127.0.0.1", "localhost"].includes(base.hostname), "Local preview required");
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : "";
const out = process.env.EXAM_ROOM_EVIDENCE_DIR || path.join(tmpdir(), "ams-exam-room-ui");
await mkdir(out, { recursive: true });

const PLATFORMS = { windows: "Win32", linux: "Linux x86_64", macos: "MacIntel" };
const SETUP = new URL("../apps/web/src/app/session/onboarding/", import.meta.url);
const MINUTE = 60_000;
/** What the native side answers when the room gives the computer back. */
const UNLOCKS = {
  get_platform: { os: "linux" },
  unlock_desktop: null,
  disable_keyboard_intercept: null,
  disable_network_lockdown: null,
  get_lockdown_restore_status: { pending: false, items: [] },
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The exam room of one candidate, entered as setup hands it over.
 *
 * `camera`: true is the browser's own test camera, false is none, and "drawn"
 * is one that gives a picture only when `pass` draws it, so it can hang.
 * `desktop` holds the answers of the native side; other commands never answer.
 * `unlocks`: the computer gives everything back when the exam is left.
 */
class Room {
  constructor(page, server) {
    this.page = page;
    this.server = server;
  }

  static async create(
    browser,
    server,
    {
      platform = "linux",
      camera = true,
      monitors = 1,
      desktop = {},
      storage = {},
      unlocks = false,
    } = {}
  ) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    const room = new Room(page, server);
    room.context = context;
    room.errors = [];
    room.cameraHangs = camera !== "drawn";
    page.on("pageerror", (error) => room.errors.push(error.message));
    await page.addInitScript(
      ({ CONTEST, SESSION, ATTEMPT, platform, camera, monitors, desktop, storage }) => {
        Object.defineProperty(navigator, "platform", { value: platform });
        // How much React draws: one number for each commit, the components it ran.
        window.__drawn = [];
        const draws = (now, before) => {
          if (!now || now === before) return 0;
          // 0, 1, 11, 14, 15: components. Flag 1: it really ran.
          let n = [0, 1, 11, 14, 15].includes(now.tag) && now.flags & 1 ? 1 : 0;
          if (before && now.child === before.child) return n;
          const old = new Set();
          for (let child = before?.child; child; child = child.sibling) old.add(child);
          for (let child = now.child; child; child = child.sibling)
            if (!old.has(child))
              n += draws(child, old.has(child.alternate) ? child.alternate : null);
          return n;
        };
        window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
          supportsFiber: true,
          renderers: new Map(),
          inject: () => 1,
          onCommitFiberUnmount() {},
          onPostCommitFiberRoot() {},
          onCommitFiberRoot: (_, root) =>
            void window.__drawn.push(draws(root.current, root.current.alternate)),
        };
        // Only once: a page that loads again keeps what the room has stored.
        if (!sessionStorage.getItem("fixture")) {
          sessionStorage.setItem("fixture", "1");
          const entries = {
            ams_theme: "dark",
            ams_participant_token_v5: "fixture-not-a-real-token",
            ams_participant_token_expires_at_v5: String(Date.now() + 12 * 3600_000),
            ams_display_name: "Asha Verma",
            ams_active_session: JSON.stringify({
              id: SESSION,
              contest_id: CONTEST,
              contest_title: "Failing server fixture",
            }),
            ...storage,
          };
          for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
          sessionStorage.setItem(
            "ams_setup_entry_attempt",
            JSON.stringify({ contestId: CONTEST, id: ATTEMPT })
          );
          sessionStorage.setItem(
            "ams_completed_setup_handoff",
            JSON.stringify({ contestId: CONTEST, sessionId: SESSION, entryAttemptId: ATTEMPT })
          );
        }
        // Camera requests: how often, and whether one is there.
        window.__camera = { there: camera, asked: 0 };
        const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (wanted) => {
          if (wanted?.video) {
            window.__camera.asked += 1;
            if (!window.__camera.there)
              throw new DOMException("Could not start video source", "NotReadableError");
            if (window.__camera.there === "drawn") return drawnCamera();
          }
          return open(wanted);
        };
        const drawnCamera = () => {
          const canvas = Object.assign(document.createElement("canvas"), {
            width: 640,
            height: 480,
          });
          const context = canvas.getContext("2d");
          const stream = canvas.captureStream(0);
          window.__camera.draw = () => {
            for (let i = 0; i < 400; i++) {
              context.fillStyle = `hsl(${Math.random() * 360} 80% 50%)`;
              context.fillRect(Math.random() * 640, Math.random() * 480, 40, 40);
            }
            stream.getVideoTracks()[0].requestFrame();
          };
          window.__camera.draw();
          return stream;
        };
        const answers = {
          is_lockdown_engaged: true,
          set_escape_blocked: null,
          get_check_coverage: [],
          count_monitors: monitors,
          ...desktop,
        };
        window.__desktop = answers;
        window.__native = [];
        // What the page listens for, so that a scene can be the desktop side.
        window.__listens = {};
        const handlers = [];
        const invoke = (command, args) => {
          window.__native.push(JSON.stringify([command, args ?? null]));
          if (command === "plugin:event|listen")
            (window.__listens[args.event] ??= []).push(handlers[args.handler - 1]);
          return command in answers ? Promise.resolve(answers[command]) : new Promise(() => {});
        };
        window.__TAURI_INTERNALS__ = {
          transformCallback: (handler) => handlers.push(handler),
          invoke,
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        };
        window.__TAURI__ = {
          core: { invoke },
          event: { listen: async () => () => {} },
          // Without these commands the window stays unknown, as in the other scenes.
          ...("unlock_desktop" in desktop && {
            window: {
              availableMonitors: async () => [{}],
              getCurrentWindow: () =>
                new Proxy(
                  {},
                  {
                    get: (_, name) => async (value) => {
                      window.__native.push(JSON.stringify([`window.${String(name)}`, value]));
                      return false;
                    },
                  }
                ),
            },
          }),
        };
      },
      {
        ...{ CONTEST, SESSION, ATTEMPT, camera, monitors, storage },
        desktop: unlocks ? { ...UNLOCKS, ...desktop } : desktop,
        platform: PLATFORMS[platform],
      }
    );
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      // The detectors are not looked at here, and take most of the time.
      if (/^\/(mediapipe|models|tfjs-wasm)\//.test(url.pathname)) return route.abort();
      const at = url.pathname.indexOf("/participant/");
      if (at < 0 && url.origin === base.origin) return route.continue();
      if (at < 0) return route.abort();
      const headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "*",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      let body = null;
      try {
        body = request.postDataJSON();
      } catch {
        // A photo.
      }
      const reply = await server.answer(
        request.method(),
        url.pathname.slice(at + "/participant".length),
        body
      );
      // The page may have gone meanwhile.
      await (
        reply
          ? route.fulfill({
              status: reply.status,
              headers,
              contentType: "application/json",
              body: JSON.stringify(reply.body),
            })
          : route.abort()
      ).catch(() => {});
    });
    await page.routeWebSocket("**/*", (socket) => socket.close());
    await page.clock.install({ time: server.now });
    return room;
  }
  async enter() {
    await this.page.goto(`${base.origin}/session/contest/?contestId=${CONTEST}`);
    await this.editor.waitFor({ timeout: 30_000 });
  }

  /** Home, or setup, opens and finds the lock on: it is one that a page which ended has
   * left, so the computer is given back. */
  async givesBack(shown) {
    await this.until(() => this.gaveBack(), 10_000, `${shown} keeps a lock that was left on`);
    if (shown === "setup")
      await this.until(() => this.server.count("entry") > 0, 10_000, "setup asks for no session");
    await delay(1_000);
  }
  /** From Home into setup, and there to the first step. */
  async openSetup() {
    await this.page.goto(`${base.origin}/home/`);
    await this.givesBack("Home");
    await this.page.evaluate((CONTEST) => {
      window.__native.length = 0;
      window.next.router.push(`/session/onboarding?contestId=${CONTEST}`);
    }, CONTEST);
    await this.page.waitForURL(/onboarding/);
    await this.givesBack("setup");
    await this.page.getByRole("button", { name: "Begin setup" }).click();
    await this.pass(3_000);
    await this.page.locator("[data-onboarding-stage]").waitFor({ timeout: 5_000 });
  }
  /** Every step is done, the lock is on, and the exam has not begun. The steps need a
   * camera and a face, so the page is told that they are done. */
  async waitForTheStart() {
    await this.openSetup();
    const source = (name) => readFile(new URL(name, SETUP), "utf8");
    const names = (await source("page.tsx"))
      .split("function OnboardingPage")[1]
      .matchAll(/const \[(\w+)(?:,\s*\w+)?\]\s*=\s*useState/g);
    const steps = (await source("support.ts")).split("export const STAGES")[1].split("];")[0];
    await this.page.evaluate(
      ({ names, done }) => {
        const shown = document.querySelector("[data-onboarding-page]");
        const states = (fiber) => {
          const found = [];
          if (typeof fiber.type === "function")
            for (let hook = fiber.memoizedState; hook; hook = hook.next)
              if (hook.queue?.dispatch) found.push(hook.queue);
          return found;
        };
        let fiber = shown[Object.keys(shown).find((key) => key.startsWith("__reactFiber$"))];
        while (fiber && states(fiber).length < 10) fiber = fiber.return;
        for (const [name, value] of Object.entries(done))
          states(fiber)[names.indexOf(name)].dispatch(value);
      },
      {
        names: [...names].map(([, name]) => name),
        done: { currentStage: steps.match(/\{ id: \d+,/g).length, readyForStart: true },
      }
    );
    await this.page.getByText("Ready for the start.").waitFor({ timeout: 5_000 });
  }
  /** From setup into the room. From here on the lock is the one of this exam. */
  async enterFromSetup() {
    await this.page.goto(`${base.origin}/session/onboarding/?contestId=${CONTEST}`);
    await this.givesBack("setup");
    await this.page.evaluate(
      ({ CONTEST, SESSION, ATTEMPT }) => {
        const attempt = { contestId: CONTEST, id: ATTEMPT };
        const handoff = { contestId: CONTEST, sessionId: SESSION, entryAttemptId: ATTEMPT };
        sessionStorage.setItem("ams_setup_entry_attempt", JSON.stringify(attempt));
        sessionStorage.setItem("ams_completed_setup_handoff", JSON.stringify(handoff));
        window.__native.length = 0;
        window.next.router.push(`/session/contest?contestId=${CONTEST}`);
      },
      { CONTEST, SESSION, ATTEMPT }
    );
    await this.editor.waitFor({ timeout: 30_000 });
  }
  /** Whether the page asked the native side to unlock the computer. */
  async gaveBack() {
    return (await this.asked("unlock_desktop")).length > 0;
  }

  get editor() {
    return this.page.locator(".cm-content").first();
  }
  code() {
    return this.editor.innerText();
  }
  button(name) {
    return this.page.getByRole("button", { name, exact: true });
  }
  /** Lets time pass, in the page and on the server, with room for the requests. */
  async pass(ms, step = 5_000) {
    for (let left = ms; left > 0; left -= step) {
      if (!this.cameraHangs) await this.page.evaluate(() => window.__camera.draw?.());
      await this.page.clock.runFor(Math.min(left, step));
      this.server.now = await this.page.evaluate(() => Date.now());
      await delay(30);
    }
  }
  /** The same in one jump: whatever is due meanwhile happens once, at the end of it. */
  async jump(ms) {
    await this.page.clock.fastForward(ms);
    await this.pass(1_000);
  }
  /**
   * The page's clock follows the real one, and `pass` comes on top of it. From here
   * on only `pass` moves it. A heartbeat has just been answered and drawn, so the next
   * seconds hold only what the scene does, on a slow computer too.
   */
  async standStill() {
    await this.page.clock.pauseAt((await this.page.evaluate(() => Date.now())) + 10_000);
    const before = this.server.count("heartbeat");
    await this.until(() => this.server.count("heartbeat") > before, MINUTE, "no heartbeat");
    const drawn = () => this.page.evaluate(() => window.__drawn.length);
    for (let last = -1; last !== (last = await drawn()); ) await delay(300);
  }
  /** Lets time pass until something has happened, `ms` at the most. */
  async until(happened, ms, missing) {
    for (let left = ms; !(await happened()); left -= 1_000) {
      assert(left > 0, `${missing} (within ${ms / 1000} s)`);
      await this.pass(1_000);
    }
  }
  /** From now on the native side answers this. */
  desktop(answers) {
    return this.page.evaluate((next) => void Object.assign(window.__desktop, next), answers);
  }
  /** The desktop side reports something. */
  happens(payload, event = "lockdown-event") {
    return this.page.evaluate(
      ({ event, payload }) => {
        for (const hear of window.__listens[event] ?? []) hear({ event, id: 1, payload });
      },
      { event, payload }
    );
  }
  /** What the page asked of the native side with this command. */
  async asked(command) {
    const all = await this.page.evaluate(() => window.__native.map((entry) => JSON.parse(entry)));
    return all.filter(([name]) => name === command).map(([, args]) => args);
  }
  /** Types as a candidate does: a click into the editor and real key presses.
   * Something that lies over the editor stops the click. */
  async type(text) {
    await this.editor.click({ timeout: 2_000, position: { x: 200, y: 8 } });
    await this.page.keyboard.press("Control+Home");
    await this.page.keyboard.type(text);
    await this.page.keyboard.press("Enter");
  }
  /** Types key by key until the contest has been over for two seconds. `before` happens
   * a few seconds before the end. Gives the keys that are on the screen afterwards. */
  async typeOverTheEnd(before) {
    const left = () => this.server.endsAt - this.server.now;
    await this.pass(left() - 5_000, 1_000);
    await before?.();
    await this.type("// until the end: ");
    await this.page.keyboard.press("ArrowUp");
    await this.page.keyboard.press("End");
    let inTime = "";
    for (const key of "abcdefghijklmnopqrstuvwxyz") {
      if (left() < -2_000) break;
      if (left() > 500) inTime += key;
      await this.page.keyboard.press(key);
      await this.pass(250, 250);
    }
    const shown = async () => /until the end: (\w*)/.exec(await this.code())[1];
    const typed = await shown();
    assert(inTime.length >= 3, `only ${inTime} was typed before the end: this shows nothing`);
    assert(typed.startsWith(inTime), `typed in time: ${inTime}, on the screen: ${typed}`);
    await this.page.keyboard.type("zzz");
    assert.equal(await shown(), typed, "typing goes on after the end");
    assert(!typed.endsWith("z"), "typing did not stop at the end");
    return typed;
  }
  /** Finish contest, and yes. */
  async finish() {
    await this.page.getByRole("button", { name: "Review and finish contest" }).click();
    await this.page.getByRole("button", { name: "Finish and exit" }).click();
  }
  /** What this device keeps for a problem: the draft and the copies set aside. */
  kept(label) {
    return this.page.evaluate(
      ({ SESSION, label }) =>
        Object.entries(localStorage)
          .filter(([key]) => key.includes(SESSION) && key.endsWith(`:${label}`))
          .map(([, value]) => value)
          .join("\n"),
      { SESSION, label }
    );
  }
  /** The commits of React while this happens, and the layouts of the page. */
  async work(happens) {
    this.cdp ??= await this.context.newCDPSession(this.page);
    await this.cdp.send("Performance.enable");
    const layouts = async () =>
      (await this.cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "LayoutCount")
        .value;
    const before = await layouts();
    await this.page.evaluate(() => (window.__drawn.length = 0));
    await happens();
    return {
      commits: await this.page.evaluate(() => window.__drawn),
      layouts: (await layouts()) - before,
    };
  }
  text() {
    return this.page.evaluate(() => document.body.innerText);
  }
  picture(name) {
    return this.page.screenshot({ path: path.join(out, `${name}.png`) });
  }
}

const HOURS_OF_WORK = "// three hours of work\nint main() { return 42; }\n";
const serverWithWork = () => {
  const server = new ExamServer();
  server.drafts.A = { source: HOURS_OF_WORK, language: "cpp", client_revision: 17 };
  return server;
};
/** The work is somewhere the candidate can get it back from. */
async function workSurvives(room) {
  const places = {
    editor: (await room.code()).includes("three hours of work"),
    device: (await room.kept("A")).includes("three hours of work"),
    server: room.server.drafts.A.source.includes("three hours of work"),
  };
  assert(places.editor || places.device, `the work is gone: ${JSON.stringify(places)}`);
}

/** How an element really looks: its colour, the contrast to what is behind it,
 * whether its font gives every letter the same width, and the colours of the
 * theme to compare with. */
const look = (locator) =>
  locator.evaluate((element) => {
    const channels = (color) => {
      const [r, g, b, alpha = 1] = color.match(/[\d.]+/g).map(Number);
      return { rgb: [r, g, b], alpha };
    };
    const layers = [];
    for (let at = element; at; at = at.parentElement)
      layers.unshift(channels(getComputedStyle(at).backgroundColor));
    const behind = layers.reduce(
      (below, { rgb, alpha }) => below.map((value, i) => value * (1 - alpha) + rgb[i] * alpha),
      [255, 255, 255]
    );
    const luminance = (rgb) =>
      rgb
        .map((value) => value / 255)
        .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
        .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
    const style = getComputedStyle(element);
    const [light, dark] = [luminance(channels(style.color).rgb), luminance(behind)].sort(
      (a, b) => b - a
    );
    const theme = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      element.append(probe);
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    };
    const pen = document.createElement("canvas").getContext("2d");
    pen.font = `${style.fontSize} ${style.fontFamily}`;
    return {
      color: style.color,
      contrast: Number(((light + 0.05) / (dark + 0.05)).toFixed(2)),
      font: style.fontFamily,
      columnsLineUp: pen.measureText("iiii").width === pen.measureText("MMMM").width,
      green: theme("--color-text-green"),
      red: theme("--color-text-red"),
      yellow: theme("--color-text-yellow"),
    };
  });

/** Opens the offline reference, from the list of questions, and there a page. */
async function openReference(room, search) {
  const { page } = room;
  // The app unpacks these; a plain file server hands them out as they are.
  await page.route("**/cppref/*.br", async (route) => {
    const file = await route.fetch();
    await route.fulfill({
      contentType: "application/octet-stream",
      body: brotliDecompressSync(await file.body()),
    });
  });
  await room.button("C++ reference").click();
  const field = page.getByRole("textbox", { name: /^Search the/ });
  await field.waitFor();
  if (!search) return;
  await field.fill(search);
  await room.until(() => page.locator("[role=option]").count(), 20_000, `nothing found: ${search}`);
  await page.keyboard.press("Enter");
  const heading = page.locator(".cppref-page h1", { hasText: search.split("::").at(-1) });
  await heading.waitFor();
}

/** The notices nobody can put away: where each stands, and what it lies over. */
const noticesNow = (room, titles) =>
  room.page.evaluate((titles) => {
    const box = (element) => element.getBoundingClientRect();
    const meet = (a, b) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const seen = (element) =>
      element.checkVisibility({ visibilityProperty: true }) && box(element).width > 1;
    const lines = [...document.querySelectorAll("div, span, p")].filter(
      (one) => titles.includes(one.textContent) && !one.children.length && seen(one)
    );
    const notices = lines.map((line) => {
      const banner = line.closest(".astryx-banner");
      return { title: line.textContent, element: banner, at: box(banner) };
    });
    const others = document.querySelectorAll(
      "button, select, a[href], textarea, [role=tab], [role=status], [role=alert], h1, h2"
    );
    /** The part of it that is on the screen: the rest has scrolled out of its column. */
    const onScreen = (element) => {
      let { left, top, right, bottom } = box(element);
      for (let up = element.parentElement; up; up = up.parentElement) {
        if (getComputedStyle(up).overflowY === "visible") continue;
        const around = box(up);
        [left, top] = [Math.max(left, around.left), Math.max(top, around.top)];
        [right, bottom] = [Math.min(right, around.right), Math.min(bottom, around.bottom)];
      }
      return { left, top, right, bottom };
    };
    const { bottom, right } = box(document.documentElement);
    return notices.map(({ title, element, at }) => ({
      title,
      place: element.closest("[data-room-notices]")?.dataset.roomNotices,
      cut: at.top < 0 || at.left < 0 || at.bottom > bottom + 1 || at.right > right + 1,
      over: [...others, ...notices.map((one) => one.element)]
        .filter((other) => !other.contains(element) && !element.contains(other))
        .filter((other) => seen(other) && meet(onScreen(other), at))
        .map((other) => other.getAttribute("aria-label") || other.innerText.slice(0, 40)),
    }));
  }, titles);
/** Counts what a screen reader is given to read: texts that are new in a live region. */
const listenIn = (room) =>
  room.page.evaluate(() => {
    window.__read = [];
    const LIVE = "[role=status], [role=alert], [aria-live]";
    const watch = new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        const element = target.nodeType === 1 ? target : target.parentElement;
        const added = [...addedNodes].filter((node) => node.textContent);
        for (const node of added) {
          const own = node.nodeType === 1 ? node : null;
          const regions = own
            ? [...own.querySelectorAll(LIVE), ...(own.matches(LIVE) ? [own] : [])]
            : [];
          const region = element?.closest(LIVE);
          if (region || regions.length)
            if (!(own ?? element).closest("[aria-hidden=true]"))
              for (const _ of regions.length ? regions : [region])
                window.__read.push(node.textContent);
        }
      }
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  });

const BELL = [
  "The contest has ended. You can review your code and previous submissions, but not edit or submit new code.",
  "This computer stays locked until you press Finish contest.",
  "AMS Access finishes your session and unlocks it by itself after 10 minutes.",
];
const ONLY_HERE =
  "Code for problem A is kept on this device: the server has not confirmed a full copy. A draft is not a scored submission.";
/** The room says all of this now. */
async function says(room, ...sentences) {
  const text = await room.text();
  for (const sentence of sentences)
    assert(text.includes(sentence), `not told: "${sentence}"\n${text}`);
}
/**
 * The server has newer code from another computer, so what is typed here is kept aside
 * and offered. Drafts get lost from now on.
 */
async function offerCopy(room, text, source = HOURS_OF_WORK) {
  room.server.fail("draft", "lost");
  await room.type(text);
  for (let i = 0; i < 40 && !(await room.kept("A")).includes(text); i++) await delay(50);
  room.server.drafts.A = { source, language: "cpp", client_revision: 1_000 };
  await room.page.reload();
  await room.editor.waitFor({ timeout: 30_000 });
  await room.until(() => room.button("Restore").isVisible(), 20_000, "no kept copy is offered");
  const code = await room.code();
  assert(code.includes("three hours of work"), code);
}
/** The open question has this title and is wholly in the window. */
async function asks(room, title, picture) {
  const question = room.page.locator("dialog[open]");
  await question.getByRole("heading", { name: title }).waitFor({ timeout: 5_000 });
  // It comes in within a third of a second.
  await delay(400);
  await room.picture(picture);
  const { x, y, width, height } = await question.boundingBox();
  const window = room.page.viewportSize();
  assert(
    x >= 0 && y >= 0 && x + width <= window.width && y + height <= window.height,
    `${title} is cut off`
  );
}
/** A contest that ends in a minute. A backup is due once before that: 45 s are between two. */
const lastMinute = () => {
  const server = new ExamServer();
  server.endsAt = server.now + MINUTE;
  return server;
};

const sum = (numbers) => numbers.reduce((total, n) => total + n, 0);
/**
 * For the scenes about photos. The room takes a camera without a new picture for 5 s to
 * be hanging. The browser's own test camera sends in real time, too seldom for a clock
 * that jumps, so these scenes draw a picture for each step. One may come a step late.
 */
const STEP = 2_400;

/**
 * What one key and one quiet minute may cost: just above what they cost now. A change
 * that makes them cheaper lowers its number here, so that the gain cannot get lost.
 */
const WORK = {
  commitsPerKey: 1.5,
  componentsPerKey: 156,
  layoutsPerKey: 5,
  roomDrawsPerQuietMinute: 3,
};
/** A draw of this many components is one of the whole room (about 150 to 200; the clock alone: 7). */
const WHOLE_ROOM = 100;

const OUTPUT_KEY = `ams_contest_output_height:${CONTEST}`;
/** How high the student wants the output panel, and how that was said. */
const OUTPUT_CHOICES = {
  "never touched": {},
  "larger than a low window has room for": { stored: "55" },
  "by keys": {
    async choose(page, handle) {
      await handle.focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowDown");
    },
  },
  "by dragging": {
    async choose(page, handle) {
      const { x, y, width } = await handle.boundingBox();
      await page.mouse.move(x + width / 2, y);
      await page.mouse.down();
      for (const by of [10, 25, 40, 55, 70]) await page.mouse.move(x + width / 2, y - by);
      await page.mouse.up();
    },
  },
};

/** What the native side answers when the computer is locked and can be given back. */
const LOCKED = { is_lockdown_engaged: true, ...UNLOCKS };

/** The ways back and forward: what the window library runs for the button of a mouse on
 * Linux and macOS, a real press as on Windows, and the same without the page's own say
 * in it, which stands for a key, a gesture or a menu. */
const press = (button) => (room) =>
  room.page.evaluate((button) => {
    for (const name of ["mousedown", "mouseup"]) {
      const target = document.elementFromPoint(700, 300) ?? document.documentElement;
      const event = new MouseEvent(name, {
        ...{ view: window, button, bubbles: true, cancelable: true, composed: true },
        ...{ clientX: 700, clientY: 300 },
      });
      target.dispatchEvent(event);
      if (event.defaultPrevented || name === "mousedown") continue;
      if (button === 3) window.history.back();
      if (button === 4) window.history.forward();
    }
  }, button);
const realPress = (button) => async (room) => {
  const session = await room.context.newCDPSession(room.page);
  for (const type of ["mousePressed", "mouseReleased"])
    await session.send("Input.dispatchMouseEvent", {
      ...{ type, button, x: 700, y: 300, clickCount: 1 },
    });
  await session.detach();
};
const WAYS = {
  "the button of a mouse": press(3),
  "the other button of a mouse": press(4),
  "a key or a gesture": (room) => room.page.evaluate(() => window.history.back()),
  ...(engine === "chromium" && {
    "a real press": realPress("back"),
    "a real press forward": realPress("forward"),
    "a real press that the page does not see": async (room) => {
      await room.page.evaluate(() => {
        const { preventDefault } = Event.prototype;
        window.__heard = () => Object.assign(Event.prototype, { preventDefault });
        Event.prototype.preventDefault = function () {
          // The release is what goes back.
          if (!/up$/.test(this.type)) preventDefault.call(this);
        };
      });
      await realPress("back")(room);
      await delay(300);
      await room.page.evaluate(() => window.__heard());
    },
  }),
};

/** Goes back or forward some times. The page that shows stays, as it is, and keeps the lock. */
async function stays(room, way, shows) {
  await room.page.evaluate((shows) => {
    window.__native.length = 0;
    window.__shown = document.querySelector(shows);
  }, shows);
  const address = room.page.url();
  for (let time = 1; time <= 3; time++) {
    await way(room);
    await delay(700);
    await room.pass(2_000);
    const asked = await room.page.evaluate(() => window.__native.map((e) => JSON.parse(e)[0]));
    const unlocks = asked.filter((name) => /^(unlock|disable)_|^window\.set/.test(name));
    assert.deepEqual([...new Set(unlocks)], [], `time ${time}, now at ${room.page.url()}`);
    assert.equal(room.page.url(), address, `time ${time}`);
    assert(await room.page.evaluate(() => window.__shown?.isConnected), `time ${time}: rebuilt`);
  }
}

const SCENES = [
  ...Object.entries(WAYS).map(([name, way]) => ({
    name: `no way back: ${name}, in the room`,
    async run(open) {
      const server = serverWithWork();
      server.drafts.A.source += "// a line\n".repeat(100);
      const options = { camera: "drawn", desktop: LOCKED };
      const room = await open(server, options, "enterFromSetup");
      await room.type("// first");
      await room.type("// second");
      for (let i = 0; i < 60; i++) await room.page.keyboard.press("ArrowDown");
      await room.page.keyboard.press("ArrowRight");
      await room.pass(1_000);
      const state = () =>
        room.page.evaluate(() => ({
          caret: [getSelection().anchorNode?.textContent, getSelection().anchorOffset],
          inEditor: document.activeElement?.classList.contains("cm-content"),
          camera: [...document.querySelectorAll("video")].map(
            (video) => video.srcObject?.getVideoTracks()[0]?.readyState
          ),
          scrolled: document.querySelector(".cm-scroller").scrollTop,
          asked: window.__camera.asked,
        }));
      // On a slow computer the drawn camera can stall here, and the room starts it again.
      const live = async () => (await state()).camera.every((camera) => camera === "live");
      await room.until(live, 60_000, "the camera does not come back");
      const before = await state();
      assert(before.inEditor && before.caret[0] && before.scrolled, JSON.stringify(before));
      await stays(room, way, ".cm-content");
      assert.deepEqual(await state(), before);
      // The caret and the steps to undo are where they were.
      await room.page.keyboard.type("here");
      assert((await room.code()).includes("here"), "the caret is gone");
      await room.page.keyboard.press("Control+z");
      await room.page.keyboard.press("Control+z");
      const code = await room.code();
      assert(!code.includes("here"), "nothing to undo");
      assert(code.includes("three hours of work"));
      // It is still the room: time passes and code is kept.
      await room.type("// after");
      await room.pass(MINUTE);
      assert(room.server.drafts.A.source.includes("// after"), "no longer kept on the server");
    },
  })),
  {
    name: "no way back: in setup with the lock on",
    async run(open) {
      const room = await open(new ExamServer(), { camera: false, desktop: LOCKED }, "openSetup");
      for (const way of Object.values(WAYS)) await stays(room, way, "[data-onboarding-page]");
    },
  },
  ...Object.entries(WAYS).map(([name, way]) => ({
    name: `no way back: ${name}, while the app waits for the start`,
    async run(open) {
      const server = new ExamServer();
      server.now = T0 - 5 * MINUTE;
      const options = { camera: false, desktop: LOCKED };
      const room = await open(server, options, "waitForTheStart");
      await stays(room, way, "[data-onboarding-stage]");
      assert.match(await room.text(), /Ready for the start\./);
    },
  })),
  {
    name: "no way back: in a room that was loaded again, and in one behind another document",
    async run(open) {
      const options = { camera: "drawn", desktop: LOCKED };
      const room = await open(serverWithWork(), options, "enterFromSetup");
      await room.page.reload();
      await room.editor.waitFor({ timeout: 30_000 });
      await stays(room, WAYS["a key or a gesture"], ".cm-content");
      await room.page.goto(`${base.origin}/privacy/`);
      await room.enter();
      for (const way of Object.values(WAYS)) await stays(room, way, ".cm-content");
      await workSurvives(room);
    },
  },
  {
    name: "no way back: before the page's own code is there",
    async run(open) {
      const room = await open(new ExamServer(), { desktop: LOCKED }, "openSetup");
      await room.page.route("**/_next/static/chunks/**", (route) => route.abort());
      await room.page.goto(`${base.origin}/session/contest/?contestId=${CONTEST}`);
      assert(!(await room.page.evaluate(() => window.next?.router)), "the code is there");
      for (const way of Object.values(WAYS)) await stays(room, way, "body > *");
    },
  },
  {
    name: "no way back: in a dialog, and in what follows the end of the exam",
    async run(open) {
      const options = { camera: "drawn", desktop: LOCKED };
      const room = await open(serverWithWork(), options, "enterFromSetup");
      await room.pass(5_000);
      const press = (name) => room.page.getByRole("button", { name, exact: true }).click();
      await press("Review and finish contest");
      for (const way of Object.values(WAYS)) await stays(room, way, "#finish-review-title");
      await press("Finish and exit");
      const home = room.page.getByRole("button", { name: "Back to home", exact: true });
      await room.until(() => home.isVisible(), MINUTE, "the exam cannot be finished");
      assert(await room.gaveBack(), "finished with the lock on");
      await room.desktop({ is_lockdown_engaged: false });
      await home.click();
      await room.page.waitForURL(/\/home/, { timeout: 10_000 });
      await room.pass(5_000);
      for (const way of Object.values(WAYS)) await stays(room, way, "h1");
    },
  },
  {
    name: "no way back: the app's own ways lead where they should, one after the other",
    async run(open) {
      const server = serverWithWork();
      server.now = T0 + 3 * 60 * MINUTE - 2 * MINUTE;
      const options = { camera: "drawn", desktop: LOCKED };
      const room = await open(server, options, "enterFromSetup");
      const button = (name) => room.page.getByRole("button", { name }).first();
      const click = async (name, address) => {
        await button(name).click();
        const there = () => address.test(room.page.url());
        await room.until(there, MINUTE, `${name} does not lead to ${address}`);
        await room.pass(3_000);
        await stays(room, WAYS["a key or a gesture"], "h1");
      };
      const show = (address) =>
        room.page.evaluate((address) => window.next.router.push(address), address);
      // The time ends in the room, and ten minutes later the app finishes by itself.
      const ended = async () => /The contest has ended/.test(await room.text());
      await room.until(ended, 5 * MINUTE, "no end");
      await stays(room, WAYS["a key or a gesture"], ".cm-content");
      await room.until(() => button("Back to home").isVisible(), 12 * MINUTE, "not finished");
      assert(await room.gaveBack(), "the time is over and the lock is on");
      await room.desktop({ is_lockdown_engaged: false });
      await click("Back to home", /\/home/);
      await show(`/results?contestId=${CONTEST}`);
      await room.page.waitForURL(/\/results/);
      await click("Back to home", /\/home/);
      await show(`/session/onboarding?contestId=${CONTEST}`);
      await room.page.waitForURL(/onboarding/);
      await room.pass(3_000);
      await click(/^Exit setup/, /\/home/);
      // A room that this session does not open, and the way out of it.
      await show(`/session/contest?contestId=${CONTEST}`);
      await room.page.waitForURL(/contest\//);
      await room.pass(3_000);
      await click("Exit to contests", /\/home/);
      await room.desktop({ flush_event_stream: null, configure_event_stream: null });
      await click("Sign out", /\/login/);
    },
  },
  {
    name: "one key press costs a bounded amount of drawing",
    chromiumOnly: true,
    async run(open) {
      const room = await open(serverWithWork());
      await room.pass(6_000, 1_000);
      await room.standStill();
      await room.editor.click({ position: { x: 200, y: 8 } });
      const keys = "int value = count + 2;";
      const { commits, layouts } = await room.work(async () => {
        for (const key of keys) {
          await room.page.keyboard.press(key === " " ? "Space" : key);
          await room.page.clock.runFor(100);
        }
      });
      const per = (n) => Number((n / keys.length).toFixed(2));
      const cost = {
        commits: per(commits.length),
        components: per(sum(commits)),
        layouts: per(layouts),
      };
      console.log("       per key:", JSON.stringify(cost));
      assert((await room.code()).includes(keys), "the keys did not arrive");
      // A React that reports its work in another way must not pass as a cheap one.
      assert(cost.commits >= 1 && cost.components >= 1, "the counter sees no drawing");
      assert(cost.commits <= WORK.commitsPerKey, `${cost.commits} commits per key`);
      assert(cost.components <= WORK.componentsPerKey, `${cost.components} components per key`);
      assert(cost.layouts <= WORK.layoutsPerKey, `${cost.layouts} layouts per key`);
    },
  },
  {
    name: "a quiet minute does not draw the whole room again and again",
    chromiumOnly: true,
    async run(open) {
      const room = await open(serverWithWork());
      await room.pass(20_000, 1_000);
      const { commits } = await room.work(() => room.pass(MINUTE, 1_000));
      const whole = commits.filter((components) => components >= WHOLE_ROOM).length;
      console.log(
        "       quiet minute:",
        JSON.stringify({ commits: commits.length, components: sum(commits), whole })
      );
      // The clock alone draws once a second.
      assert(commits.length >= 50, "the counter sees no drawing");
      assert(whole <= WORK.roomDrawsPerQuietMinute, `${whole} draws of the whole room in a minute`);
    },
  },
  {
    name: "drafts cannot be read on a spare computer",
    async run(open) {
      const server = serverWithWork();
      server.fail("drafts", 503);
      const room = await open(server);
      for (let i = 0; i < 3; i++) {
        await room.type(`// new line ${i}`);
        await room.pass(MINUTE);
      }
      assert(
        server.drafts.A.source.includes("three hours of work"),
        "a backup replaced a copy that this device never saw"
      );
      server.heal("drafts");
      await room.pass(MINUTE);
      await workSurvives(room);
      assert((await room.kept("A")).includes("new line 2"), "what was typed meanwhile is gone");
    },
  },
  ...["windows", "linux", "macos"].map((platform) => ({
    name: `no heartbeat for ten minutes on ${platform}`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { platform });
      await room.pass(MINUTE);
      server.fail("heartbeat", 503);
      for (let minute = 1; minute <= 10; minute++) {
        await room.pass(MINUTE);
        await room.type(`// minute ${minute}`);
      }
      const code = await room.code();
      for (let minute = 1; minute <= 10; minute++)
        assert(code.includes(`// minute ${minute}`), `minute ${minute} was not typed`);
      server.heal("heartbeat");
      await room.pass(MINUTE);
      assert(!(await room.text()).includes("Reconnecting to the exam server"));
      const native = await room.page.evaluate(() => window.__native.join("\n"));
      assert.match(
        native + JSON.stringify(server.events),
        /connection_gap/,
        "staff know nothing of the gap"
      );
    },
  })),
  {
    name: "no heartbeat, and no room for the code on this device",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.pass(MINUTE);
      await room.page.evaluate(() => {
        Storage.prototype.setItem = () => {
          throw new DOMException("full", "QuotaExceededError");
        };
      });
      await room.type("// only in the editor");
      server.fail("heartbeat", 503);
      await room.pass(5 * MINUTE);
      const dialog = room.page.locator("dialog.contest-network-dialog[open]");
      assert.equal(await dialog.count(), 1, "nobody tells the candidate to stop");
      assert.match(await dialog.innerText(), /Keep this app open and ask an invigilator/);
      server.heal("heartbeat");
      await room.pass(MINUTE);
      assert.equal(await dialog.count(), 0);
      assert((await room.code()).includes("// only in the editor"));
    },
  },
  ...[503, 401, 403, 404, "lost"].map((failure) => ({
    name: `the session cannot be read during a correction (${failure})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.type("// my work");
      await room.pass(MINUTE);
      // One failure for a refusal that means "sign in again" when it repeats.
      let refusals = failure === 401 ? 1 : Infinity;
      server.fail("session", () => (refusals-- > 0 ? failure : null));
      server.statement = "Add the THREE numbers.";
      server.statementRevision = 2;
      for (let i = 0; i < 6; i++) {
        for (let step = 0; step < 10; step++) {
          await room.pass(2_000);
          assert(await room.editor.isVisible(), `the room is gone: ${await room.text()}`);
        }
        await room.type(`// still typing ${i}`);
      }
      server.heal("session");
      await room.pass(MINUTE);
      const text = await room.text();
      assert(text.includes("Add the THREE numbers."), "the correction never arrived");
      const code = await room.code();
      assert(code.includes("// my work") && code.includes("// still typing 5"));
    },
  })),
  {
    name: "a backup is confirmed while a correction loads",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.type("// older");
      await room.pass(MINUTE);
      assert(server.drafts.A?.source.includes("// older"), "no first backup");
      // The reload goes on just before the next backup is due, and the list it
      // reads arrives just after that backup was confirmed.
      const backupAt = server.askedAt.draft;
      const untilBackup = () => 45_000 - ((server.now - backupAt) % 45_000);
      server.fail("session", async () => {
        while (untilBackup() > 6_000 || untilBackup() < 2_000) await delay(5);
        return null;
      });
      server.fail("drafts", async () => {
        const list = server.draftList();
        while (!server.drafts.A.source.includes("// newer")) await delay(5);
        return { status: 200, body: list };
      });
      server.statement = "Add the THREE numbers.";
      server.statementRevision = 2;
      // Typed while the list is on its way, if the reload reads it at all.
      const listsRead = server.count("drafts");
      for (let i = 0; i < 180 && server.count("drafts") === listsRead; i++) await room.pass(1_000);
      await room.type("// newer");
      await room.pass(MINUTE, 1_000);
      assert((await room.text()).includes("Add the THREE numbers."), "no correction");
      assert((await room.code()).includes("// newer"), "older code took the editor");
      assert(!(await room.text()).includes("Other code for this problem is kept"));
    },
  },
  {
    name: "the waivers cannot be read in the room, second screen permitted",
    async run(open) {
      const server = new ExamServer();
      server.fail("waivers", 503);
      const room = await open(server, {
        storage: {
          ams_contest_allowances: JSON.stringify({
            contestId: CONTEST,
            checks: ["external_display"],
          }),
        },
        monitors: 2,
      });
      await room.pass(3 * MINUTE);
      assert(!(await room.text()).includes("screens detected"), "held against the candidate");
      await room.type("// typing");
    },
  },
  {
    name: "permitted without a camera",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, {
        platform: "windows",
        camera: false,
        storage: {
          ams_contest_allowances: JSON.stringify({ contestId: CONTEST, checks: ["camera"] }),
        },
      });
      for (let minute = 0; minute < 3; minute++) {
        await room.pass(MINUTE);
        const text = await room.text();
        assert(!text.includes("Camera not responding"), "a warning for what staff permitted");
      }
      await room.type("// typing");
    },
  },
  {
    name: "a busy camera is free again after some minutes",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { platform: "windows", camera: false });
      await room.pass(3 * MINUTE);
      await room.page.evaluate(() => (window.__camera.there = "drawn"));
      await room.pass(MINUTE);
      assert(
        await room.page.evaluate(() => Boolean(document.querySelector("video")?.srcObject)),
        "the camera stays off"
      );
    },
  },
  // The end by the clock. The server takes nothing from that second on, so what
  // was typed after the last backup stays on this device, and the room says so.
  {
    name: "time runs out while the student types, and the server has closed the session",
    async run(open) {
      const server = lastMinute();
      const room = await open(server, { unlocks: true });
      await room.type("// typed early");
      await room.until(() => server.saves.length > 0, 50_000, "no backup before the end");
      // Pressed before the end, but on a slow way: it arrives when the contest is over.
      let arrive;
      const slow = new Promise((resolve) => (arrive = resolve));
      server.fail("submissions", ({ method }) => (method === "POST" ? slow : null));
      const typed = await room.typeOverTheEnd(() =>
        room.page.getByRole("button", { name: "Submit main.cpp for scoring" }).click()
      );
      await says(room, ...BELL);
      arrive(null);
      const refused = async () =>
        (await room.text()).includes(
          "The contest ended before your code arrived. It was not counted."
        );
      await room.until(refused, 5_000, "nobody says that the code came too late");
      const posts = server.count("submissions");
      assert.equal(server.submissions.length, 0, "the server took work after the end");
      assert(await room.page.getByLabel("Contest time expired").isVisible(), "the clock goes on");
      for (const name of ["Run main.cpp on sample tests", "Submit Failed main.cpp for scoring"])
        assert(await room.page.getByRole("button", { name }).isDisabled(), `${name} still works`);
      assert((await room.kept("A")).includes(typed), "the last keys are not on this device");

      // One backup is refused, and that is the last one.
      await room.pass(2 * MINUTE);
      const [first, late, ...more] = server.saves;
      assert(first.taken && first.source.includes("// typed early"), "the early work is not there");
      assert(late && !late.taken && late.source.includes(typed), "the last keys were not sent");
      assert.deepEqual(more, [], "a refused backup is sent again");
      assert.equal(server.count("finish"), 0, "finished without being asked");
      assert.equal(server.count("submissions"), posts, "a refused submission is sent again");
      assert.deepEqual(await room.asked("unlock_desktop"), [], "unlocked before the finish");

      // What ams-api does with sessions nobody finished, some minutes after the end.
      server.sessionStatus = "abandoned";
      await room.finish();
      const closed = async () =>
        (await room.text()).includes("Your session closed with the contest");
      await room.until(closed, 20_000, "the finish leads nowhere");
      await says(room, "Everything you submitted before the end is recorded and safe.", ONLY_HERE);
      await room.picture("closed-with-the-contest");
      assert.equal(server.count("finish"), 1, "asked to finish more than once");
      assert.equal(server.saves.length, 2, "a refused backup is sent again");
      assert((await room.kept("A")).includes(typed), "the last keys are gone from this device");
      assert.equal((await room.asked("unlock_desktop")).length, 1, "the computer stays locked");
    },
  },
  {
    name: "time runs out with a submission on its way and no verdict, and nobody at the computer",
    async run(open) {
      const server = lastMinute();
      server.verdictsOut = true;
      const room = await open(server, { unlocks: true });
      await room.type("// my last words");
      await room.until(() => server.saves.length > 0, 50_000, "no backup before the end");
      await room.pass(server.endsAt - server.now - 3_000, 1_000);
      // The server takes the code in time, and its answer comes after the end.
      let answer;
      const held = new Promise((resolve) => (answer = resolve));
      server.fail("submissions", async ({ method, body }) => {
        if (method !== "POST") return null;
        const row = server.submit(body);
        await held;
        return { status: 200, body: row };
      });
      await room.page.getByRole("button", { name: "Submit main.cpp for scoring" }).click();
      await room.pass(6_000, 1_000);
      await says(room, ...BELL);
      answer();
      const judging = room.page.getByRole("button", { name: "Judging… main.cpp for scoring" });
      await room.until(() => judging.isVisible(), 20_000, "nothing says that the code arrived");

      const receipt = async () => (await room.text()).includes("Session finish confirmed");
      await room.jump(server.endsAt + 9.7 * MINUTE - server.now);
      assert.equal(server.count("finish"), 0, "finished before the ten minutes are over");
      assert(await room.editor.isVisible(), "the code cannot be looked at any more");
      await room.until(receipt, 40_000, "the computer stays locked while a verdict is out");
      await says(room, "Your latest code for problem A is saved on the server.");
      await room.picture("finished-by-itself");
      assert.equal(server.sessionStatus, "submitted");
      assert.equal((await room.asked("unlock_desktop")).length, 1, "the computer stays locked");
      await room.pass(MINUTE);
      assert.equal(server.count("finish"), 1, "asked to finish more than once");
      assert.equal(server.submissions.length, 1, "the submission is there twice");
      assert.deepEqual(
        server.saves.map(({ taken, source }) => [taken, source.includes("// my last words")]),
        [[true, true]],
        "the last words did not reach the server exactly once"
      );
    },
  },
  {
    name: "time runs out without a connection",
    async run(open) {
      const server = lastMinute();
      const room = await open(server, { unlocks: true });
      await room.pass(5_000, 1_000);
      const LOST = ["heartbeat", "events", "draft", "drafts", "submissions", "photo", "finish"];
      for (const name of LOST) server.fail(name, "lost");
      await room.context.setOffline(true);
      const typed = await room.typeOverTheEnd();
      await says(room, ...BELL);
      await room.finish();
      const heading = (text) => async () => (await room.text()).includes(text);
      await room.until(
        heading("Could not confirm session finish"),
        MINUTE,
        "the finish hangs without a connection"
      );
      await says(
        room,
        "Your final draft is saved on this device, but the server has not confirmed the session finish."
      );
      assert(!(await room.text()).includes("Session finish confirmed"), "that is not true");
      await room.picture("finish-without-a-connection");
      assert((await room.kept("A")).includes(typed), "the last keys are not on this device");
      assert.equal((await room.asked("unlock_desktop")).length, 1, "the computer stays locked");
      const stored = () => room.page.evaluate(() => localStorage.getItem("ams_active_session"));
      assert(await stored(), "nothing leads back to this session after a restart");

      for (const name of LOST) server.heal(name);
      await room.context.setOffline(false);
      assert.equal(server.sessionStatus, "active", "the server knew: this shows nothing");
      await room.page.getByRole("button", { name: "Retry finish" }).click();
      await room.until(heading("Session finish confirmed"), 20_000, "the retry leads nowhere");
      await says(room, ONLY_HERE);
      assert.equal(server.sessionStatus, "submitted");
      assert((await room.kept("A")).includes(typed), "the last keys are gone from this device");
      assert(!server.saves.some(({ taken }) => taken), "the server took work after the end");
      assert.equal(await stored(), null, "Home would offer to resume a finished session");
    },
  },
  {
    // The warning about the connection stays, but it knows that the contest is over.
    name: "the connection is gone when time runs out, and nobody is told to go on",
    async run(open) {
      const server = lastMinute();
      const room = await open(server);
      for (const name of ["heartbeat", "draft", "events"]) server.fail(name, "lost");
      await room.context.setOffline(true);
      const warned = async () => (await room.text()).includes("Reconnecting to the exam server");
      await room.until(warned, 40_000, "nobody says that the connection is gone");
      await room.pass(server.endsAt + 3_000 - server.now, 1_000);
      await says(room, ...BELL);
      await room.picture("no-connection-after-the-end");
      const text = await room.text();
      assert(!text.includes("Go on writing"), "told to go on writing after the end");
      assert(text.includes("Reconnecting to the exam server"), "the warning is gone");
      await says(room, "Your finish can be confirmed once the connection is back");
    },
  },
  // What the room does by itself all the time. The rules behind each of these
  // have tests of their own; here it shows that the page still uses them.
  {
    name: "typed code is on this device at once, and there after a reload",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.type("// just typed");
      // No time passes in the page: nothing else may bring it there.
      for (let i = 0; i < 40 && !(await room.kept("A")).includes("// just typed"); i++)
        await delay(50);
      assert((await room.kept("A")).includes("// just typed"), "not saved while typing");
      assert.equal(server.count("draft"), 0, "the server has it already: this shows nothing");
      await room.page.reload();
      await room.editor.waitFor({ timeout: 30_000 });
      assert((await room.code()).includes("// just typed"), "gone after a reload");
    },
  },
  {
    // The organiser's own starter counted as the student's work.
    name: "a problem that was only opened is not called saved",
    async run(open) {
      const room = await open(new ExamServer());
      const list = room.page.getByRole("navigation", { name: "Choose a question" });
      const problem = (letter, word) =>
        list.getByRole("button", { name: new RegExp(`^${letter}\\b.* · ${word}$`) });
      await problem("B", "Not started").click();
      await problem("B", "Not started").and(list.locator("[aria-current]")).waitFor();
      await problem("A", "Not started").waitFor({ timeout: 5_000 });
      await room.type("// just typed");
      await problem("A", "Not started").click();
      await problem("B", "Saved").waitFor({ timeout: 5_000 });
    },
  },
  {
    // Under a Run the room said "Accepted", and after a lost reply the button
    // said "Submit Failed" although the server had the code.
    name: "a Run is not taken for a submission, nor a received one for a failure",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const button = (name) => room.page.getByRole("button", { name, exact: true });
      const submit = (label) => button(`${label} main.cpp for scoring`);
      const says = (text) => async () => (await room.text()).includes(text);
      await room.pass(5_000);
      await button("Run main.cpp on sample tests").click();
      await room.until(says("Samples passed. Not submitted yet."), MINUTE, "no word about the Run");
      assert(!(await room.text()).includes("Accepted"), "a Run is called accepted");
      await room.picture("run");
      assert.equal(server.submissions.length, 0);

      // The server takes the code, and its answer gets lost.
      server.fail("submissions", ({ method, body }) => {
        if (method !== "POST") return null;
        server.submit(body);
        return "lost";
      });
      await submit("Submit").click();
      await room.until(() => submit("Submit again").isVisible(), MINUTE, "no way to ask again");
      assert.equal(server.submissions.length, 1);
      assert(!(await room.text()).includes("Nothing submitted"), "the panel knows better");
      await button("Run main.cpp on sample tests").click();
      await room.until(says("A run is not a submission."), MINUTE, "no word about the Run");
      assert(!(await room.text()).includes("Not submitted yet"), "that is not known");
      await room.picture("submit-again");
      server.heal("submissions");
      await submit("Submit again").click();
      await room.until(() => submit("Submitted").isVisible(), MINUTE, "nothing says it arrived");
      assert.equal(server.submissions.length, 1, "counted twice");
      assert((await room.text()).includes("Accepted"), "the submission itself is accepted");
      await room.picture("submitted");

      // Other code has not been submitted, and a Run does not say otherwise.
      await room.type("// another idea");
      await room.until(() => submit("Submit").isVisible(), 5_000, "new code looks submitted");
      await button("Run main.cpp on sample tests").click();
      await room.until(says("Samples passed. A run is not a submission."), MINUTE, "no word");
    },
  },
  // The colours and the code font came from style names that did not exist, so
  // a passed and a failed case were both plain text.
  ...["dark", "light"].map((theme) => ({
    name: `a passed and a failed case of a Run (${theme})`,
    async run(open) {
      const server = new ExamServer();
      const test = { kind: "io", runtime_ms: 12, memory_kb: 4096 };
      server.runResult = {
        verdict: "WA",
        score: 50,
        passed_count: 1,
        total_count: 2,
        testcases: [
          { ...test, testcase_no: 1, verdict: "AC", stdout_text: "3\n" },
          {
            ...test,
            testcase_no: 2,
            verdict: "WA",
            input: "  1  10\n100 200",
            expected: " 11\n300",
            stdout_text: " 11\n301",
          },
        ],
      };
      const room = await open(server, { storage: { ams_theme: theme } });
      // High enough to see the cases and the output together.
      await room.page.setViewportSize({ width: 1366, height: 1500 });
      const seen = {};
      const coloured = async (what, locator, color) => {
        const it = (seen[what] = await look(locator));
        assert.equal(it.color, it[color], `${what} is not ${color}`);
        assert(it.contrast >= 4.5, `${what} is hard to read: ${it.contrast}`);
        return it;
      };
      const block = (label) =>
        room.page.locator("pre").and(room.page.getByText(label, { exact: true }).locator("~ pre"));
      await room.page.getByRole("button", { name: "Run main.cpp on sample tests" }).click();
      const tab = (name) => room.page.getByRole("tab", { name });
      await room.until(() => tab(/Case 2/).isVisible(), MINUTE, "no cases");

      for (const [name, sign, color] of [
        [/Case 1/, "✓", "green"],
        [/Case 2/, "✕", "red"],
      ]) {
        await tab(name).click();
        // The grey behind the open case fades in.
        await delay(300);
        for (const each of [/Case 1/, /Case 2/])
          await coloured(
            `${each.source} while ${name.source} is open`,
            tab(each),
            each.source === "Case 1" ? "green" : "red"
          );
        assert((await tab(name).innerText()).includes(sign), "only the colour tells the outcome");
        const output = await coloured(`output of ${name.source}`, block("Your output"), color);
        assert(output.columnsLineUp, `not a code font: ${output.font}`);
        for (const label of ["Input", "Expected"]) {
          const { columnsLineUp, font, contrast } = await look(block(label));
          assert(columnsLineUp, `${label} is not in a code font: ${font}`);
          assert(contrast >= 4.5, `${label} is hard to read: ${contrast}`);
        }
        await room.picture(`${name.source.replace(" ", "-").toLowerCase()}-${theme}`);
      }
      await room.type("// changed since");
      const old = room.page.getByText("Code changed since this ran.");
      await old.waitFor({ timeout: 5_000 });
      await coloured("the warning about old results", old, "yellow");
      await room.picture(`old-results-${theme}`);
      if (process.env.EXAM_ROOM_EVIDENCE_DIR)
        for (const [what, { color, contrast }] of Object.entries(seen))
          console.log(`       ${what}: ${color}, contrast ${contrast}`);
    },
  })),
  {
    name: "the connection returns",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.pass(MINUTE);
      const LOST = ["heartbeat", "events", "draft"];
      for (const name of LOST) server.fail(name, "lost");
      await room.context.setOffline(true);
      // This device cannot store the code either, for as long as that lasts.
      await room.page.evaluate((SESSION) => {
        const { setItem } = Storage.prototype;
        window.__storageFull = true;
        Storage.prototype.setItem = function (key, value) {
          if (window.__storageFull && key.includes(SESSION) && key.endsWith(":A"))
            throw new DOMException("full", "QuotaExceededError");
          return setItem.call(this, key, value);
        };
      }, SESSION);
      await room.type("// typed without a connection");
      await room.desktop({ count_monitors: 2 });
      await room.pass(4 * MINUTE);
      const told = () => server.events.some((event) => event.kind === "extra_display");
      assert(!told(), "events arrived without a connection: this shows nothing");
      // Just after the regular sending has tried in vain: its next turn is far.
      const tries = server.count("events");
      await room.until(() => server.count("events") > tries, 40_000, "events are not tried again");
      await room.page.evaluate(() => void (window.__storageFull = false));
      for (const name of LOST) server.heal(name);
      await room.context.setOffline(false);
      await room.until(told, 5_000, "events are not sent when the connection returns");
      assert(
        (await room.kept("A")).includes("// typed without a connection"),
        "the code is not saved when the connection returns"
      );
      await room.until(
        () => server.drafts.A?.source.includes("// typed without a connection"),
        MINUTE,
        "the code never reached the server"
      );
    },
  },
  // They stood above the toolbar, and Submit moved by their height just when it was pressed.
  ...[
    ["dark", TOOLBAR_SIZES, ""],
    ["light", TOOLBAR_SIZES, ""],
    ["dark", TOOLBAR_NARROW, ", narrow"],
    ["light", TOOLBAR_NARROW, ", narrow"],
  ].map(([theme, sizes, narrow]) => ({
    name: `the toolbar keeps its place while notices come and go (${theme}${narrow})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { storage: { ams_theme: theme } });
      await room.type("// typed on this computer");
      for (let i = 0; i < 40 && !(await room.kept("A")).includes("typed on this"); i++)
        await delay(50);
      await room.page.reload();
      await room.editor.waitFor({ timeout: 30_000 });
      // It goes by itself after 5 s: from here on only `pass` moves the clock.
      await room.page.clock.pauseAt((await room.page.evaluate(() => Date.now())) + 200);
      const restored = room.page.getByText("Draft restored from this device");
      const lost = reconnecting(room.page);
      const first = {};
      const places = async (when, notice) => {
        for (const size of sizes) {
          await room.page.setViewportSize(size);
          await room.pass(100, 100);
          const { code } = await toolbarStays(room.page, { first, when, notice });
          if (process.env.EXAM_ROOM_EVIDENCE_DIR)
            console.log(
              `       ${when}, ${size.width}x${size.height}: code ${code[3] - code[1]} px`
            );
          await room.picture(`toolbar-${when.replaceAll(" ", "-")}-${size.width}-${theme}`);
        }
      };
      await places("restored", restored);
      await room.page.getByRole("button", { name: /dismiss/i }).click();
      await room.pass(1_000);
      assert.equal(await restored.count(), 0, "the notice stays");
      await places("no notice");
      for (const name of ["heartbeat", "draft", "events"]) server.fail(name, "lost");
      await room.until(() => lost.isVisible(), 2 * MINUTE, "no word about the connection");
      await places("connection lost", lost);
      for (const name of ["heartbeat", "draft", "events"]) server.heal(name);
      await room.until(async () => !(await lost.isVisible()), 2 * MINUTE, "the notice stays");
      await places("connection back");
      assert((await room.code()).includes("typed on this computer"));
    },
  })),
  // Both deleted at one press what cannot be brought back.
  ...["dark", "light"].map((theme) => ({
    name: `a kept copy and a filled test case are deleted only after a question (${theme})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { storage: { ams_theme: theme } });
      const button = (name) => room.button(name);
      await room.page.setViewportSize({ width: 1024, height: 600 });
      const question = room.page.locator("dialog[open]");

      await room.page.getByRole("tab", { name: "Testcase", exact: true }).click();
      await button("Add case").click();
      await button("Remove case 1").click();
      await button("Remove case 1").waitFor({ state: "detached", timeout: 5_000 });
      assert.equal(await question.count(), 0, "an empty case needs no question");
      await button("Add case").click();
      const input = room.page.getByRole("textbox", { name: "Input", exact: true });
      await input.fill("3\n1 2 3");
      await button("Remove case 1").click();
      await asks(room, "Remove case 1?", `remove-case-${theme}`);
      await room.page.keyboard.press("Escape");
      await question.waitFor({ state: "detached", timeout: 5_000 });
      assert.equal(await input.inputValue(), "3\n1 2 3", "Escape deleted it");
      await button("Remove case 1").click();
      await question.getByRole("button", { name: "Remove case", exact: true }).click();
      await input.waitFor({ state: "detached", timeout: 5_000 });

      await offerCopy(room, "// only on this computer");
      const code = await room.code();
      await button("Show details of the kept code").click();
      await button("Discard this copy").click();
      await asks(room, "Discard this copy?", `discard-copy-${theme}`);
      await question.getByRole("button", { name: "Cancel" }).click();
      await question.waitFor({ state: "detached", timeout: 5_000 });
      assert((await room.kept("A")).includes("only on this computer"), "Cancel deleted it");
      await button("Discard this copy").click();
      await question.getByRole("button", { name: "Discard copy" }).click();
      await button("Restore").waitFor({ state: "detached", timeout: 5_000 });
      assert(!(await room.kept("A")).includes("only on this computer"), "it is still kept");
      assert.equal(await room.code(), code, "the code in the editor has changed");
    },
  })),
  // Both windows come by themselves. The next Space of somebody writing code pressed
  // their first button: the news was gone unread, and staff saw it as read.
  {
    name: "typing on does not close an announcement, and the keyboard can",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const { keyboard } = room.page;
      const news = room.page.locator("#announcement-title");
      const code = "for (int i = 0; i < n; i++) {\n\tsum += a[i];\n}\n";
      await room.editor.click();
      await keyboard.press("Control+End");
      server.announce("Problem B is cancelled");
      let sinceNews = 0;
      for (let i = 0; sinceNews < 3 * code.length; i++) {
        assert(i < 1_500, "the announcement never came");
        const key = code[i % code.length];
        await keyboard.press({ " ": "Space", "\n": "Enter", "\t": "Tab" }[key] ?? key);
        await room.pass(150, 150);
        if (sinceNews || (await news.count())) sinceNews += 1;
      }
      assert.equal(await news.count(), 1, "typing has closed the announcement");
      assert.equal(server.announcements[0].acknowledged, false, "staff see it as read");
      const inside = () =>
        room.page.evaluate(() =>
          document.activeElement.closest("[role=alertdialog]")?.getAttribute("aria-labelledby")
        );
      assert.equal(await inside(), "announcement-title", "the focus has left the window");
      await room.picture("announcement-typed-on");

      // Without a mouse, once it has been read.
      await room.pass(2_000);
      await keyboard.press("Tab");
      if (!(await room.button("I understand").evaluate((it) => it === document.activeElement)))
        await keyboard.press("Tab");
      await keyboard.press("Enter");
      await room.until(async () => !(await news.count()), 2_000, "Enter does not close it");
      await room.until(() => server.announcements[0].acknowledged, 5_000, "staff do not know");
      await keyboard.type("// typing again");
      assert.match(await room.code(), /typing again/, "the code has the focus again");
    },
  },
  {
    name: "typing on does not press a button of the restricted application window",
    async run(open) {
      const room = await open(new ExamServer(), {
        unlocks: true,
        desktop: { scan_processes: { clean: true, found: [] } },
      });
      const { keyboard } = room.page;
      const heading = (name) => room.page.getByRole("heading", { name });
      await room.editor.click();
      await room.desktop({ scan_processes: { clean: false, found: ["obs"] } });
      const stopped = heading("Restricted application detected");
      await room.until(() => stopped.isVisible(), MINUTE, "the window never came");
      for (const key of ["i", "Space", "Enter", "Space"]) await keyboard.press(key);
      await delay(300);
      assert.equal(await heading("Leave this workspace?").count(), 0, "a key asked to leave");
      await keyboard.press("Tab");
      await keyboard.press("Enter");
      await heading("Leave this workspace?").waitFor({ timeout: 2_000 });
    },
  },
  {
    name: "the answer of the docs assistant leaves the keyboard with the code",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const { page } = room;
      const question = page.getByRole("textbox", { name: "Question" });
      const ask = async (text) => {
        let answer;
        const held = new Promise((resolve) => (answer = resolve));
        server.fail("docs", ({ method }) => (method === "POST" ? held : null));
        await question.fill(text);
        await page.keyboard.press("Control+Enter");
        await room.until(() => question.isDisabled(), 5_000, "the question is not sent");
        return async (value = null) => {
          answer(value);
          await room.until(() => question.isEnabled(), 5_000, "no answer");
          await delay(200);
        };
      };
      await room.button("Docs assistant").click();
      for (const [value, word] of [
        [null, "answered"],
        [503, "refused"],
      ]) {
        const answered = await ask("What does std::sort do?");
        await room.editor.click({ position: { x: 200, y: 8 } });
        await page.keyboard.press("Control+Home");
        await page.keyboard.type(`// ${word} `);
        await answered(value);
        await page.keyboard.type("later ");
        assert.match(await room.code(), new RegExp(`// ${word} later `), "the code lost its keys");
      }
      // Who only waited goes on asking.
      await (
        await ask("And std::stable_sort?")
      )();
      await page.keyboard.type("Thanks");
      assert.equal(await question.inputValue(), "Thanks", "the field has lost the focus");
    },
  },
  {
    name: "a problem opens at its title, and again where it was left",
    async run(open) {
      const server = new ExamServer();
      const long = (label) =>
        `${`A long line of ${label}.\n\n`.repeat(80)}\n## Examples\n\n${`One of ${label}.\n\n`.repeat(60)}`;
      server.statements = { A: long("A"), B: long("B") };
      const room = await open(server);
      const pane = room.page.locator(".contest-problem-article").locator("xpath=..");
      const now = async () => ({
        at: await pane.evaluate((it) => Math.round(it.scrollTop)),
        tab: await room.page.locator(".contest-problem-article [aria-current=page]").innerText(),
      });
      const problem = async (label) => {
        await room.page.locator(".contest-question-button").nth("AB".indexOf(label)).click();
        await room.page.getByText(`${"AB".indexOf(label) + 1} of 2`, { exact: true }).waitFor();
        await delay(200);
      };
      const tab = (name) =>
        room.page
          .locator(".contest-problem-article")
          .getByRole("button", { name, exact: true })
          .click();
      const read = async (to) => {
        await pane.evaluate((it, to) => (it.scrollTop = to), to);
        await delay(100);
      };
      await read(1_500);
      await problem("B");
      assert.deepEqual(await now(), { at: 0, tab: "Statement" });
      await tab("Examples");
      await read(400);
      await problem("A");
      assert.deepEqual(await now(), { at: 1_500, tab: "Statement" });
      await problem("B");
      assert.deepEqual(await now(), { at: 400, tab: "Examples" });
      // Staff correct the text of the open problem: the place stays.
      server.statements.B = `Corrected. ${long("B")}`;
      server.statementRevision += 1;
      await tab("Statement");
      await read(700);
      const corrected = async () => (await room.text()).includes("Corrected.");
      await room.until(corrected, 3 * MINUTE, "the corrected statement never came");
      assert.deepEqual(await now(), { at: 700, tab: "Statement" });
    },
  },
  {
    name: "the last lines of a reference page can be read beside the camera",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      await openReference(room, "vector::push_back");
      const article = room.page.getByRole("region", { name: "C++ reference article" });
      for (const width of [1366, 1024]) {
        await room.page.setViewportSize({ width, height: 768 });
        await delay(300);
        const seen = await article.evaluate((it) => {
          it.scrollTop = it.scrollHeight;
          const host = [...it.children].find((child) => child.shadowRoot);
          const camera = document.getElementById("contest-camera-preview").getBoundingClientRect();
          const links = [...host.shadowRoot.querySelectorAll("a, code, p, td")];
          const under = links.filter((link) => {
            const at = link.getBoundingClientRect();
            const inside = at.left < camera.right && at.right > camera.left;
            return at.width && inside && at.top < camera.bottom && at.bottom > camera.top;
          });
          return {
            links: links.length,
            camera: camera.width,
            under: under.map((x) => x.innerText),
          };
        });
        assert(seen.links > 5 && seen.camera > 100, `nothing to see: ${JSON.stringify(seen)}`);
        assert.deepEqual(seen.under, [], `the camera covers the end of the page at ${width}`);
        await room.picture(`reference-end-${width}`);
      }
      // Only as long as the camera is there.
      const space = () => article.evaluate((it) => parseFloat(getComputedStyle(it).paddingBottom));
      assert((await space()) > 100);
      await page.keyboard.press("Escape");
      await article.waitFor({ state: "hidden" });
      await room.button("Collapse questions list").click();
      await room.button("C++ reference").click();
      await article.waitFor();
      assert.equal(await page.locator("#contest-camera-preview").isVisible(), false);
      assert((await space()) < 40, "an empty band at the end of the page");
    },
  },
  {
    name: "no panel can push the code off the screen",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      const drag = async (name) => {
        const { x, width } = await page.getByRole("separator", { name }).boundingBox();
        await page.mouse.move(x + width / 2, 300);
        await page.mouse.down();
        await page.mouse.move(x + 900, 300, { steps: 8 });
        await page.mouse.up();
        await room.pass(500, 500);
      };
      await drag("Resize problem and editor panes");
      await room.button("Docs assistant").click();
      for (const dragged of [false, true]) {
        if (dragged) await drag("Resize docs assistant panel");
        for (const width of [1366, 1024]) {
          await page.setViewportSize({ width, height: 768 });
          await delay(400);
          const seen = await page.evaluate(() => {
            const right = (it) => Math.round(it.getBoundingClientRect().right);
            const bar = document.getElementById("contest-language").parentElement.parentElement;
            const code = document.querySelector(".contest-editor-output").getBoundingClientRect();
            return {
              code: Math.round(code.width),
              outside: [...bar.querySelectorAll("button, select")]
                .filter((it) => right(it) > window.innerWidth)
                .map((it) => it.getAttribute("aria-label") || it.innerText || it.id),
            };
          });
          const when = `at ${width}${dragged ? ", dragged to the end" : ""}`;
          assert(seen.code >= 320, `${seen.code} px are left for the code ${when}`);
          assert.deepEqual(seen.outside, [], `not on the screen ${when}`);
          await room.picture(`panels-${width}${dragged ? "-dragged" : ""}`);
        }
        await page.setViewportSize({ width: 1366, height: 768 });
        await delay(400);
      }
    },
  },
  {
    name: "nobody types into code behind the open reference",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      const article = page.getByRole("region", { name: "C++ reference article" });
      const inRoom = () =>
        page.evaluate(() =>
          Boolean(
            document.activeElement.closest(
              ".contest-question-rail, .contest-problem-pane, .contest-editor-output, .contest-splitter"
            )
          )
        );
      const workspace = async (name) => {
        await room.button("Workspace").click();
        await room.button(name).click();
        await room.until(async () => !(await article.isVisible()), 3_000, `${name}: still covered`);
        await delay(300);
      };
      await openReference(room);
      for (const key of ["Shift+Tab", "Tab"])
        for (let i = 0; i < 30; i++) {
          await page.keyboard.press(key);
          assert(!(await inRoom()), `${key} ${i + 1} went behind the reference`);
        }
      await workspace("Go to code");
      await page.keyboard.type("// seen ");
      assert.match(await room.code(), /\/\/ seen /, "the code does not have the focus");
      for (const name of ["Go to problem", "Go to output", "Focus editor"]) {
        if (name === "Focus editor") await delay(200);
        await room.button("C++ reference").click();
        await article.waitFor();
        await workspace(name);
      }
      await room.button("Workspace").click();
      await room.button("Restore workspace").click();
      // The finish review leads to a problem, too.
      await room.button("C++ reference").click();
      await article.waitFor();
      await room.button("Review and finish contest").click();
      await room.button("Review question 2: Problem B").click();
      await room.until(async () => !(await article.isVisible()), 3_000, "problem B is covered");
    },
  },
  {
    name: "a closed panel gives the keyboard back",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      const reference = [
        "C++ reference",
        page.getByRole("region", { name: "C++ reference article" }),
        () => room.button("Back to contest").click(),
      ];
      const byEscape = [...reference.slice(0, 2), () => page.keyboard.press("Escape")];
      const docs = [
        "Docs assistant",
        page.getByRole("textbox", { name: "Question" }),
        () => room.button("Close docs assistant").click(),
      ];
      const closed = async (panel, close) => {
        await close();
        await panel.waitFor({ state: "hidden" });
        await delay(200);
      };
      for (const [i, [name, panel, close]] of [byEscape, reference, docs].entries()) {
        // From the code, with the mouse: the student types on.
        await room.editor.click({ position: { x: 200, y: 8 } });
        await page.keyboard.press("Control+Home");
        await room.button(name).click();
        await panel.waitFor();
        await closed(panel, close);
        await page.keyboard.type(`// ${i} typed on `);
        assert.match(await room.code(), new RegExp(`// ${i} typed on `), `${name}: into the void`);
        // From the button, with the keyboard.
        await room.button("Help").focus();
        await room.button(name).focus();
        await page.keyboard.press("Enter");
        await panel.waitFor();
        await closed(panel, close);
        const focused = await page.evaluate(() =>
          document.activeElement.getAttribute("aria-label")
        );
        assert.equal(focused, name, "the button that opened it");
      }
    },
  },
  {
    name: "Escape under an announcement leaves the keyboard with the announcement",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const { page } = room;
      const { keyboard } = page;
      const focused = (selector) =>
        page.evaluate((it) => Boolean(document.activeElement.closest(it)), selector);

      // A window has come over the open reference.
      await room.editor.click();
      await openReference(room);
      const before = await room.code();
      server.announce("Problem B is cancelled");
      const news = page.locator("#announcement-title");
      await room.until(() => news.count(), 2 * MINUTE, "no announcement");
      await keyboard.press("Escape");
      await delay(300);
      await keyboard.press("x");
      const inWindow = '[aria-labelledby="announcement-title"]';
      assert(await focused(inWindow), "Escape took the keyboard out of the announcement");
      assert.equal(await room.code(), before, "letters go into code behind the announcement");
      await room.pass(2_000);
      await keyboard.press("Tab");
      if (!(await room.button("I understand").evaluate((it) => it === document.activeElement)))
        await keyboard.press("Tab");
      await keyboard.press("Enter");
      await room.until(async () => !(await news.count()), 2_000, "Enter does not close it");
      const article = page.getByRole("region", { name: "C++ reference article" });
      assert(await article.isVisible(), "Escape closed what lies behind the announcement");
      await keyboard.press("Escape");
      await article.waitFor({ state: "hidden" });
    },
  },
  {
    // WebKit on a Mac gives a pressed button no focus, so the field keeps it: a click by
    // script is the same here.
    name: "a closed docs panel leaves the keyboard with the field that has it",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      const { keyboard } = page;
      const before = await room.code();
      await room.editor.click();
      await room.button("Docs assistant").click();
      const docs = page.getByRole("textbox", { name: "Question" });
      await docs.waitFor();
      await page.getByRole("tab", { name: "Testcase", exact: true }).click();
      await room.button("Add case").click();
      const input = page.getByRole("textbox", { name: "Input", exact: true });
      await input.fill("3");
      await room.button("Close docs assistant").evaluate((it) => it.click());
      await docs.waitFor({ state: "hidden" });
      await delay(200);
      await keyboard.type(" 4");
      assert.equal(await input.inputValue(), "3 4", "the keyboard has left the field");
      assert.equal(await room.code(), before);

      // The same with the code, also when the panel was opened with the keyboard.
      await room.button("Docs assistant").focus();
      await keyboard.press("Enter");
      await docs.waitFor();
      await room.editor.click();
      await room.button("Close docs assistant").evaluate((it) => it.click());
      await docs.waitFor({ state: "hidden" });
      await delay(200);
      await keyboard.type("// still here");
      assert.match(await room.code(), /still here/, "the keyboard has left the code");
    },
  },
  {
    name: "a second announcement does not wait for the answer to the first",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      server.announce("The round is delayed");
      server.now += 1;
      server.announce("The round is postponed");
      server.fail("acknowledged", () => new Promise(() => {}));
      const news = room.page.locator("#announcement-title");
      const says = (title) => async () =>
        (await news.count()) > 0 && (await news.innerText()) === title;
      await room.until(says("The round is delayed"), 2 * MINUTE, "no announcement");
      await room.pass(2_000);
      const { x, y, width, height } = await room.button("I understand").boundingBox();
      await room.page.mouse.click(x + width / 2, y + height / 2, { clickCount: 2 });
      await room.until(says("The round is postponed"), 2_000, "the second one is not shown");
      // The second half of a double click is no answer to a text that has just come.
      await delay(300);
      assert(await says("The round is postponed")(), "a double click closed both");
      await room.pass(2_000);
      await room.button("I understand").click({ timeout: 2_000 });
      await room.until(async () => !(await news.count()), 2_000, "the room stays covered");
      await room.type("// going on");
      // Both reports arrive, one after the other.
      server.heal("acknowledged");
      const known = () => server.announcements.every(({ acknowledged }) => acknowledged);
      await room.until(known, 5 * MINUTE, "staff see one as not read");
    },
  },
  {
    name: "staff learn that an announcement was read, also when the first answer was lost",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      server.announce("The round is delayed");
      const news = room.page.locator("#announcement-title");
      const known = () => server.announcements[0].acknowledged;
      const read = async () => {
        await room.until(() => news.count(), 2 * MINUTE, "no announcement");
        await room.pass(2_000);
        await room.button("I understand").click();
        await room.until(async () => !(await news.count()), 2_000, "it stays");
      };
      server.fail("acknowledged", 503);
      await read();
      await room.pass(MINUTE);
      assert.equal(known(), false);
      // Another page: only this device remembers it.
      await room.page.reload();
      await room.editor.waitFor({ timeout: 30_000 });
      await room.pass(MINUTE);
      server.heal("acknowledged");
      await room.until(known, 6 * MINUTE, "staff still see it as not read");
      const asked = server.count("acknowledged");
      await room.pass(3 * MINUTE);
      assert.equal(await news.count(), 0, "it is shown again");
      assert.equal(server.count("acknowledged"), asked, "told again without a need");
    },
  },
  {
    name: "a report that an announcement was read is not repeated to a server that refuses it",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const news = room.page.locator("#announcement-title");
      const read = async (title) => {
        server.announce(title);
        await room.until(() => news.count(), 2 * MINUTE, "no announcement");
        await room.pass(2_000);
        await room.button("I understand").click();
        await room.until(async () => !(await news.count()), 2_000, "it stays");
      };
      server.fail("acknowledged", 404);
      await read("The round is delayed");
      await room.pass(8 * MINUTE);
      assert.equal(server.count("acknowledged"), 1, "a clear no is asked again");
      server.fail("acknowledged", 503);
      await read("The round goes on");
      await room.pass(16 * MINUTE);
      const asked = server.count("acknowledged") - 1;
      assert(asked >= 3 && asked <= 6, `a busy server was asked ${asked} times in 16 minutes`);
    },
  },
  {
    name: "the buttons of the top bar do not lie over the clock",
    async run(open) {
      const server = new ExamServer();
      server.sheet = {
        revision: 1,
        title: "Formulas",
        body: "a",
        published_at: "2026-12-01T09:00:00Z",
      };
      const room = await open(server, {
        desktop: { get_battery_status: { percentage: 100, charging: false, plugged_in: false } },
      });
      await room.page.locator("[aria-label^=Battery]").waitFor();
      await room.button("Reference").waitFor();
      for (let width = 1001; width <= 1400; width += 21) {
        await room.page.setViewportSize({ width, height: 700 });
        await delay(50);
        const [over, right] = await room.page.evaluate(() => {
          const box = (name) => document.querySelector(name).getBoundingClientRect();
          return [
            Math.round(box(".contest-countdown").right - box("[aria-label^=Battery]").left),
            Math.round(box("[aria-label='Review and finish contest']").right),
          ];
        });
        assert(over <= 0, `the battery lies ${over} px over the clock at ${width}`);
        assert(right <= width, `Finish contest ends at ${right} in a window of ${width}`);
        if (width === 1022) await room.picture("top-bar-1022");
      }
    },
  },
  {
    name: "a long link in an announcement can be read to its end",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      const link = (times) => `https://example.test/${"averylongaddress".repeat(times)}`;
      server.announce(`Read ${link(4)}`, `The new rules are here: ${link(12)}\n\nThank you.`);
      await room.until(
        () => room.page.locator("#announcement-title").count(),
        2 * MINUTE,
        "no announcement"
      );
      for (const width of [1366, 800]) {
        await room.page.setViewportSize({ width, height: 600 });
        await delay(100);
        const hidden = await room.page.locator("#announcement-title").evaluate((title) => {
          const box = title.closest("[tabindex='-1']");
          return box.scrollWidth - box.clientWidth;
        });
        assert(hidden <= 0, `${hidden} px of the text are cut off at ${width}`);
        await room.picture(`announcement-link-${width}`);
      }
    },
  },
  {
    name: "in a narrow window the open reference does not scroll away",
    async run(open) {
      const room = await open(new ExamServer());
      const { page } = room;
      await page.setViewportSize({ width: 911, height: 512 });
      const region = page.locator(".contest-camera-region");
      await region.evaluate((it) => (it.scrollTop = 60));
      await room.button("C++ reference").scrollIntoViewIfNeeded();
      const scrolled = () => region.evaluate((it) => Math.round(it.scrollTop));
      const left = await scrolled();
      assert(left > 0, "the room does not scroll");
      await openReference(room, "vector::push_back");
      await room.picture("reference-911");
      const field = page.getByRole("textbox", { name: /^Search the/ });
      const before = await field.boundingBox();
      await page.mouse.move(before.x + before.width / 2, before.y - 4);
      await page.mouse.wheel(0, 500);
      await delay(300);
      assert.deepEqual(await field.boundingBox(), before, "the bar of the reference has moved");
      const covered = await region.evaluate((it) => {
        const at = it.getBoundingClientRect();
        const found = document.elementFromPoint(at.left + 40, at.bottom - 8);
        return Boolean(found.closest(".contest-reference-cover"));
      });
      assert(covered, "the room comes up below the reference");
      await room.button("Back to contest").click();
      await delay(200);
      assert.equal(await scrolled(), left, "the room is not where it was left");
    },
  },
  // The browser puts a question above everything, so what had to be seen came up below it.
  ...[
    { width: 1024, height: 600 },
    { width: 800, height: 500 },
  ].map((size) => ({
    name: `an open question gives way to what has to be seen (${size.width}x${size.height})`,
    async run(open) {
      const server = new ExamServer();
      server.endsAt = server.now + 40 * MINUTE;
      const room = await open(server, {
        unlocks: true,
        desktop: { scan_processes: { clean: true, found: [] } },
      });
      await room.page.setViewportSize(size);
      const COPY = "Discard this copy?";
      const CASE = "Remove case 1?";
      const ask = async (title) => {
        // The open details leave no room for the output in a small window.
        const word = title === CASE ? "Hide" : "Show";
        const details = room.button(`${word} details of the kept code`);
        if (await details.count()) await details.click();
        await room.button(title === CASE ? "Remove case 1" : "Discard this copy").click();
        const picture = `${title === CASE ? "remove-case" : "discard-copy"}-${size.width}`;
        await asks(room, title, picture);
      };
      const addCase = async () => {
        const details = room.button("Hide details of the kept code");
        if (await details.count()) await details.click();
        await room.page.getByRole("tab", { name: "Testcase", exact: true }).click();
        await room.button("Add case").click();
        await room.page.getByRole("textbox", { name: "Input", exact: true }).fill("3\n1 2 3");
      };
      const question = (title) => room.page.getByRole("heading", { name: title });
      const nothingLost = async (title) => {
        if (title === CASE)
          assert.equal(await room.button("Remove case 1").count(), 1, "the case is gone");
        else assert((await room.kept("A")).includes("only on this computer"), "the copy is gone");
      };
      /** `heading` comes over the open question. `focus`: the screen takes it, too. */
      const givesWay = async (title, heading, { focus = true } = {}) => {
        const screen = room.page.getByRole("heading", { name: heading, exact: true });
        await room.until(() => screen.isVisible(), 6 * MINUTE, `never shown: ${heading}`);
        await delay(400);
        await room.picture(`${heading.toLowerCase().replaceAll(" ", "-")}-${size.width}`);
        assert.equal(await question(title).count(), 0, `${title} lies over "${heading}"`);
        const seen = await screen.evaluate((element) => {
          const whole = element.closest("[role=alertdialog], dialog");
          const { left, top, width, height } = element.getBoundingClientRect();
          const at = document.elementFromPoint(left + width / 2, top + height / 2);
          const active = document.activeElement;
          return {
            onTop: whole.contains(at),
            focus: whole.contains(active) ? "in it" : active === document.body ? "none" : "behind",
          };
        });
        assert(seen.onTop, `something lies over "${heading}"`);
        assert(seen.focus === "in it" || (!focus && seen.focus === "none"), `focus ${seen.focus}`);
      };
      const staysAway = async (title) => {
        await room.pass(2_000);
        assert.equal(await question(title).count(), 0, `${title} came back by itself`);
        await nothingLost(title);
      };

      // The connection is lost, and this device cannot keep the code.
      await addCase();
      await room.page.evaluate(() => {
        const { setItem } = Storage.prototype;
        window.__storageFull = true;
        Storage.prototype.setItem = function (...given) {
          if (window.__storageFull) throw new DOMException("full", "QuotaExceededError");
          return setItem.apply(this, given);
        };
      });
      await room.type("// only in the editor");
      server.fail("heartbeat", 503);
      await ask(CASE);
      await givesWay(CASE, "Reconnecting to the exam server");
      server.heal("heartbeat");
      const warning = room.page.locator("dialog.contest-network-dialog[open]");
      await room.until(async () => !(await warning.count()), 2 * MINUTE, "the screen stays");
      await staysAway(CASE);

      await room.page.evaluate(() => void (window.__storageFull = false));
      await offerCopy(room, "// only on this computer");
      await ask(COPY);
      server.announce("The exam ends later");
      await givesWay(COPY, "The exam ends later");
      await room.pass(2_000);
      await room.button("I understand").click();
      await staysAway(COPY);

      await addCase();
      await ask(CASE);
      await room.desktop({ scan_processes: { clean: false, found: ["obs"] } });
      await givesWay(CASE, "Restricted application detected");
      await room.desktop({ scan_processes: { clean: true, found: [] } });
      const stopped = room.page.getByRole("heading", { name: "Restricted application detected" });
      await room.until(async () => !(await stopped.count()), MINUTE, "the screen stays");
      await staysAway(CASE);

      await ask(COPY);
      await room.page.reload();
      await room.editor.waitFor({ timeout: 30_000 });
      await room.until(() => room.button("Restore").isVisible(), 20_000, "the copy is gone");
      await staysAway(COPY);

      // The time runs out, and staff extend the contest.
      await ask(COPY);
      const over = async () => (await room.text()).includes(BELL[0]);
      await room.jump(server.endsAt - server.now - 5_000);
      await room.until(over, MINUTE, "the contest does not end");
      await staysAway(COPY);
      server.endsAt = server.now + 5 * MINUTE;
      await room.until(async () => !(await over()), 2 * MINUTE, "the extension never came");
      await staysAway(COPY);

      // Ten minutes after the end the exam finishes by itself.
      await room.until(over, 6 * MINUTE, "the contest does not end");
      await ask(COPY);
      await room.jump(9 * MINUTE);
      await givesWay(COPY, "Session finish confirmed", { focus: false });
      await nothingLost(COPY);
      assert.equal((await room.asked("unlock_desktop")).length, 1, "the computer stays locked");
    },
  })),
  // The notices pushed the code away, and what did not fit lay over the test results.
  ...["dark", "light"].map((theme) => ({
    name: `the code and every notice can be reached with two notices open (${theme})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { storage: { ams_theme: theme } });
      await room.page.setViewportSize({ width: 1024, height: 600 });
      const work = HOURS_OF_WORK + "// one more line\n".repeat(12);
      await offerCopy(room, "// only on this computer", work);
      const first = {};
      const look = async (when) => {
        await delay(400);
        await room.picture(`${when.replaceAll(" ", "-")}-1024-${theme}`);
        await toolbarStays(room.page, { first, when });
        const seen = await room.page.evaluate(() => {
          const shown = (element, x, y) => element.contains(document.elementFromPoint(x, y));
          const lines = [...document.querySelectorAll(".cm-line")].filter((line) => {
            const { left, top, bottom } = line.getBoundingClientRect();
            return shown(line, left + 8, top + 2) && shown(line, left + 8, bottom - 2);
          });
          const output = document.querySelector(".contest-terminal-panel");
          const { left, top } = output.getBoundingClientRect();
          const notices = document.querySelector("[data-room-notices]").getBoundingClientRect();
          return {
            lines: lines.length,
            notices: Math.round(notices.height),
            overOutput: !shown(output, left + 20, top + 8),
          };
        });
        const said = `${when}: ${JSON.stringify(seen)}`;
        console.log(`       ${said}`);
        assert(seen.lines >= 4, `the code cannot be seen, ${said}`);
        assert(!seen.overOutput, `a notice lies over the output, ${said}`);
      };
      /** Whether nothing cuts it off or lies over it. */
      const inSight = (locator) =>
        locator.evaluate((element) => {
          const { left, top, bottom } = element.getBoundingClientRect();
          return [top + 3, bottom - 3].every((y) =>
            element.contains(document.elementFromPoint(left + 5, y))
          );
        });
      await look("one notice");
      await room.button("Show details of the kept code").click();
      await look("one notice with its details");

      for (const name of ["heartbeat", "events"]) server.fail(name, "lost");
      const lost = reconnecting(room.page);
      await room.editor.click({ position: { x: 200, y: 8 } });
      await room.until(() => lost.isVisible(), 2 * MINUTE, "no word about the connection");
      await look("two notices with details");
      assert(await inSight(lost), "the new notice came up out of sight");

      // Without a mouse: the text at both ends, and every button of the notices.
      const notices = room.page.getByRole("region", { name: "Notices about your code" });
      const { keyboard } = room.page;
      await room.button("Submit main.cpp for scoring").focus();
      await keyboard.press("Tab");
      await room.picture(`notices-focused-1024-${theme}`);
      for (const [key, text] of [
        ["End", room.page.getByText(/ask an invigilator\.$/).last()],
        ["Home", room.page.getByText("Other code for this problem is kept", { exact: true })],
      ]) {
        await keyboard.press(key);
        await delay(600);
        assert(await inSight(text), `${key} does not lead to the text`);
      }
      await keyboard.press("Shift+Tab");
      const reached = [];
      for (let i = 0; i < 12 && !reached.includes("the code"); i++) {
        await keyboard.press("Tab");
        reached.push(
          await room.page.evaluate(() => {
            const at = document.activeElement;
            if (at.closest(".cm-editor")) return "the code";
            const { left, top, width, height } = at.getBoundingClientRect();
            const name = at.getAttribute("aria-label") || at.innerText;
            const seen = at.contains(document.elementFromPoint(left + width / 2, top + height / 2));
            return seen ? name : `${name} (out of sight)`;
          })
        );
      }
      assert.deepEqual(reached, [
        "Notices about your code",
        "Restore",
        "Hide",
        "Hide details of the kept code",
        "Discard this copy",
        "Check again",
        "the code",
      ]);
      // The cursor is where it was, and typing goes on there.
      await keyboard.type("// here ");
      assert((await room.code()).startsWith("// here // three hours"), await room.code());
      await room.button("Hide details of the kept code").click();
      await look("two notices");
      for (const name of ["heartbeat", "events"]) server.heal(name);
      await room.until(async () => !(await lost.isVisible()), 2 * MINUTE, "the notice stays");
      await look("one notice again");
      assert.equal(await notices.count(), 0, "a stop for the keyboard where nothing scrolls");
    },
  })),
  ...Object.entries(OUTPUT_CHOICES).map(([name, { stored, choose }]) => ({
    name: `the output panel keeps the student's share when the window grows (${name})`,
    async run(open) {
      const room = await open(new ExamServer(), {
        storage: stored ? { [OUTPUT_KEY]: stored } : {},
      });
      const { page } = room;
      const share = async () => {
        // The parts slide to their place, and the choice is saved a moment later.
        await delay(700);
        await room.pass(1_000);
        return page.evaluate((OUTPUT_KEY) => {
          const height = (one) => document.querySelector(one).getBoundingClientRect().height;
          const panel = height(".contest-terminal-panel") / height(".contest-editor-output");
          return { panel: 100 * panel, kept: Number(localStorage.getItem(OUTPUT_KEY)) };
        }, OUTPUT_KEY);
      };
      const near = (a, b) => Math.abs(a - b) < 0.5;
      const handle = page.getByRole("separator", { name: "Resize output panel" });
      await choose?.(page, handle);
      const chosen = await share();
      if (choose) assert(!near(chosen.panel, 34), `nothing was chosen: ${chosen.panel}`);
      else assert(near(chosen.panel, Number(stored ?? 34)), `at first: ${chosen.panel}`);
      assert(near(chosen.kept, chosen.panel), JSON.stringify(chosen));
      const big = { width: 1366, height: 768 };
      const steps = Array.from({ length: 12 }, (_, i) => ({
        width: 840 + i * 45,
        height: 520 + i * 21,
      }));
      for (const [way, sizes] of [
        ["at once", []],
        ["in small steps", steps],
      ]) {
        await page.setViewportSize({ width: 800, height: 500 });
        await share();
        // The app may also have been opened in the small window.
        await page.reload();
        await room.editor.waitFor({ timeout: 30_000 });
        await share();
        for (const size of [...sizes, big]) {
          await page.setViewportSize(size);
          await delay(60);
        }
        const now = await share();
        console.log(`       ${way}: ${chosen.panel.toFixed(1)}, then ${now.panel.toFixed(1)}`);
        assert(near(now.panel, chosen.panel), `${way}: ${chosen.panel} became ${now.panel}`);
        assert(near(now.kept, chosen.kept), `${way}: ${now.kept} is saved`);
      }
      // Too low for a high panel: it is shown smaller, and a key that moves nothing chooses nothing.
      await page.setViewportSize({ width: 1024, height: 480 });
      const low = await share();
      if (stored) {
        assert(low.panel < chosen.panel - 1, `it fits: ${low.panel}`);
        await handle.focus();
        await page.keyboard.press("ArrowUp");
        assert(near((await share()).panel, low.panel), "a key moves it over the code");
      }
      assert(near((await share()).kept, chosen.kept), "the limit is saved");
      await page.setViewportSize(big);
      assert(near((await share()).panel, chosen.panel), "it does not come back");
    },
  })),
  {
    // The student has drawn the output panel as high as it goes.
    name: "in the lowest editor the notices and the code share the room, also after the end",
    async run(open) {
      const server = new ExamServer();
      server.endsAt = server.now + 6 * MINUTE;
      const room = await open(server, {
        storage: { [OUTPUT_KEY]: "55" },
      });
      await room.page.setViewportSize({ width: 1024, height: 600 });
      await offerCopy(room, "// only on this computer", HOURS_OF_WORK.repeat(6));
      const share = async (when) => {
        await delay(400);
        await room.picture(`lowest-editor-${when.replaceAll(" ", "-")}`);
        const seen = await room.page.evaluate(() => {
          const height = (one) =>
            Math.round(document.querySelector(one).getBoundingClientRect().height);
          return { notices: height("[data-room-notices]"), code: height(".cm-editor") };
        });
        console.log(`       ${when}: ${JSON.stringify(seen)}`);
        // The title of a notice, and three lines.
        assert(seen.notices >= 40 && seen.code >= 60, `${when}: ${JSON.stringify(seen)}`);
      };
      await share("one notice");
      for (const name of ["heartbeat", "events"]) server.fail(name, "lost");
      const lost = reconnecting(room.page);
      await room.until(() => lost.isVisible(), 2 * MINUTE, "no word about the connection");
      await share("two notices");
      await room.jump(server.endsAt - server.now + 5_000);
      await room.until(async () => (await room.text()).includes(BELL[0]), MINUTE, "no end");
      await share("after the end");
    },
  },
  {
    name: "a second screen during the exam",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.pass(3 * MINUTE);
      const warned = async () => (await room.text()).includes("2 screens detected");
      const event = () => server.events.find(({ kind }) => kind === "extra_display");
      assert(!(await warned()) && !event());
      await room.desktop({ count_monitors: 2 });
      await room.until(warned, 15_000, "screens are not looked for again");
      await room.until(event, 35_000, "events are not sent every half minute");
      assert.equal(event().severity, "critical", "staff read it as a note");
      assert.equal(event().evidence.monitors, 2);
      await room.desktop({ count_monitors: 1 });
      await room.until(async () => !(await warned()), 15_000, "the warning stays");
      await room.type("// typing");
    },
  },
  ...["dark", "light"].map((theme) => ({
    name: `a notice nobody can put away covers nothing (${theme})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { camera: false, storage: { ams_theme: theme } });
      const CAMERA = "Camera not responding";
      const LEFT = "You left the exam window: 4s logged";
      const wrong = [];
      await room.until(async () => (await room.text()).includes(CAMERA), 20_000, "no notice");
      await listenIn(room);
      let told = 0;
      const look = async (when, place) => {
        await room.happens({ kind: "focus_resumed", duration_ms: 4_000, ever_locked: false });
        told += 1;
        // The parts of the room take their new width within a fifth of a second.
        await delay(300);
        const notices = await noticesNow(room, [CAMERA, LEFT]);
        await room.picture(`notices-${when.replaceAll(" ", "-")}-${theme}`);
        if (notices.length !== 2) wrong.push(`${when}: ${JSON.stringify(notices)}`);
        for (const { title, cut, over, ...at } of notices) {
          if (cut) wrong.push(`${when}: "${title}" is cut off`);
          if (over.length) wrong.push(`${when}: "${title}" lies over ${over.join(", ")}`);
          if (at.place !== place) wrong.push(`${when}: "${title}" stands at ${at.place}`);
        }
      };
      const size = async (width, height) => {
        await room.page.setViewportSize({ width, height });
        await delay(300);
      };
      const bar = () => room.page.locator("#contest-language").boundingBox();
      const before = await bar();
      await look("the room", "statement");
      assert.deepEqual(await bar(), before, "the editor moves when a notice comes");
      await size(1024, 640);
      await look("a small window", "statement");
      await room.page.getByRole("button", { name: /^B\b/ }).first().click();
      await look("the other problem", "statement");
      await room.button("C++ reference").click();
      await look("the reference is open", "room");
      await room.button("Back to contest").click();
      await size(911, 512);
      await look("one column", "room");
      await size(1366, 768);
      server.fail("heartbeat", "lost");
      await room.until(
        async () => (await room.text()).includes("Reconnecting to the exam server"),
        2 * MINUTE,
        "the lost connection is not told"
      );
      await look("the connection is lost", "statement");
      const read = await room.page.evaluate(() => window.__read);
      const times = (words) => read.filter((text) => text.includes(words)).length;
      if (times(LEFT) !== told) wrong.push(`told ${told} times, read out ${times(LEFT)} times`);
      if (times(CAMERA)) wrong.push("the camera notice is read again when it moves");
      assert.deepEqual(wrong, []);
    },
  })),
  {
    name: "events go through the desktop app once it is ready for them",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, {
        desktop: { configure_event_stream: null, log_proctoring_event: null },
      });
      await room.until(
        async () => (await room.asked("configure_event_stream")).length > 0,
        5_000,
        "the native upload is not armed"
      );
      const [armed] = await room.asked("configure_event_stream");
      assert.equal(armed.sessionId, SESSION);
      assert.equal(armed.token, "fixture-not-a-real-token");
      assert(armed.apiUrl && armed.deviceId, JSON.stringify(armed));
      await room.desktop({ count_monitors: 2 });
      const native = async () =>
        (await room.asked("log_proctoring_event")).some(({ kind }) => kind === "extra_display");
      await room.until(native, 15_000, "an event did not take the native way");
      await room.pass(MINUTE);
      assert(!server.events.some(({ kind }) => kind === "extra_display"), "the event came twice");
    },
  },
  {
    name: "a photo every two minutes",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { camera: "drawn" });
      await room.pass(11 * MINUTE, STEP);
      const photos = server.photos.filter(({ kind }) => kind === "interval");
      assert(photos.length >= 4, `${photos.length} photos in eleven minutes`);
      for (const [i, photo] of photos.entries()) {
        if (i === 0) continue;
        const gap = photo.at - photos[i - 1].at;
        assert(Math.abs(gap - 2 * MINUTE) <= 10_000, `${gap / 1000} s between two photos`);
        assert(photo.sequence > photos[i - 1].sequence, "a photo replaces the one before");
      }
    },
  },
  {
    name: "photos taken without a connection arrive later",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { camera: "drawn" });
      await room.pass(3 * MINUTE, STEP);
      const numbers = () =>
        server.photos.filter(({ kind }) => kind === "interval").map(({ sequence }) => sequence);
      const before = numbers().length;
      server.fail("photo", "lost");
      await room.pass(6 * MINUTE, STEP);
      assert.equal(numbers().length, before, "the server took no photo meanwhile");
      server.heal("photo");
      await room.pass(9 * MINUTE, STEP);
      const all = numbers().sort((a, b) => a - b);
      const first = all[0];
      const expected = Array.from({ length: all.at(-1) - first + 1 }, (_, i) => first + i);
      assert.deepEqual(all, expected, "a photo is missing or came twice");
      const late = server.photos.filter(({ sequence }, i, list) =>
        list.slice(0, i).some((earlier) => earlier.sequence > sequence)
      );
      assert(late.length >= 2, `${late.length} photos came later`);
      for (const [i, photo] of late.entries())
        if (i > 0) assert(photo.at - late[i - 1].at >= MINUTE, "all of them at once");
    },
  },
  {
    name: "the camera hangs and comes back",
    async run(open) {
      const server = new ExamServer();
      const room = await open(server, { camera: "drawn" });
      const warned = async () => (await room.text()).includes("Camera not responding");
      await room.pass(MINUTE, 1_000);
      assert(!(await warned()), "a warning about a camera that works");
      room.cameraHangs = true;
      await room.until(warned, 30_000, "the candidate is not told that the camera hangs");
      const event = () =>
        server.events.find(
          ({ kind, evidence }) => kind === "check_unavailable" && evidence.check === "camera"
        );
      await room.until(event, 2 * MINUTE, "staff are not told that the camera hangs");
      room.cameraHangs = false;
      await room.until(async () => !(await warned()), 30_000, "the warning stays");
      await room.type("// typing");
    },
  },
  ...[
    ["401", { status: 401, body: { detail: "Sign in again" } }],
    [
      "another device",
      { status: 401, body: { detail: { code: "SESSION_DEVICE_MISMATCH", message: "Moved" } } },
    ],
  ].map(([name, refusal]) => ({
    name: `an old answer comes after a newer good one (${name})`,
    async run(open) {
      const server = new ExamServer();
      const room = await open(server);
      await room.pass(MINUTE);
      // Without an answer for a while there is a button that asks at once.
      server.fail("heartbeat", 503);
      const again = room.page.getByRole("button", { name: /^check again$/i });
      await room.until(() => again.isVisible(), 5 * MINUTE, "no way to ask again");
      const before = server.count("heartbeat");
      let release;
      const held = new Promise((resolve) => (release = resolve));
      server.fail("heartbeat", () =>
        server.count("heartbeat") === before + 1 ? held.then(() => refusal) : null
      );
      await room.until(() => server.count("heartbeat") > before, MINUTE, "no heartbeat");
      await again.click();
      const back = async () => !(await room.text()).includes("Reconnecting to the exam server");
      await room.until(back, 5_000, "a good answer changes nothing");
      assert.equal(server.count("heartbeat"), before + 2, "not one old and one newer question");
      const arrived = room.page.waitForResponse(
        (response) => response.url().endsWith("/heartbeat") && response.status() === 401
      );
      release();
      await arrived;
      const asked = server.count("heartbeat");
      for (let i = 0; i < 55; i++) {
        await room.pass(1_000);
        assert(await room.editor.isVisible(), `thrown out by an old answer: ${room.page.url()}`);
      }
      // One is due in every minute. A refusal that counts is checked again.
      assert(server.count("heartbeat") <= asked + 1, "the old refusal is taken seriously");
      await room.type("// typing");
    },
  })),
];

const browser = await playwright[engine].launch(
  engine === "chromium"
    ? {
        headless: true,
        executablePath: process.env.CHROMIUM_PATH || "/usr/bin/google-chrome",
        args: [
          "--no-sandbox",
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
        ],
      }
    : {}
);
let failed = 0;
try {
  for (const { name, knownFault, chromiumOnly, run } of SCENES.filter((scene) =>
    scene.name.includes(only)
  )) {
    // These measure with a tool that only Chromium has.
    if (chromiumOnly && engine !== "chromium") {
      console.log(`LEFT   ${name} (Chromium only)`);
      continue;
    }
    let room;
    let problem = null;
    const started = Date.now();
    try {
      await run(async (server, options, enter = "enter") => {
        room = await Room.create(browser, server, options);
        await room[enter]();
        return room;
      });
      assert.deepEqual(room.errors, [], "errors in the page");
      assert.deepEqual([...room.server.unknown], [], "requests without a fixture");
    } catch (error) {
      problem = error;
    }
    const seconds = `${((Date.now() - started) / 1000).toFixed(0)} s`;
    if (problem)
      await room?.page
        .screenshot({ path: path.join(out, `${name.replace(/[^a-z0-9]+/gi, "-")}.png`) })
        .catch(() => {});
    await room?.context.close();
    if (problem && knownFault?.shows.test(problem.message))
      console.log(
        `KNOWN  ${name} (${knownFault.id}, ${seconds}): ${problem.message.split("\n")[0]}`
      );
    else if (knownFault && !problem) {
      failed += 1;
      console.log(`FIXED? ${name} (${seconds}): take the mark ${knownFault.id} away`);
    } else if (problem) {
      failed += 1;
      console.log(`FAIL   ${name} (${seconds}): ${problem.stack}`);
    } else console.log(`OK     ${name} (${seconds})`);
  }
} finally {
  await browser.close();
}
console.log("Pictures of the failures:", out);
process.exitCode = failed ? 1 : 0;
