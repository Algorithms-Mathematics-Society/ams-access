/**
 * The screens a student sees, in the window sizes students have, in both themes: nothing
 * cut, covered, out of reach or unreadable (the rules are in layout-probe.mjs).
 *
 *   PLAYWRIGHT_MODULE=<playwright> node scripts/layout-ui-verify.mjs http://127.0.0.1:3210
 *
 * `--only <text>` runs the scenes whose name contains the text. LAYOUT_BROWSER=webkit uses
 * the engine family of the Mac and Linux apps. LAYOUT_EVIDENCE_DIR gets a picture of each.
 * The app is the exported one, every answer is made up, and nothing leaves the computer.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { installDashboardFixtures } from "./dashboard-ui-fixtures.mjs";
import { ExamServer } from "./exam-room-server.mjs";
import { audit } from "./layout-probe.mjs";
import { openRoom } from "./long-paper-room.mjs";
import { showStage } from "./setup-stage.mjs";
import { installFixtures } from "./theme-p0-fixtures.mjs";

const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.LAYOUT_BROWSER || "chromium";
const base = new URL(process.argv[2] || "http://127.0.0.1:3210");
assert(["127.0.0.1", "localhost"].includes(base.hostname), "Local preview required");
const only = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : "";
const out = process.env.LAYOUT_EVIDENCE_DIR || path.join(tmpdir(), "ams-layout-ui");
await mkdir(out, { recursive: true });

// A laptop as it comes, a small one, and the first with Windows at 150 %.
const SIZES = [
  { width: 1366, height: 768 },
  { width: 1024, height: 640 },
  { width: 911, height: 512 },
];
const LONG = "The very long and winding name of a problem about shortest paths in weighted graphs";
const TITLES = Array.from({ length: 26 }, (_, i) => (i % 3 === 1 ? LONG : `Problem ${i + 1}`));

// Lists as authors write them, and as they come out of a converted statement.
const LISTS = `Given are:

- the boxes,
  - each with a weight,
    - in grams.

Do this:

1. Read the input.
2. Sort it:
   - by weight,
   - then by name.
3. Repeat step 2.

Then go on:

5. Print the sum.
6. Stop.

The last steps:

98. Close the file.
99. Flush.
100. End.

<ol type="A"><li>Alpha</li><li>Beta</li></ol>
<ol type="a"><li>alpha</li></ol>
<ol type="I"><li>One</li></ol>
<ol type="i"><li>one</li></ol>`;
const MARKS =
  "disc circle square decimal circle decimal decimal upper-alpha lower-alpha upper-roman lower-roman";

/** Every list of the statement has the marks its author meant, and none is cut off. */
const listMarks = (page) =>
  page.evaluate((marks) => {
    const lists = [...document.querySelectorAll(".pb-body :is(ul,ol)")];
    const pane = document.querySelector(".pb-body").parentElement.closest(".contest-problem-pane");
    const pen = document.createElement("canvas").getContext("2d");
    const wrong = [];
    const seen = lists.map((list) => getComputedStyle(list.firstElementChild).listStyleType);
    if (seen.join(" ") !== marks) wrong.push(`the lists have ${seen.join(" ")}`);
    if (lists[5]?.start !== 5) wrong.push(`the second numbered list starts at ${lists[5]?.start}`);
    for (const list of lists.filter((one) => one.tagName === "OL")) {
      const { font } = getComputedStyle(list);
      pen.font = font;
      const last = `${list.start + list.children.length - 1}. `;
      const left = list.firstElementChild.getBoundingClientRect().left;
      const room = left - pane.getBoundingClientRect().left;
      if (pen.measureText(last).width > room) wrong.push(`"${last}" has ${Math.round(room)} px`);
    }
    return wrong;
  }, MARKS);

/** A page outside the exam room, with the made-up answers of a normal day. */
async function openPage(browser, theme, route, { before, fixtures = [] } = {}) {
  const page = await (await browser.newContext({ viewport: SIZES[0] })).newPage();
  await page.route("**/*", (request) => {
    const { origin, pathname } = new URL(request.request().url());
    const ours = origin === base.origin && !pathname.includes("/participant/");
    return ours ? request.continue() : request.abort();
  });
  await page.routeWebSocket("**/*", (socket) => socket.close());
  const config = { origin: base.origin, theme, mode: "normal" };
  for (const install of [installFixtures, installDashboardFixtures, ...fixtures])
    await page.addInitScript(install, config);
  if (before) await page.addInitScript(before);
  await page.goto(base.origin + route);
  return page;
}
/** The camera is still opening. Headless WebKit has no media devices at all. */
const camera = () =>
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      getUserMedia: () => new Promise(() => {}),
      enumerateDevices: async () => [{ kind: "videoinput", deviceId: "one", label: "Camera" }],
      addEventListener() {},
      removeEventListener() {},
    },
  });
const room = (browser, theme, options) =>
  openRoom(browser, base, { viewport: SIZES[0], titles: TITLES.slice(0, 3), theme, ...options });
const text = (page, words) =>
  page.getByText(words).first().waitFor({ state: "attached", timeout: 20_000 });
/** Something the student needs is on the screen before anybody scrolls. */
const inView = (page, what, selector, pixels) =>
  page.evaluate(
    ({ what, selector, pixels }) => {
      const { top, height } = document.querySelector(selector).getBoundingClientRect();
      const seen = Math.min(innerHeight, top + height) - top;
      return top >= 0 && seen >= Math.min(height, pixels)
        ? []
        : [`${what} is ${Math.round(top)} px down`];
    },
    { what, selector, pixels }
  );

/** The wheel and the keyboard both lead to the end of a page with much text. */
async function reachesTheEnd(page, end) {
  const gap = () =>
    page
      .locator(end)
      .last()
      .evaluate((one) => {
        const { top, bottom } = one.getBoundingClientRect();
        return Math.round(top < 0 ? top : Math.max(0, bottom - innerHeight));
      });
  const settled = async () => {
    for (let i = 0; i < 20 && (await gap()); i++) await delay(150);
    return gap();
  };
  const wrong = [];
  await page.locator("main").evaluate((main) => main.scrollTo({ top: 0, behavior: "instant" }));
  await page.mouse.move(200, 300);
  await page.mouse.wheel(0, 50_000);
  if (await settled()) wrong.push(`the wheel stops ${await gap()} px before the end`);
  await page.locator("main").evaluate((main) => main.scrollTo({ top: 0, behavior: "instant" }));
  await page.locator("main").focus();
  await page.keyboard.press("End");
  if (await settled()) wrong.push(`the End key stops ${await gap()} px before the end`);
  return wrong;
}

/** With more text than the window has room for, its first and its last part can be reached. */
async function tallerStillFits(frame) {
  const seen = (end) =>
    frame.evaluate((box, end) => {
      const more = document.createElement("div");
      more.style.cssText = "flex:none;height:150vh";
      box.insertBefore(more, box.children[1]);
      box.scrollTo({ top: end ? box.scrollHeight : 0, behavior: "instant" });
      const part = end ? box.lastElementChild : box.firstElementChild;
      const { top, bottom } = part.getBoundingClientRect();
      more.remove();
      return top >= 0 && bottom <= innerHeight;
    }, end);
  return [
    ...((await seen(false)) ? [] : ["the first line is out of reach"]),
    ...((await seen(true)) ? [] : ["the last button is out of reach"]),
  ];
}

/** A step of setup on Windows that tells about a setting, and how to go on. */
async function told(browser, theme, setup, stage, title) {
  const windows = () => {
    Object.defineProperty(navigator, "platform", { value: "Win32" });
    // The words of packages/core-rs/src/exam/mod.rs.
    const answers = {
      get_platform: { os: "windows" },
      scan_processes: { found: [], clean: true },
      get_remote_desktop_warning:
        "Remote Desktop is switched on in Windows. An administrator of this computer can switch it off in Settings, System, Remote Desktop. Or ask your invigilator. They can permit it.",
      check_network_stability: { reachable: true, latency_ms: 24, quality: "good" },
      network_helper_running: true,
      get_network_path_warnings: [],
      network_login_page: false,
      get_clock_warning:
        "The clock of this computer is 5 hours 30 minutes behind. If the time it shows looks right, its time zone is wrong. Set the date, the time and the time zone, or ask your invigilator. They can permit it.",
    };
    window.__TAURI__ = {
      core: { invoke: async (command) => answers[command] ?? null },
      event: { listen: async () => () => {} },
      window: { getCurrentWindow: () => null, availableMonitors: async () => [] },
    };
    // The server lets the student begin the setup of a contest.
    const fixtures = window.fetch;
    window.fetch = (input, init = {}) => {
      const { pathname } = new URL(input.url ?? input, location.href);
      if (init.method !== "POST" || !pathname.endsWith("/participant/sessions"))
        return fixtures(input, init);
      const { contest_uid, entry_attempt_id } = JSON.parse(init.body);
      const session = { uid: "p0-session", status: "pending", contest_uid, entry_attempt_id };
      return Promise.resolve(Response.json(session));
    };
  };
  const page = await openPage(browser, theme, `/session/onboarding/?${setup}`, { before: windows });
  await page.getByRole("button", { name: "Begin setup", exact: true }).waitFor();
  await showStage(page, stage);
  await text(page, title);
  await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
  return { page };
}

/** name -> opens the screen. `check` looks at one more thing in every size. */
const SCENES = {
  home: async (browser, theme) => {
    const page = await openPage(browser, theme, "/home/");
    await text(page, "Your contests");
    return { page };
  },
  "the camera step of setup": async (browser, theme) => {
    const page = await openPage(browser, theme, "/session/onboarding/?mode=dry-run", {
      before: camera,
    });
    await page.getByRole("button", { name: "Begin setup", exact: true }).waitFor();
    await showStage(page, 6);
    await page.locator("[data-onboarding-stage]").waitFor();
    const picture = "[data-onboarding-stage] [style*='aspect-ratio']";
    return { page, check: () => inView(page, "the camera picture", picture, 10) };
  },
  "Remote Desktop is on, in setup": (browser, theme) =>
    told(browser, theme, "mode=dry-run", 5, "Switch off Remote Desktop"),
  // Practice passes over it: no launch stops for it there.
  "a wrong clock, in setup": (browser, theme) =>
    told(browser, theme, "contestId=p0-contest", 10, "The clock of this computer is wrong"),
  "an update is needed": async (browser, theme) => {
    const page = await openPage(browser, theme, "/login/", {
      fixtures: [
        () => {
          for (const key of Object.keys(localStorage))
            if (/token|session/.test(key)) localStorage.removeItem(key);
          const answer = window.fetch;
          const old = { detail: { error: "Update AMS Access first.", code: "CLIENT_TOO_OLD" } };
          window.fetch = async (input, init) =>
            new URL(input.url ?? input, location.href).pathname.endsWith("/participant/login")
              ? Response.json(old, { status: 426 })
              : answer(input, init);
        },
      ],
    });
    await page.locator("#login-id").fill("asha.verma");
    await page.locator("#login-password").fill("ABCD-EFGH-JKLM");
    await page.locator("button[type=submit]").click();
    await text(page, "Update AMS Access");
    await page.locator(WINDOW).waitFor();
    return { page, check: () => staysOpen(page) };
  },
  ...Object.fromEntries(
    ["privacy", "terms", "licenses"].map((name) => [
      `${name} page`,
      async (browser, theme) => {
        const page = await openPage(browser, theme, `/${name}/`);
        await page.getByRole("heading", { level: 1 }).waitFor();
        return { page, check: () => reachesTheEnd(page, "main section") };
      },
    ])
  ),
  "a page that does not exist": async (browser, theme) => {
    const page = await openPage(browser, theme, "/404.html");
    await page.getByRole("heading", { level: 1 }).waitFor();
    return { page, check: () => tallerStillFits(page.locator("main")) };
  },
  "lists in a statement": async (browser, theme) => {
    const server = new ExamServer();
    server.statement = LISTS;
    const page = await room(browser, theme, { server });
    await text(page, "Repeat step 2.");
    return { page, check: () => listMarks(page) };
  },
  "26 problems": async (browser, theme) => ({
    page: await room(browser, theme, { titles: TITLES }),
  }),
  "26 problems before the finish": async (browser, theme) => {
    const page = await room(browser, theme, { titles: TITLES });
    await page.getByRole("button", { name: "Review and finish contest" }).click();
    await page.getByRole("dialog").waitFor();
    return { page };
  },
  "no camera and no connection": async (browser, theme) => {
    const server = new ExamServer();
    const page = await room(browser, theme, { server, camera: false });
    await text(page, "Camera not responding");
    server.fail("heartbeat", "lost");
    for (let i = 0; i < 60 && !(await page.locator(".contest-network-dialog[open]").count()); i++)
      await page.clock.runFor(2_000);
    await text(page, "Reconnecting to the exam server");
    return { page };
  },
  "a second screen": async (browser, theme) => {
    const page = await room(browser, theme, { desktop: { count_monitors: 2 } });
    for (let i = 0; i < 10 && !(await page.getByText("2 screens detected").count()); i++)
      await page.clock.runFor(2_000);
    await text(page, "2 screens detected");
    return { page };
  },
  "no camera": async (browser, theme) => {
    const page = await room(browser, theme, { camera: false });
    await text(page, "Camera not responding");
    const picture = "#contest-camera-preview";
    return { page, check: () => inView(page, "the camera picture", picture, Infinity) };
  },
};

const WINDOW = "dialog[open], [role=dialog]";
/** The window of a needed update cannot be put away, and holds the keyboard. */
async function staysOpen(page) {
  const wrong = [];
  const open = () => page.locator(WINDOW).count();
  for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
  if (!(await open())) wrong.push("Escape puts it away");
  // Chromium lets a second Escape through only after the page was used.
  await page.locator(WINDOW).click({ position: { x: 30, y: 30 } });
  for (let i = 0; i < 3; i++) await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  if (!(await open())) return [...wrong, "a click and Escape put it away"];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    const behind = await page.evaluate(() => {
      const at = document.activeElement;
      return (
        at !== document.body && !at.closest("dialog, [role=dialog]") && (at.innerText || at.id)
      );
    });
    if (behind) wrong.push(`Tab reaches "${behind}" behind it`);
  }
  return wrong;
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
let ran = 0;
try {
  for (const [name, open] of Object.entries(SCENES).filter(([name]) => name.includes(only)))
    for (const theme of ["dark", "light"]) {
      const context = browser.contexts().length;
      const wrong = [];
      try {
        const { page, check } = await open(browser, theme);
        page.on("pageerror", (error) => wrong.push(`page error: ${error.message}`));
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        for (const size of SIZES) {
          await page.setViewportSize(size);
          // The parts of the room take their new width within a fifth of a second.
          await delay(400);
          const at = `${size.width}x${size.height}`;
          const file = `${name.replaceAll(" ", "-")}-${theme}-${at}.png`;
          await page.screenshot({ path: path.join(out, file) });
          const found = [...(await audit(page)), ...((await check?.(size)) ?? [])];
          wrong.push(...found.map((one) => `${at} ${one}`));
        }
      } catch (error) {
        wrong.push(error.stack);
      }
      for (const one of browser.contexts().slice(context)) await one.close();
      ran++;
      if (wrong.length) failed++;
      console.log(`${wrong.length ? "FAIL  " : "OK    "} ${engine}, ${name}, ${theme}`);
      for (const one of wrong) console.log(`         ${one}`);
    }
} finally {
  await browser.close();
}
assert(ran, `No scene is called "${only}"`);
console.log(`${ran - failed} of ${ran} scenes, pictures in ${out}`);
if (failed) process.exitCode = 1;
