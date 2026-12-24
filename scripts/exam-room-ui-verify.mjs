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

/** The exam room of one candidate, entered as setup hands it over. */
class Room {
  constructor(page, server) {
    this.page = page;
    this.server = server;
  }

  static async create(
    browser,
    server,
    { platform = "linux", camera = true, monitors = 1, storage = {} } = {}
  ) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    const room = new Room(page, server);
    room.context = context;
    room.errors = [];
    page.on("pageerror", (error) => room.errors.push(error.message));
    await page.addInitScript(
      ({ CONTEST, SESSION, ATTEMPT, platform, camera, monitors, storage }) => {
        Object.defineProperty(navigator, "platform", { value: platform });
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
          }
          return open(wanted);
        };
        const answers = {
          is_lockdown_engaged: true,
          set_escape_blocked: null,
          get_check_coverage: [],
          count_monitors: monitors,
        };
        const invoke = (command) =>
          command in answers ? Promise.resolve(answers[command]) : new Promise(() => {});
        window.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          invoke,
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        };
        window.__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
      },
      { CONTEST, SESSION, ATTEMPT, platform: PLATFORMS[platform], camera, monitors, storage }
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
      await this.page.clock.runFor(Math.min(left, step));
      this.server.now = await this.page.evaluate(() => Date.now());
      await delay(30);
    }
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
  text() {
    return this.page.evaluate(() => document.body.innerText);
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

const SCENES = [
  {
    name: "drafts cannot be read on a spare computer",
    knownFault: { id: "W-1", shows: /never saw/ },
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
    knownFault: { id: "W-2", shows: /<dialog[^>]*contest-network-dialog/ },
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
    },
  })),
  ...[503, 401, 403, 404, "lost"].map((failure) => ({
    name: `the session cannot be read during a correction (${failure})`,
    knownFault: { id: "W-4", shows: /the room is gone/ },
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
    knownFault: { id: "W-3", shows: /older code took the editor/ },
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
    knownFault: { id: "W-7", shows: /a warning for what staff permitted/ },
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
    knownFault: { id: "W-8", shows: /the camera stays off/ },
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
