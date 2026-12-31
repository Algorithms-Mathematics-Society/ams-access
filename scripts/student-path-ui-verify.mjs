/**
 * The way of a student through every screen of the built app, in one browser:
 * start, sign-in, Home, the door of setup, the exam room, a crash and the way
 * back, finish, Home, own results, Home. A second student signs in with a code
 * from an email, on a server that offers it, and does not get in at once. A third
 * has a network so slow that the login ID form is there first.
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
import { mkdir, readFile } from "node:fs/promises";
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
const { version: APP } = JSON.parse(
  await readFile(new URL("../apps/web/package.json", import.meta.url), "utf8")
);
/** The code in the email. Any other is wrong. */
const CODE = "12345678";
/** All walks: one server, one student and one window for each. */
let server;
let signIns;
let refuseSignIn;
let held;
let heldVersion;
let context;
let page;
let errors;

/** What the walk needs beyond the exam room. Undefined: the exam room's own server answers. */
const answers = async (method, at, body) => {
  const signedIn = {
    token: TOKEN,
    expires_in: 43_200,
    server_time: new Date(server.now).toISOString(),
    user: { uid: STUDENT, display_name: "Asha Verma", username: "asha" },
    contest: null,
  };
  if (at === "/login") {
    signIns.push(body);
    return signedIn;
  }
  if (at === "/email-code" || at === "/email-login") {
    signIns.push(body);
    await held;
    if (refuseSignIn) return refuseSignIn;
    if (at === "/email-code")
      return { challenge_id: "challenge-1", expires_in: 600, resend_after: 60 };
    if (body.code === CODE) return signedIn;
    return new Refusal(401, "That code is wrong or has expired.");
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

/** Said by the server instead of an answer, with the seconds to wait if there are any. */
class Refusal {
  constructor(status, detail, wait) {
    Object.assign(this, { status, body: { detail }, wait });
  }
}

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
/** A fresh computer in front of a fresh server. */
async function sitDown({ emailSignIn }) {
  server = new ExamServer();
  signIns = [];
  refuseSignIn = null;
  held = null;
  heldVersion = null;
  context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  page = await context.newPage();
  errors = [];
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
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "*",
      "Access-Control-Expose-Headers": "Retry-After",
    };
    if (emailSignIn && url.pathname === "/client/version") {
      const json = { minimum: "", latest: APP, download_url: "", email_sign_in: true };
      await heldVersion;
      // The app may have stopped waiting for this one.
      return route.fulfill({ headers, json }).catch(() => {});
    }
    const from = url.pathname.indexOf("/participant/");
    if (from < 0) return url.origin === base.origin ? route.continue() : route.abort();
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
        : own instanceof Refusal
          ? own
          : { status: 200, body: own };
    await route
      .fulfill({
        status: reply.status,
        headers: reply.wait ? { ...headers, "Retry-After": String(reply.wait) } : headers,
        contentType: "application/json",
        body: JSON.stringify(reply.body),
      })
      .catch(() => {});
  });
  await page.routeWebSocket("**/*", (socket) => socket.close());
  await page.clock.install({ time: server.now });
}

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

/** Presses the main button like somebody in a hurry: again at once, and Enter while
 * the server has not answered yet. */
const pressInAHurry = async (field) => {
  let answer;
  held = new Promise((resolve) => (answer = resolve));
  await page.locator("button[type=submit]").evaluate((submit) => {
    submit.click();
    submit.click();
  });
  await page.locator(field).press("Enter");
  answer();
};
/** The main button counts down to `label` and does nothing until then. */
const waitOut = async (seconds, field, label) => {
  const asked = signIns.length;
  await button(/^Try again in \d+s$/).waitFor(WAIT);
  await page.clock.runFor((seconds - 10) * 1000);
  assert(await button(/^Try again in \d+s$/).isDisabled(), "the wait is over too soon");
  await page.locator(field).press("Enter");
  assert.equal(signIns.length, asked, "asked again before the time was up");
  await page.clock.runFor(10_000);
  await page.getByRole("button", { name: label, exact: true }).waitFor(WAIT);
  refuseSignIn = null;
};
const ADDRESS = "asha@college.example";
const TOO_MANY = "Too many sign-in attempts. Wait and try again, or ask staff for help.";
const alertSays = (text) => page.getByRole("alert").filter({ hasText: text }).waitFor(WAIT);

const EMAIL_STEPS = {
  "a server that offers it is asked for a code by email": async () => {
    await page.goto(`${base.origin}/`);
    await arrive("/login");
    await page.locator("#login-email").waitFor(WAIT);
    assert.equal(await page.locator("#login-password").count(), 0, "both forms at once");
  },
  "too many people ask for codes: the wait is told and kept, the address stays": async () => {
    refuseSignIn = new Refusal(429, TOO_MANY, 40);
    await page.locator("#login-email").fill(ADDRESS);
    await pressInAHurry("#login-email");
    await alertSays(TOO_MANY);
    assert.deepEqual(signIns, [{ email: ADDRESS }]);
    await waitOut(40, "#login-email", "Send code");
    assert.equal(await page.locator("#login-email").inputValue(), ADDRESS);
    await pressInAHurry("#login-email");
    await page.locator("#login-code").waitFor(WAIT);
    assert.deepEqual(signIns.splice(0), [{ email: ADDRESS }, { email: ADDRESS }]);
  },
  "a wrong code is told, once, and the address stays": async () => {
    await page.locator("#login-code").pressSequentially("8765 4321");
    await pressInAHurry("#login-code");
    await alertSays("That code is wrong or has expired. Check it against the newest email");
    assert.deepEqual(signIns.splice(0), [{ challenge_id: "challenge-1", code: "87654321" }]);
    await page.getByText(ADDRESS, { exact: true }).waitFor(WAIT);
    await arrive("/login");
    const kept = await page.evaluate(() => Object.keys(localStorage).join());
    assert(!kept.includes("participant_token"), `signed in with a wrong code: ${kept}`);
  },
  "too many tries: the wait is told and kept, the address stays": async () => {
    refuseSignIn = new Refusal(429, TOO_MANY, 30);
    // The wrong code is selected: typing replaces it.
    await page.keyboard.type(CODE);
    await pressInAHurry("#login-code");
    await alertSays(TOO_MANY);
    assert.deepEqual(signIns.splice(0), [{ challenge_id: "challenge-1", code: CODE }]);
    await waitOut(30, "#login-code", "Sign in");
    await page.getByText(ADDRESS, { exact: true }).waitFor(WAIT);
  },
  "the right code opens Home, with one request, and a new start asks who sits here": async () => {
    await pressInAHurry("#login-code");
    await arrive("/home");
    await page.getByText("Failing server fixture").first().waitFor(WAIT);
    assert.deepEqual(signIns, [{ challenge_id: "challenge-1", code: CODE }]);
    await page.goto(`${base.origin}/`);
    await page.getByText("Continue as Asha Verma?").waitFor(WAIT);
    await page.getByRole("button", { name: "Continue", exact: true }).click(WAIT);
    await arrive("/home");
  },
};
/** Opens the app on a server that says nothing yet, until the login ID form shows.
 * Returns what lets the answer through. */
const openTooEarly = async () => {
  let answer;
  heldVersion = new Promise((resolve) => (answer = resolve));
  await page.goto(`${base.origin}/`);
  await arrive("/login");
  await page.locator("#login-id").waitFor(WAIT);
  return answer;
};
const SLOW_STEPS = {
  "an answer that comes late brings the email form to a screen nobody has used": async () => {
    const answer = await openTooEarly();
    answer();
    await page.locator("#login-email:focus").waitFor(WAIT);
    assert.equal(await page.locator("#login-id").count(), 0, "both forms at once");
  },
  "a login ID that is being typed stays, and the way by email is offered under it": async () => {
    const answer = await openTooEarly();
    await page.locator("#login-id").pressSequentially("ash");
    answer();
    await button("Use your email instead").waitFor(WAIT);
    await page.keyboard.type("a");
    assert.equal(await page.locator("#login-id:focus").inputValue(), "asha");
  },
  "an open help window keeps the focus": async () => {
    const answer = await openTooEarly();
    await button("Can't sign in? Get help").click(WAIT);
    const email = page.getByRole("dialog").getByLabel(/^Email/);
    await email.click(WAIT);
    answer();
    await page.getByText("Use your email instead").waitFor({ ...WAIT, state: "attached" });
    await page.keyboard.type("a");
    assert.equal(await email.inputValue(), "a");
  },
};
const SLIP_STEPS = {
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
    // Leaving while setup still loads would cut its requests, and WebKit reports that.
    await button(/begin setup/i).waitFor(WAIT);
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
const WALKS = Object.entries({ slip: SLIP_STEPS, email: EMAIL_STEPS, slow: SLOW_STEPS });
try {
  for (const [walk, steps] of WALKS) {
    await sitDown({ emailSignIn: walk !== "slip" });
    for (const [name, run] of Object.entries(steps)) {
      const started = Date.now();
      await run();
      assert.deepEqual(errors, [], "errors in the page");
      console.log(`OK     ${name} (${Date.now() - started} ms)`);
    }
    assert.deepEqual([...server.unknown], [], "requests without a fixture");
    await context.close();
  }
} catch (error) {
  // One step stands on the one before: the first failure ends the run.
  await page.screenshot({ path: path.join(out, `failed-${engine}.png`) }).catch(() => {});
  console.log(`FAIL   at ${new URL(page.url()).pathname}: ${error.stack}`);
  console.log(await page.evaluate(() => document.body.innerText.slice(0, 1_500)).catch(String));
  process.exitCode = 1;
} finally {
  await browser.close();
}
