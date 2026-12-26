/**
 * The hints of the problem list, with a real pointer and real keys: no hint may lie
 * over something that is pressed next. Runs the exported room, in Chromium or WebKit.
 *
 *   node scripts/question-rail-ui-verify.mjs http://127.0.0.1:3210
 *
 * QUESTION_RAIL_BROWSER=webkit uses the engine family of the Mac and Linux apps.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ATTEMPT, CONTEST, ExamServer, SESSION } from "./exam-room-server.mjs";

const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.QUESTION_RAIL_BROWSER || "chromium";
const base = new URL(process.argv[2] || "http://127.0.0.1:3210");
assert(["127.0.0.1", "localhost"].includes(base.hostname), "Local preview required");
const LONG = "The very long and winding name of a problem about shortest paths in weighted graphs";
const TITLES = [
  ...["Sums", LONG, "Paths", "Trees", LONG, "Queues", "Strings", LONG, "Games", "Flows"],
  ...["Primes", LONG],
];
const letter = (i) => String.fromCharCode(65 + i);

/** The fixture's two problems, as many as there are titles. */
function widen(body) {
  const paper = body?.contest ?? body;
  if (!Array.isArray(paper?.problems)) return body;
  const [first] = paper.problems;
  const all = (one) =>
    TITLES.map((title, i) => ({ ...one, label: letter(i), title: `${letter(i)}. ${title}` }));
  const contest = { ...paper, problems: all(first) };
  if (!body.contest) return contest;
  const [{ problem }] = body.problems;
  return { contest, problems: all(problem).map((one) => ({ label: one.label, problem: one })) };
}

async function openRoom(browser, viewport) {
  const server = new ExamServer();
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.addInitScript(
    ({ CONTEST, SESSION, ATTEMPT }) => {
      Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
      localStorage.setItem("ams_participant_token_v5", "fixture-not-a-real-token");
      localStorage.setItem(
        "ams_participant_token_expires_at_v5",
        String(Date.now() + 12 * 3600_000)
      );
      const attempt = { contestId: CONTEST, id: ATTEMPT };
      const handoff = { contestId: CONTEST, sessionId: SESSION, entryAttemptId: ATTEMPT };
      localStorage.setItem(
        "ams_active_session",
        JSON.stringify({ id: SESSION, contest_id: CONTEST, contest_title: "Fixture" })
      );
      sessionStorage.setItem("ams_setup_entry_attempt", JSON.stringify(attempt));
      sessionStorage.setItem("ams_completed_setup_handoff", JSON.stringify(handoff));
      const native = {
        is_lockdown_engaged: true,
        set_escape_blocked: null,
        get_check_coverage: [],
        count_monitors: 1,
      };
      const invoke = (command) =>
        command in native ? Promise.resolve(native[command]) : new Promise(() => {});
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke,
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      };
      window.__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
    },
    { CONTEST, SESSION, ATTEMPT }
  );
  await page.route("**/*", async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (/^\/(mediapipe|models|tfjs-wasm)\//.test(pathname)) return route.abort();
    const at = pathname.indexOf("/participant/");
    if (at < 0) return origin === base.origin ? route.continue() : route.abort();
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
    const path = pathname.slice(at + "/participant".length);
    const reply = await server.answer(request.method(), path, body);
    await route.fulfill({ status: reply.status, headers, json: widen(reply.body) }).catch(() => {});
  });
  await page.routeWebSocket("**/*", (socket) => socket.close());
  await page.clock.install({ time: server.now });
  await page.goto(`${base.origin}/session/contest/?contestId=${CONTEST}`);
  await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
  return page;
}

const rail = (page) => page.locator(".contest-question-rail");
/** The hint that is open, and the buttons it lies over, but its own. */
const look = (page) =>
  page.evaluate(() => {
    const hint = [...document.querySelectorAll("[role=tooltip]")].find((one) => one.offsetWidth);
    if (!hint) return null;
    const over = hint.getBoundingClientRect();
    const covered = [...document.querySelectorAll("button, a, select, [role=tab]")]
      .filter((button) => {
        const box = button.getBoundingClientRect();
        if (!box.width || button.matches(":hover, :focus-visible")) return false;
        return (
          Math.min(box.right, over.right) - Math.max(box.left, over.left) > 1 &&
          Math.min(box.bottom, over.bottom) - Math.max(box.top, over.top) > 1
        );
      })
      .map((button) => button.getAttribute("aria-label") || button.innerText);
    const { left, top, right, bottom } = over;
    const at = [left, top];
    const inside = left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
    return { text: hint.innerText, covered, inside, at };
  });
/** Until a hint is there (with this text, if one is given), or gone. */
async function hint(page, there, text) {
  let seen;
  for (let i = 0; i < 40; i++) {
    seen = await look(page);
    if (Boolean(seen) === there && (text ?? seen?.text) === seen?.text) return seen;
    await delay(50);
  }
  return assert.fail(`expected ${there ? (text ?? "a hint") : "no hint"}, found ${seen?.text}`);
}
const middle = ({ x, y, width, height }) => [x + width / 2, y + height / 2];
const name = (button) => button.getAttribute("aria-label");

/** Rests on each button of the list, then goes straight to the one above and presses it. */
async function upTheList(page) {
  const problems = rail(page).locator(".contest-question-button");
  assert.equal(await problems.count(), TITLES.length);
  const faults = [];
  const buttons = await rail(page).locator("button").all();
  for (const button of buttons) {
    await button.scrollIntoViewIfNeeded();
    await page.mouse.move(700, 400);
    await hint(page, false);
    await page.mouse.move(...middle(await button.boundingBox()));
    // Its place counts once it has stopped moving.
    let last;
    let seen = await hint(page, true);
    while (JSON.stringify(last) !== JSON.stringify(seen)) {
      last = seen;
      await delay(100);
      seen = await hint(page, true);
    }
    for (const covered of seen.covered) faults.push(`"${seen.text}" lies over "${covered}"`);
    if (!seen.inside) faults.push(`"${seen.text}" is cut off`);
  }
  for (let i = TITLES.length - 1; i > 0; i--) {
    await problems.nth(i).scrollIntoViewIfNeeded();
    const [x, y] = middle(await problems.nth(i).boundingBox());
    await page.mouse.move(700, 400);
    await hint(page, false);
    await page.mouse.move(x, y);
    await hint(page, true);
    await problems.nth(i - 1).scrollIntoViewIfNeeded();
    const [toX, toY] = middle(await problems.nth(i - 1).boundingBox());
    await page.mouse.move(toX, toY, { steps: 10 });
    await page.mouse.down();
    await page.mouse.up();
    await delay(100);
    if ((await problems.nth(i - 1).getAttribute("aria-current")) !== "page")
      faults.push(`the press on ${letter(i - 1)} after a rest on ${letter(i)} is lost`);
  }
  assert.deepEqual(faults, []);
}

/** With Tab through the list: the hint comes and goes with the focus, the name is read once. */
async function byKeyboard(page) {
  await page.mouse.move(700, 400);
  await hint(page, false);
  await rail(page).locator("button").first().focus();
  const focused = page.locator(":focus");
  while (!(await focused.getAttribute("class")).includes("contest-question-button"))
    await page.keyboard.press("Tab");
  for (const i of [0, 1, 2]) {
    const said = await name(focused);
    assert(said.startsWith(`${letter(i)}. ${TITLES[i]} · `), said);
    await hint(page, true, said);
    const read = await focused.evaluate((button) =>
      (button.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent)
        .filter(Boolean)
    );
    assert.deepEqual(read, [], "the name is read twice");
    await page.keyboard.press("Tab");
  }
  await page.locator(".cm-content").first().focus();
  await hint(page, false);
}

/**
 * Presses the button that folds the list, both ways, and leaves it. WebKit tells a button
 * nothing about a pointer that leaves once the press has taken the icon under it away.
 */
async function foldAndLeave(page) {
  const button = rail(page).locator("button").first();
  const faults = [];
  const fault = (error) => faults.push(error.message);
  for (let i = 0; i < 2; i++) {
    const before = await name(button);
    const icon = await button.locator("svg").elementHandle();
    await page.mouse.move(...middle(await button.boundingBox()));
    await hint(page, true, before).catch(fault);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction(
      (before) =>
        document.querySelector(".contest-question-rail button").getAttribute("aria-label") !==
        before,
      before
    );
    if (!(await icon.evaluate((one) => one.isConnected)))
      faults.push(`the press on "${before}" takes the icon under the pointer away`);
    await page.mouse.move(700, 400);
    await hint(page, false).catch(fault);
  }
  assert.deepEqual(faults, []);
}

/**
 * The pointer is over each button itself, not over its icon. Many change the icon at a
 * press, as the microphone does, and then the same happens as with the fold button.
 */
async function overTheButton(page, list) {
  const { names, faults } = await page.evaluate(() => {
    const names = [];
    const faults = [];
    for (const icon of document.querySelectorAll("button svg")) {
      const button = icon.closest("button");
      const { x, y, width, height } = icon.getBoundingClientRect();
      const there = document.elementFromPoint(x + width / 2, y + height / 2);
      if (!width || !button.contains(there)) continue;
      const name = button.getAttribute("aria-label") || button.innerText;
      names.push(name);
      if (icon.contains(there)) faults.push(`over the icon of "${name}"`);
    }
    return { names, faults };
  });
  const wanted = [/theme$/, /questions list$/];
  // The camera's picture and its buttons are there while the list is wide.
  if (list === "wide") wanted.push(/microphone/, /camera/);
  for (const one of wanted)
    assert(
      names.some((name) => one.test(name)),
      `${one} is not there: ${names}`
    );
  assert.deepEqual(faults, []);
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
let failed = 0;
try {
  for (const viewport of [
    { width: 1366, height: 768 },
    { width: 1024, height: 600 },
  ]) {
    const page = await openRoom(browser, viewport);
    for (const list of ["wide", "narrow"]) {
      if (list === "narrow") {
        await rail(page).getByRole("button", { name: "Collapse questions list" }).click();
        await rail(page).getByRole("button", { name: "Expand questions list" }).waitFor();
      }
      const scenes = {
        pointer: upTheList,
        keyboard: byKeyboard,
        "fold and leave": foldAndLeave,
        icons: overTheButton,
      };
      for (const [what, run] of Object.entries(scenes)) {
        const scene = `${engine}, ${viewport.width} x ${viewport.height}, ${list} list, ${what}`;
        try {
          await run(page, list);
          console.log(`OK     ${scene}`);
        } catch (error) {
          failed++;
          console.log(`FAIL   ${scene}: ${error.stack}`);
        }
      }
    }
    await page.context().close();
  }
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
