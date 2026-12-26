/**
 * The way of a student through every screen of the built app, in one browser:
 * start, sign-in, Home, the door of setup, the exam room, a crash and the way
 * back, finish, Home, own results, Home.
 *
 * Every screen has tests of its own. This one shows that they still lead to each
 * other. Setup itself (camera, face, network) is scripts/onboarding-ui-verify.mjs;
 * here its end is written down the way setup writes it.
 *
 * Run: serve `apps/web/out`, then
 *   PLAYWRIGHT_MODULE=<playwright> node scripts/student-path-ui-verify.mjs http://127.0.0.1:3210
 * STUDENT_PATH_BROWSER=webkit takes the same way in WebKit.
 * Nothing here reaches a real server.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTEMPT, CONTEST, ExamServer, SESSION } from "./exam-room-server.mjs";

const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
/** "webkit" is the engine family of the Mac and Linux apps, "chromium" that of Windows. */
const engine = process.env.STUDENT_PATH_BROWSER || "chromium";
const base = new URL(process.argv[2] || "http://127.0.0.1:3210");
assert(["127.0.0.1", "localhost"].includes(base.hostname), "Local preview required");
const out = process.env.STUDENT_PATH_EVIDENCE_DIR || path.join(tmpdir(), "ams-student-path");
await mkdir(out, { recursive: true });

const STUDENT = "0a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5e";
// The app reads the student's id from the first part of the token.
const TOKEN = `${Buffer.from(JSON.stringify({ sub: STUDENT })).toString("base64url")}.fixture`;
const WAIT = { timeout: 15_000 };
const server = new ExamServer();
const signIns = [];

/** What the walk needs beyond the exam room. Undefined: the exam room's own server answers. */
const answers = async (method, at, body) => {
  if (at === "/login") {
    signIns.push(body);
    return {
      token: TOKEN,
      expires_in: 43_200,
      server_time: new Date(server.now).toISOString(),
      user: { uid: STUDENT, display_name: "Asha Verma", username: "asha" },
      contest: null,
    };
  }
  if (at === "/contests") return [(await server.answer("GET", `/contests/${CONTEST}`)).body];
  // Setup checks that the server answered this very attempt.
  if (at === "/sessions" && method === "POST")
    return {
      ...(await server.answer(method, at, body)).body,
      entry_attempt_id: body.entry_attempt_id,
    };
  if (at === `/sessions/${SESSION}/resume-request`) return null;
  if (at === `/sessions/${SESSION}/finish` || at === `/contests/${CONTEST}/session`) {
    if (at.endsWith("/finish")) server.sessionStatus = "submitted";
    return (await server.answer("GET", `/sessions/${SESSION}`)).body;
  }
  return undefined;
};

const browser = await playwright[engine].launch({
  headless: true,
  ...(engine === "chromium"
    ? {
        executablePath: process.env.CHROMIUM_PATH || "/usr/bin/google-chrome",
        args: [
          "--no-sandbox",
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
        ],
      }
    : { executablePath: process.env.WEBKIT_PATH || undefined }),
});
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.addInitScript(() => {
  Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
  // The computer: locked in the room, and everything given back at the end.
  const native = {
    get_platform: { os: "linux" },
    is_lockdown_engaged: true,
    set_escape_blocked: null,
    get_check_coverage: [],
    count_monitors: 1,
    unlock_desktop: null,
    disable_keyboard_intercept: null,
    disable_network_lockdown: null,
    get_lockdown_restore_status: { pending: false, items: [] },
  };
  const invoke = (command) =>
    command in native ? Promise.resolve(native[command]) : new Promise(() => {});
  const nothing = async () => null;
  const shell = {
    setFullscreen: nothing,
    setSimpleFullscreen: nothing,
    setAlwaysOnTop: nothing,
    setDecorations: nothing,
    onCloseRequested: async () => () => {},
    listen: async () => () => {},
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  };
  window.__TAURI__ = {
    core: { invoke },
    event: { listen: async () => () => {} },
    window: { getCurrentWindow: () => shell },
  };
});
await page.route("**/*", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (/^\/(mediapipe|models|tfjs-wasm)\//.test(url.pathname)) return route.abort();
  const from = url.pathname.indexOf("/participant/");
  if (from < 0) return url.origin === base.origin ? route.continue() : route.abort();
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
  const at = url.pathname.slice(from + "/participant".length);
  const own = await answers(request.method(), at, body);
  const reply =
    own === undefined
      ? await server.answer(request.method(), at, body)
      : { status: 200, body: own };
  await route
    .fulfill({
      status: reply.status,
      headers,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    })
    .catch(() => {});
});
await page.routeWebSocket("**/*", (socket) => socket.close());
await page.clock.install({ time: server.now });

const button = (name) => page.getByRole("button", { name }).first();
const arrive = async (at) => {
  await page.waitForFunction((at) => location.pathname.replace(/\/$/, "") === at, at, WAIT);
  // Home says so in its address when the computer was not given back whole.
  assert(!page.url().includes("restore=pending"), "the device was not released");
};
/** Setup's own last step: the record that lets this student into the room. */
const finishSetup = () =>
  page.evaluate(
    ({ CONTEST, SESSION, ATTEMPT }) => {
      const active = { id: SESSION, contest_id: CONTEST, contest_title: "Fixture" };
      const handoff = { contestId: CONTEST, sessionId: SESSION, entryAttemptId: ATTEMPT };
      localStorage.setItem("ams_active_session", JSON.stringify(active));
      sessionStorage.setItem(
        "ams_setup_entry_attempt",
        JSON.stringify({ contestId: CONTEST, id: ATTEMPT })
      );
      sessionStorage.setItem("ams_completed_setup_handoff", JSON.stringify(handoff));
    },
    { CONTEST, SESSION, ATTEMPT }
  );
const openRoom = async () => {
  await finishSetup();
  await page.goto(`${base.origin}/session/contest/?contestId=${CONTEST}`);
  await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
};

const STEPS = {
  "the start screen leads a signed-out student to sign-in": async () => {
    await page.goto(`${base.origin}/`);
    await arrive("/login");
  },
  // The form writes a password the way it stands on the slip: XXXX-XXXX-XXXX.
  "login ID and password open Home, with one request": async () => {
    await page.locator("#login-id").fill("asha");
    await page.locator("#login-password").fill("FAKE-SLIP-PASS");
    await page.locator("button[type=submit]").click();
    await arrive("/home");
    await page.getByText("Failing server fixture").first().waitFor(WAIT);
    assert.deepEqual(signIns, [{ login_id: "asha", password: "FAKE-SLIP-PASS" }]);
  },
  "Enter opens setup": async () => {
    await page
      .locator("[data-dashboard-contest] button", { hasText: /enter/i })
      .first()
      .click(WAIT);
    await arrive("/session/onboarding");
    await button(/begin setup/i).waitFor(WAIT);
  },
  "typed code is on this device at once": async () => {
    await openRoom();
    await page.locator(".cm-content").first().click();
    await page.keyboard.type("// my work");
    await page.waitForFunction(
      (SESSION) =>
        Object.entries(localStorage).some(
          ([key, value]) => key.includes(SESSION) && value.includes("my work")
        ),
      SESSION,
      { timeout: 2_000 }
    );
  },
  "after a crash the app starts on Home, and Resume leads back to the code": async () => {
    // A killed app keeps localStorage and loses sessionStorage.
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`${base.origin}/`);
    await arrive("/home");
    await button("Resume Active Session").click(WAIT);
    await arrive("/session/onboarding");
    await openRoom();
    await page.locator(".cm-content", { hasText: "my work" }).first().waitFor(WAIT);
  },
  "a finished contest leads Home": async () => {
    await button(/review and finish/i).click(WAIT);
    await button(/finish and exit/i).click(WAIT);
    await button(/back to home/i).click(WAIT);
    await arrive("/home");
    assert.equal(server.sessionStatus, "submitted");
  },
  "Home shows the student's results, and they lead Home": async () => {
    await page
      .locator("[data-dashboard-contest]")
      .getByRole("button", { name: "View my submissions" })
      .first()
      .click(WAIT);
    await arrive("/results");
    await page.getByText("Latest attempt per problem").waitFor(WAIT);
    await button(/home/i).click(WAIT);
    await arrive("/home");
  },
};
try {
  for (const [name, run] of Object.entries(STEPS)) {
    const started = Date.now();
    await run();
    assert.deepEqual(errors, [], "errors in the page");
    console.log(`OK     ${name} (${Date.now() - started} ms)`);
  }
  assert.deepEqual([...server.unknown], [], "requests without a fixture");
} catch (error) {
  // One step stands on the one before: the first failure ends the walk.
  await page.screenshot({ path: path.join(out, `failed-${engine}.png`) }).catch(() => {});
  console.log(`FAIL   at ${new URL(page.url()).pathname}: ${error.stack}`);
  console.log(await page.evaluate(() => document.body.innerText.slice(0, 1_500)).catch(String));
  process.exitCode = 1;
} finally {
  await browser.close();
}
