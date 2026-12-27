#!/usr/bin/env node
/**
 * The in-app update in a real browser, on the exported build in out/.
 *
 *   pnpm --filter @ams/web build
 *   PLAYWRIGHT_MODULE=<playwright> node apps/web/scripts/app-update-ui-verify.mjs <folder for pictures>
 *
 * The native commands and the exam server are stand-ins inside this script,
 * and every other address is refused, so nothing leaves the computer. It
 * proves what the page does and how it looks, not that an update installs.
 */
import assert from "node:assert/strict";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../out");
assert(existsSync(path.join(root, "index.html")), "Run the build first: out/ is missing");
assert(process.argv[2], "Name a folder for the pictures");
const pictures = path.resolve(process.argv[2]);
mkdirSync(pictures, { recursive: true });
/** The version this build has, and a newer one that the made-up server offers. */
const APP = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const NEXT = `${Number(APP.split(".")[0]) + 1}.0.0`;

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  // The export's page data; as another type, the router reloads the whole page.
  ".txt": "text/plain",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
const server = createServer((request, response) => {
  let file = path.join(root, decodeURIComponent(new URL(request.url, "http://x").pathname));
  if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!file.startsWith(root) || !existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
  });
  createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
});

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const status = (state, over = {}) => ({
  state,
  reason: null,
  current: APP,
  version: NEXT,
  kind: "appimage",
  size_bytes: 24_300_000,
  downloaded_bytes: null,
  ...over,
});

/** Runs in the page before the app: the desktop shell, as far as it matters. */
function shell({ native, theme, token, browserOnly, version }) {
  localStorage.setItem("ams_theme", theme);
  if (token) {
    localStorage.setItem("ams_participant_token_v5", "fixture");
    localStorage.setItem(
      "ams_participant_token_expires_at_v5",
      new Date(Date.now() + 86_400_000).toISOString()
    );
    localStorage.setItem("ams_display_name", "Asha Verma");
  }
  if (browserOnly) return;
  const calls = (window.__calls = []);
  const answers = (window.__answers = native);
  const callbacks = {};
  let next = 1;
  const listeners = [];
  window.__emit = (payload) => {
    // The page also asks now and then, and must hear the same.
    if (typeof answers.update_status === "object") answers.update_status = payload;
    for (const id of listeners) callbacks[id]?.({ event: "update-status", id, payload });
  };
  const done = async () => {};
  const invoke = async (command, args) => {
    calls.push(args && "open" in args ? `${command}:${args.open}` : command);
    if (command === "plugin:event|listen") {
      if (args.event === "update-status") listeners.push(args.handler);
      return next++;
    }
    if (command in answers) {
      if (answers[command] === "never") return new Promise(() => {});
      if (answers[command] === "missing") throw new Error(`Command ${command} not found`);
      if (command === "update_download" || command === "update_cancel")
        answers.update_status = answers[command];
      return answers[command];
    }
    if (command === "get_platform") return { os: "linux", arch: "x86_64", family: "unix" };
    if (command === "plugin:app|version") return version;
    if (command === "is_lockdown_engaged") return false;
    if (command === "get_lockdown_restore_status") return { pending: false, items: [] };
    if (command === "scan_processes") return { found: [], clean: true };
    return null;
  };
  window.__TAURI__ = {
    core: { invoke },
    window: {
      availableMonitors: async () => [
        {
          name: "One",
          position: { x: 0, y: 0 },
          size: { width: 1280, height: 800 },
          scaleFactor: 1,
        },
      ],
      getCurrentWindow: () => ({
        setFullscreen: done,
        setSimpleFullscreen: done,
        setAlwaysOnTop: done,
        setDecorations: done,
        setResizable: done,
        isFullscreen: async () => false,
        close: done,
      }),
    },
  };
  window.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: (callback) => ((callbacks[next] = callback), next++),
    unregisterCallback: () => {},
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
}

const NATIVE = {
  update_status: status("idle", { version: null, size_bytes: null, kind: null }),
  update_check: status("available"),
  update_download: status("downloading", { downloaded_bytes: 0 }),
  update_cancel: status("idle", { version: null }),
  update_install: "never",
  set_setup_open: null,
};
const MISSING = Object.fromEntries(Object.keys(NATIVE).map((command) => [command, "missing"]));
const contest = (startsIn, over = {}) => ({
  uid: "contest-1",
  title: "Autumn Round",
  description: "",
  status: "published",
  starts_at: iso(Date.now() + startsIn),
  ends_at: iso(Date.now() + startsIn + 2 * HOUR),
  is_practice: false,
  frozen: false,
  organization_name: "AMS",
  verification_window_minutes: 30,
  problems: [],
  ...over,
});

const errors = [];
const refused = [];
async function open(where, options = {}) {
  const { theme = "light", native = {}, width = 1280, minimum = "6.0.0", latest = NEXT } = options;
  const { contests = [contest(26 * HOUR)], token = true, browserOnly = false } = options;
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    colorScheme: theme,
    reducedMotion: "reduce",
  });
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    if (url.hostname !== "api.amsaccess.com" && url.hostname !== "localhost") {
      refused.push(url.href);
      return route.abort();
    }
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*, authorization, content-type, x-device-id",
      "access-control-allow-methods": "*",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const answer = (json, code = 200) => route.fulfill({ status: code, headers, json });
    if (url.pathname.endsWith("/client/version"))
      return answer({ minimum, latest, download_url: "https://amsaccess.com/download" });
    if (url.pathname.endsWith("/participant/contests"))
      return contests ? answer(contests) : answer({ error: "Unavailable" }, 503);
    if (/\/participant\/contests\/[^/]+$/.test(url.pathname))
      return answer({ ...contests[0], server_time: iso(Date.now()), phase: "scheduled" });
    return answer({ error: "Not in this fixture" }, 404);
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${where}: ${error.message}`));
  await page.addInitScript(shell, {
    native: { ...NATIVE, ...native },
    theme,
    token,
    browserOnly,
    version: APP,
  });
  await page.goto(origin + where);
  return Object.assign(page, {
    calls: () => page.evaluate(() => window.__calls),
    report: (...args) => page.evaluate((payload) => window.__emit(payload), status(...args)),
    button: (name) => page.getByRole("button", { name, exact: true }),
    shot: async (name) => {
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(pictures, `${name}-${theme}.png`) });
    },
    done: () => context.close(),
  });
}

// Run some of the checks: ONLY="part of a name".
const only = process.env.ONLY;
let passed = 0;
async function check(name, run) {
  if (only && !name.includes(only)) return;
  try {
    await run();
    passed++;
    console.log(`ok   ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.log(
      `FAIL ${name}\n     ${String(error.message).split("\n").slice(0, 6).join("\n     ")}`
    );
  }
}
const quiet = async (page) => {
  await page.waitForTimeout(700);
  assert.equal(await page.button("Update now").count(), 0);
  assert.equal(await page.getByText("Update available, install after your exam").count(), 0);
};

const SCREENS = [
  ["launch", "/", {}, () => {}],
  ["home", "/home/", {}, () => {}],
  ["required", "/", { minimum: NEXT }, () => {}],
];

for (const theme of ["light", "dark"]) {
  for (const [name, where, options] of SCREENS) {
    await check(`${name}, ${theme}: offer, download, ready, install`, async () => {
      const page = await open(where, { theme, ...options });
      await page.button("Update now").waitFor();
      await page.getByText(`Version ${NEXT} is available`, { exact: true }).waitFor();
      await page.shot(`${name}-1-offer`);
      await page.button("Update now").click();
      await page.button("Cancel").waitFor();
      await page.waitForFunction(() => window.__calls.includes("update_download"));
      await page.report("downloading", { downloaded_bytes: 12_150_000 });
      await page.getByText("12 of 24 MB").waitFor();
      assert.equal(await page.getByRole("progressbar").getAttribute("aria-valuenow"), "50");
      await page.shot(`${name}-2-downloading`);
      await page.report("ready");
      await page.button("Install now").waitFor();
      await page.shot(`${name}-3-ready`);
      await page.button("Install now").click();
      await page.getByText("AMS Access will close in a moment.").last().waitFor();
      await page.shot(`${name}-4-installing`);
      await page.done();
    });
    await check(`${name}, ${theme}: cancel, then a failure`, async () => {
      const page = await open(where, { theme, ...options });
      await page.button("Update now").click();
      await page.button("Cancel").click();
      await page.getByText("Update cancelled", { exact: true }).waitFor();
      await page.shot(`${name}-5-cancelled`);
      await page.button("Update now").click();
      await page.waitForFunction(
        () => window.__calls.filter((call) => call === "update_download").length === 2
      );
      await page.report("failed", { reason: "network" });
      await page.getByText("Update not installed", { exact: true }).waitFor();
      await page.shot(`${name}-6-failed`);
      const second = name === "required" ? "Open official download" : "Open download page";
      assert.equal(await page.button(second).count(), 1);
      await page.done();
    });
    for (const [kind, native] of [
      [
        "app-that-cannot",
        { update_status: status("unavailable", { reason: "unsupported_package" }) },
      ],
      ["older-app", MISSING],
      ["no-release-file", { update_check: status("failed", { reason: "not_published" }) }],
    ])
      await check(`${name}, ${theme}: ${kind}`, async () => {
        const page = await open(where, { theme, native, ...options });
        if (name === "home" && kind !== "no-release-file") {
          await page.getByRole("heading", { name: "Your contests" }).waitFor();
          await quiet(page);
        } else if (name === "required") {
          await page.button("Open official download").waitFor();
          await page.waitForTimeout(500);
          assert.equal(await page.button("Update now").count(), 0);
        } else {
          await page.getByText("Update available, install after your exam").waitFor();
          assert.equal(await page.button("Download").count(), 1);
          assert.equal(await page.getByText(`${APP} → ${NEXT}`, { exact: true }).count(), 1);
        }
        await page.shot(`${name}-7-${kind}`);
        await page.done();
      });
  }
}

for (const [kind, words] of [
  ["nsis", /Windows asks for permission/],
  ["msi", /if you choose No, open AMS Access again yourself/],
  ["app", /closes and opens again\./],
  ["appimage", /nothing else is asked/],
])
  await check(`ready says what ${kind} asks`, async () => {
    const page = await open("/", { native: { update_status: status("ready", { kind }) } });
    await page.getByText(words).last().waitFor();
    await page.shot(`ready-${kind}`);
    await page.done();
  });

await check("narrow window: nothing is cut off", async () => {
  for (const [name, where, options] of SCREENS) {
    const page = await open(where, { width: 400, ...options });
    await page.button("Update now").waitFor();
    await page.shot(`${name}-narrow-offer`);
    await page.button("Update now").click();
    await page.waitForFunction(() => window.__calls.includes("update_download"));
    await page.report("failed", { reason: "not_writable" });
    await page.getByText("Update not installed", { exact: true }).waitFor();
    await page.shot(`${name}-narrow-failed`);
    const wider = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    assert.equal(wider, 0, `${name} scrolls sideways`);
    await page.done();
  }
});

await check("hidden: contest near, running, no answer, signed out", async () => {
  for (const contests of [[contest(HOUR)], [contest(-HOUR)], null])
    for (const where of ["/", "/home/"]) {
      const page = await open(where, { contests });
      const heading = where === "/" ? /Continue as Asha Verma/ : "Your contests";
      await page.getByRole("heading", { name: heading }).waitFor();
      await quiet(page);
      assert.ok(!(await page.calls()).includes("update_check"));
      await page.done();
    }
  const page = await open("/", {});
  await page.button("Update now").waitFor();
  await page.button("Not you? Sign out").click();
  await page.button("Continue to sign in").waitFor();
  await quiet(page);
  await page.done();
});

await check("while hidden, Home is laid out as in an app that cannot update", async () => {
  const tops = [];
  for (const native of [{}, { update_status: status("unavailable") }]) {
    const page = await open("/home/", { native, contests: [contest(HOUR)] });
    const heading = page.getByRole("heading", { name: "Assigned contests" });
    await heading.waitFor();
    await quiet(page);
    tops.push((await heading.boundingBox()).y);
    await page.done();
  }
  assert.equal(tops[0], tops[1]);
});

await check("a browser shows today's notice", async () => {
  const page = await open("/", { browserOnly: true });
  await page.getByText("Update available, install after your exam").waitFor();
  await page.done();
});

await check(
  "a native side that never answers: today's notice, and the way on is free",
  async () => {
    const never = Object.fromEntries(Object.keys(NATIVE).map((command) => [command, "never"]));
    const page = await open("/", { native: never });
    await page.button("Continue").waitFor();
    await page.getByText("Update available, install after your exam").waitFor({ timeout: 6_000 });
    await page.button("Continue").click();
    await page.getByRole("heading", { name: "Your contests" }).waitFor();
    await page.done();
  }
);

await check("hidden in Settings and Device, and Later holds from launch to Home", async () => {
  const page = await open("/home/");
  await page.button("Update now").waitFor();
  for (const name of ["Settings", "Device"]) {
    await page
      .getByRole("button", { name, exact: true })
      .or(page.getByRole("link", { name, exact: true }))
      .first()
      .click();
    await quiet(page);
  }
  await page.done();
  const launch = await open("/");
  await launch.button("Later").click();
  await quiet(launch);
  await launch.button("Continue").click();
  await launch.getByRole("heading", { name: "Your contests" }).waitFor();
  await quiet(launch);
  await launch.done();
});

await check("a download goes on from launch to Home", async () => {
  const page = await open("/");
  await page.button("Update now").click();
  await page.waitForFunction(() => window.__calls.includes("update_download"));
  await page.evaluate((next) => (window.__answers.update_status = next), status("downloading"));
  await page.button("Continue").click();
  await page.getByRole("heading", { name: "Your contests" }).waitFor();
  await page.button("Cancel").waitFor();
  await page.report("ready");
  await page.button("Install now").waitFor();
  await page.done();
});

await check("a double click on Update now starts one download and cancels nothing", async () => {
  for (const [, where, options] of SCREENS) {
    const page = await open(where, options);
    await page.button("Update now").dblclick();
    await page.waitForTimeout(400);
    const calls = await page.calls();
    assert.equal(calls.filter((call) => call === "update_download").length, 1);
    assert.ok(!calls.includes("update_cancel"));
    await page.done();
  }
});

await check("keyboard: focus stays with the update, and Tab reaches Cancel", async () => {
  const page = await open("/home/");
  await page.button("Update now").focus();
  await page.keyboard.press("Enter");
  await page.button("Cancel").waitFor();
  const inside = () =>
    page.evaluate(() => document.activeElement?.querySelector('[role="progressbar"]') !== null);
  assert.equal(await inside(), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
  await page.shot("home-keyboard-cancel");
  await page.keyboard.press("Enter");
  await page.getByText("Update cancelled", { exact: true }).waitFor();
  await page.done();
});

await check("screen reader: spoken at quarters, not at every step", async () => {
  const page = await open("/home/");
  await page.button("Update now").click();
  await page.waitForFunction(() => window.__calls.includes("update_download"));
  await page.evaluate(() => {
    const bar = document.querySelector('[role="progressbar"]');
    const region = bar.closest('[tabindex="-1"]').querySelector(':scope > [role="status"]');
    window.__spoken = [];
    window.__live = bar.closest('[role="status"],[role="alert"],[aria-live]') !== null;
    new MutationObserver(() => window.__spoken.push(region.textContent)).observe(region, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  for (let i = 0; i <= 50; i++)
    await page.report("downloading", { downloaded_bytes: (24_300_000 * i) / 50 });
  await page.report("ready");
  await page.button("Install now").waitFor();
  const { spoken, live } = await page.evaluate(() => ({
    spoken: window.__spoken,
    live: window.__live,
  }));
  assert.equal(live, false, "the moving bar sits inside a spoken region");
  assert.deepEqual([...new Set(spoken)].slice(0, 3), [
    "25 percent downloaded",
    "50 percent downloaded",
    "75 percent downloaded",
  ]);
  assert.ok(spoken.length <= 6, `spoken ${spoken.length} times`);
  await page.done();
});

const setupCalls = (calls) =>
  calls.filter((call) => /^(update_cancel|set_setup_open|enable_|lock)/.test(call));
await check("setup during a download: cancel first, open, and closed on the way out", async () => {
  const page = await open("/home/");
  await page.button("Update now").click();
  await page.waitForFunction(() => window.__calls.includes("update_download"));
  await page.getByRole("button", { name: "Test setup" }).first().click();
  await page.waitForURL(/session\/onboarding/);
  await page.waitForFunction(() => window.__calls.includes("set_setup_open:true"));
  const calls = setupCalls(await page.calls());
  assert.equal(calls[0], "update_cancel");
  await page.shot("setup-after-download");
  // By its own button: the way back through the history leaves no screen.
  await page
    .getByRole("button", { name: /^Exit setup/ })
    .first()
    .click();
  await page.waitForURL(/\/home/);
  await page.waitForFunction(() => window.__calls.includes("set_setup_open:false"));
  await page.button("Update now").waitFor();
  await page.done();
});

await check("setup opens as fast and as far when the commands fail or never answer", async () => {
  for (const kind of ["missing", "never", undefined]) {
    const native = kind && {
      update_status: kind,
      update_cancel: kind,
      set_setup_open: kind,
    };
    const page = await open("/session/onboarding/?mode=dry-run", { native });
    await page.waitForFunction(() => window.__calls.includes("set_setup_open:true"));
    const heading = page.getByRole("heading", { level: 1 }).first();
    await heading.waitFor();
    await page.waitForTimeout(1_500);
    console.log(`     setup with ${kind ?? "working"} commands: "${await heading.textContent()}"`);
    await page.done();
  }
});

await browser.close();
server.close();
if (errors.length) {
  process.exitCode = 1;
  console.log("Page errors:\n" + errors.join("\n"));
}
if (refused.length) console.log("Refused addresses:", [...new Set(refused)].join(", "));
console.log(`${passed} checks passed. Pictures: ${pictures}`);
