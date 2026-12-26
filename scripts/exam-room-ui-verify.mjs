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
 *
 * A scene with `knownFault` shows a fault that is not fixed yet: it is expected
 * to fail with that message, and the run fails as soon as it does not, so that
 * the mark goes with the fix. Nothing here reaches a real server.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTEMPT, CONTEST, ExamServer, SESSION } from "./exam-room-server.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const base = new URL(process.argv[2] || "http://127.0.0.1:3210");
assert(["127.0.0.1", "localhost"].includes(base.hostname), "Local preview required");
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : "";
const out = process.env.EXAM_ROOM_EVIDENCE_DIR || path.join(tmpdir(), "ams-exam-room-ui");
await mkdir(out, { recursive: true });

const PLATFORMS = { windows: "Win32", linux: "Linux x86_64", macos: "MacIntel" };
const MINUTE = 60_000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The exam room of one candidate, entered as setup hands it over.
 *
 * `camera`: true is the browser's own test camera, false is none, and "drawn"
 * is one that gives a picture only when `pass` draws it, so it can hang.
 * `desktop` holds the answers of the native side; other commands never answer.
 */
class Room {
  constructor(page, server) {
    this.page = page;
    this.server = server;
  }

  static async create(
    browser,
    server,
    { platform = "linux", camera = true, monitors = 1, desktop = {}, storage = {} } = {}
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
        const invoke = (command, args) => {
          window.__native.push(JSON.stringify([command, args ?? null]));
          return command in answers ? Promise.resolve(answers[command]) : new Promise(() => {});
        };
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke,
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        };
        window.__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
      },
      {
        ...{ CONTEST, SESSION, ATTEMPT, camera, monitors, desktop, storage },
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

  get editor() {
    return this.page.locator(".cm-content").first();
  }
  code() {
    return this.editor.innerText();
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

const sum = (numbers) => numbers.reduce((total, n) => total + n, 0);
/**
 * What one key and one quiet minute may cost: just above what they cost now. A change
 * that makes them cheaper lowers its number here, so that the gain cannot get lost.
 */
const WORK = {
  commitsPerKey: 2.5,
  componentsPerKey: 345,
  layoutsPerKey: 11,
  roomDrawsPerQuietMinute: 13,
};
/** A draw of this many components is one of the whole room (about 240 to 350). */
const WHOLE_ROOM = 150;

const SCENES = [
  {
    name: "one key press costs a bounded amount of drawing",
    async run(open) {
      const room = await open(serverWithWork());
      await room.pass(6_000, 1_000);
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
      await room.page.evaluate(() => (window.__camera.there = true));
      await room.pass(MINUTE);
      assert(
        await room.page.evaluate(() => Boolean(document.querySelector("video")?.srcObject)),
        "the camera stays off"
      );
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
      const room = await open(server);
      await room.pass(11 * MINUTE);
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
      const room = await open(server);
      await room.pass(3 * MINUTE);
      const numbers = () =>
        server.photos.filter(({ kind }) => kind === "interval").map(({ sequence }) => sequence);
      const before = numbers().length;
      server.fail("photo", "lost");
      await room.pass(6 * MINUTE);
      assert.equal(numbers().length, before, "the server took no photo meanwhile");
      server.heal("photo");
      await room.pass(9 * MINUTE);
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

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || "/usr/bin/google-chrome",
  args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
let failed = 0;
try {
  for (const { name, knownFault, run } of SCENES.filter((scene) => scene.name.includes(only))) {
    let room;
    let problem = null;
    const started = Date.now();
    try {
      await run(async (server, options) => {
        room = await Room.create(browser, server, options);
        await room.enter();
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
