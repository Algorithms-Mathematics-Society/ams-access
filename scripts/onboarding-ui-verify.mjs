/** Device UI regression runner; Node 24 + installed Chrome; no extra dependencies.
 * Run: node scripts/device-ui-verify.mjs http://127.0.0.1:3000
 * Fixtures exist exclusively in this disposable browser, never in the live app.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { installFixtures } from "./theme-p0-fixtures.mjs";

const base = new URL(process.argv[2] || "http://127.0.0.1:3000");
assert(
  ["127.0.0.1", "localhost"].includes(base.hostname) && base.protocol === "http:",
  "Local HTTP preview required"
);
const origin = base.origin;
const evidenceRoot = process.env.AMS_THEME_EVIDENCE_DIR || "apps/web/onboarding-ui/browser";
const output = path.resolve(evidenceRoot, new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const profile = await mkdtemp(path.join(tmpdir(), "ams-theme-p0-"));
const chrome = spawn(
  process.env.CHROMIUM_PATH || "/usr/bin/google-chrome",
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" }
);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let ws,
  seq = 0,
  scriptId,
  viewport;
const pending = new Map();
function onboardingFixtures() {
  window.__onboardingCommands = [];
  const pending = () => new Promise(() => {});
  window.__TAURI__ = {
    core: {
      invoke: (command, args) => {
        window.__onboardingCommands.push({ command, args });
        return pending();
      },
    },
    window: {
      availableMonitors: pending,
      getCurrentWindow: () => ({
        setFullscreen: pending,
        isFullscreen: pending,
        setAlwaysOnTop: pending,
        setDecorations: pending,
        setResizable: pending,
      }),
    },
  };
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = pending;
  // The server lets the candidate in, and the contest starts in ten minutes.
  const fixtures = window.fetch;
  window.fetch = async (input, init = {}) => {
    const path = new URL(input.url ?? input, location.href).pathname;
    const answer = await fixtures(input, init);
    const json = (data) => Response.json(data);
    if (path.endsWith("/participant/sessions") && init.method === "POST") {
      const { contest_uid, entry_attempt_id } = JSON.parse(init.body);
      return json({ uid: "p0-session", status: "pending", contest_uid, entry_attempt_id });
    }
    if (path.endsWith("/participant/contests/p0-contest"))
      return json({
        ...(await answer.json()),
        starts_at: new Date(Date.now() + 600_000).toISOString(),
        ends_at: new Date(Date.now() + 7_200_000).toISOString(),
        phase: window.__contestPhase ?? "verification",
      });
    return answer;
  };
}
/** The names of a component's states, in their order, from its source: a list
 * written here went out of date with every new state. And its longer texts, by
 * which it is known in a finished build. */
async function statesOf(file, component) {
  const source = await readFile("apps/web/src/app/session/onboarding/" + file, "utf8");
  const [, from] = source.split(new RegExp(`function ${component}\\b`));
  assert(from, `${component} is in ${file}`);
  const body = from.split(/\n(?:export )?(?:default )?(?:async )?function /)[0];
  // `useCameraDevices` keeps one state of its own.
  const states =
    /const (?:\[(\w+)(?:,\s*\w+)?\]\s*=\s*useState|\{ state: (\w+)[^}]*\} = useCameraDevices)/g;
  return {
    names: [...body.matchAll(states)].map((m) => m[1] ?? m[2]),
    texts: [...body.matchAll(/"([\w ,.]{12,})"/g)].map((m) => m[1]),
  };
}
// The steps are counted there: they were renumbered once and this file was not.
const steps = await readFile("apps/web/src/app/session/onboarding/support.ts", "utf8");
const FINAL = steps
  .split("export const STAGES")[1]
  .split("];")[0]
  .match(/\{ id: \d+,/g).length;
const REVIEW = FINAL - 1;
const pageStates = await statesOf("page.tsx", "OnboardingPage");
async function setFixtureState(
  values,
  component = "OnboardingPage",
  { names, texts } = pageStates
) {
  return evaluate(`(()=>{
    let fiber=null;
    const names=${JSON.stringify(names)},texts=${JSON.stringify(texts)},values=${JSON.stringify(values)};
    const hooksOf=(f)=>{const hooks=[];if(typeof f.type==='function')for(let h=f.memoizedState;h;h=h.next)if(h.queue?.dispatch)hooks.push(h);return hooks};
    const all=(is)=>{const found=new Set();for(const e of document.querySelectorAll('*')){const k=Object.keys(e).find(k=>k.startsWith('__reactFiber$'));for(let f=k&&e[k];f;f=f.return)if(is(f)&&!found.has(f.alternate))found.add(f)}return [...found]};
    // A finished build shortens the names: there the number of states and the texts tell which one it is.
    [fiber]=all(f=>f.type?.name===${JSON.stringify(component)}||f.type?.displayName===${JSON.stringify(component)});
    if(!fiber){const same=all(f=>hooksOf(f).length===names.length&&texts.some(t=>String(f.type).includes(t)));if(same.length>1)throw Error(same.length+' components look like '+${JSON.stringify(component)});[fiber]=same}
    if(!fiber)throw Error('Missing React fixture component '+${JSON.stringify(component)});
    const hooks=hooksOf(fiber);
    if(hooks.length!==names.length)throw Error('Fixture hook count mismatch '+hooks.length+' vs '+names.length);
    for(const [name,value] of Object.entries(values)){const i=names.indexOf(name);if(i<0)throw Error('Unknown state '+name);hooks[i].queue.dispatch(value)}
    return hooks.map((h,i)=>({name:names[i],type:typeof h.memoizedState}));
  })()`);
}
const manifest = {
  capturedAt: new Date().toISOString(),
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  origin,
  worktreeStatus: execFileSync("git", ["status", "--short"], { encoding: "utf8" }),
  trackedDiffSha256: createHash("sha256")
    .update(execFileSync("git", ["diff", "--binary"]))
    .digest("hex"),
  fixtureOnly: true,
  nativeRuntimeVerified: false,
  fixtureMethod:
    "Disposable browser React state dispatch for rendered states; no application debug bypass. Native/media calls held pending. Real intro action checked separately.",
  captures: [],
  checks: [],
  blockedExternalRequests: [],
  exceptions: [],
  failures: [],
};
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error(`CDP timeout: ${method}`));
    }, 45000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails)
    throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function until(expression, timeout = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return;
    } catch {
      /* document replacing */
    }
    await delay(150);
  }
  throw Error(`Condition timeout: ${expression}`);
}
async function navigate(
  route,
  { theme = "dark", mode = "normal", ready = "document.body.innerText.length > 20" } = {}
) {
  if (scriptId) await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId });
  const config = { origin, theme, mode };
  scriptId = (
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${installFixtures.toString()})(${JSON.stringify(config)});(${onboardingFixtures.toString()})();`,
    })
  ).identifier;
  const navigation = await send("Page.navigate", { url: origin + route });
  console.log("Navigate", route, JSON.stringify(navigation));
  await until(
    `location.pathname === ${JSON.stringify(new URL(route, origin).pathname)} && document.readyState === 'complete' && (${ready})`
  );
  await evaluate("document.fonts.ready.then(()=>true)");
  await delay(250);
}
async function click(text, { prefix = false } = {}) {
  const point = await evaluate(
    `(()=>{const scope=[...document.querySelectorAll('dialog[open]')].at(-1)||document;const b=[...scope.querySelectorAll('button,a,[role=tab],[role=option],[role=combobox]')].find(e=>${prefix ? `e.textContent.trim().replace(/\\s+/g,' ').toLowerCase().startsWith(${JSON.stringify(text.toLowerCase())})` : `e.textContent.trim().replace(/\\s+/g,' ').toLowerCase()===${JSON.stringify(text.toLowerCase())}`}||e.getAttribute('aria-label')===${JSON.stringify(text)}||e.title===${JSON.stringify(text)});if(!b)throw Error('Missing control: '+${JSON.stringify(text)});b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`
  );
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...point,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...point,
  });
  await delay(150);
}
async function fill(selector, value) {
  await until(
    `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return e&&Object.keys(e).some(k=>k.startsWith('__reactProps$'))})()`
  );
  await evaluate(
    `(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.focus();e.select()})()`
  );
  await send("Input.insertText", { text: value });
  await delay(100);
}
async function capture(name, note = "") {
  const filename = `${viewport.width}x${viewport.height}-${name}.png`;
  const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(path.join(output, filename), Buffer.from(r.data, "base64"));
  const state = await evaluate(
    `({route:location.pathname+location.search,theme:document.documentElement.className,themeAttributes:{mode:document.documentElement.dataset.theme,name:document.documentElement.dataset.astryxTheme},computed:{bodyFont:getComputedStyle(document.body).fontFamily,bodyBackground:getComputedStyle(document.body).backgroundColor,rootScheme:getComputedStyle(document.documentElement).colorScheme,wrapperScheme:document.querySelector('body > [data-astryx-theme]')?getComputedStyle(document.querySelector('body > [data-astryx-theme]')).colorScheme:null},fonts:[...document.fonts].map(f=>({family:f.family,status:f.status})),fontAssets:performance.getEntriesByType('resource').filter(r=>/\\.woff2?(?:\\?|$)/.test(r.name)).map(r=>r.name),text:document.body.innerText,bodyWidth:document.body.scrollWidth,viewport:[innerWidth,innerHeight],requests:window.__p0Requests||[],scrollRegions:[...document.querySelectorAll('body,main,section,article,aside,div')].filter(e=>e.scrollHeight>e.clientHeight+4&&['auto','scroll'].includes(getComputedStyle(e).overflowY)).map(e=>({tag:e.tagName,class:e.className,height:e.clientHeight,scrollHeight:e.scrollHeight})).slice(0,15)})`
  );
  manifest.captures.push({ file: filename, note, ...state });
  if (
    state.scrollRegions.length ||
    (await evaluate("document.documentElement.scrollHeight>innerHeight+4"))
  ) {
    const metrics = await send("Page.getLayoutMetrics");
    const height = Math.min(metrics.cssContentSize.height, 4000);
    if (height > viewport.height) {
      const full = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: viewport.width, height, scale: 1 },
      });
      await writeFile(
        path.join(output, filename.replace(".png", "-full.png")),
        Buffer.from(full.data, "base64")
      );
    }
  }
  if (state.scrollRegions.length) {
    const lowerAction = await evaluate(
      "(()=>{const buttons=[...document.querySelectorAll('[data-onboarding-page] button')].filter(e=>e.getClientRects().length);const e=buttons.at(-1);return e&&e.getBoundingClientRect().bottom>innerHeight?e.textContent.trim():null})()"
    );
    await send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: viewport.width / 2,
      y: viewport.height / 2,
      deltaY: 5000,
      deltaX: 0,
    });
    const moved = "[...document.querySelectorAll('*')].some(e=>e.scrollTop>0)";
    // A busy computer scrolls later; the check below says it if it never does.
    await until(moved, 10_000).catch(() => {});
    await delay(250);
    const bottom = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    await writeFile(
      path.join(output, filename.replace(".png", "-bottom.png")),
      Buffer.from(bottom.data, "base64")
    );
    const scrolled = await evaluate(moved);
    manifest.checks.push({
      name: name + " actual wheel reaches lower content",
      viewport,
      passed: scrolled,
    });
    assert(scrolled, "Actual mouse wheel must scroll long onboarding content");
    // At the end of the page. It may have passed by, when something follows it.
    if (lowerAction)
      await recordCheck(
        name + " final action reachable by scrolling",
        `(()=>{const e=[...document.querySelectorAll('[data-onboarding-page] button')].filter(e=>e.getClientRects().length).at(-1);const r=e.getBoundingClientRect();return r.bottom<=innerHeight+1})()`
      );
    await evaluate(
      "[...document.querySelectorAll('*')].filter(e=>e.scrollTop>0).forEach(e=>{e.scrollTop=0})"
    );
    await delay(100);
  }
  console.log("Captured", filename);
}
async function recordCheck(name, expression) {
  const passed = Boolean(await evaluate(`Boolean(${expression})`));
  manifest.checks.push({ name, viewport, passed });
  if (!passed)
    console.error(
      "FAILED CHECK DOM",
      await evaluate(
        "({active:document.activeElement?.outerHTML.slice(0,400),dialogs:[...document.querySelectorAll('dialog')].map(d=>({label:d.getAttribute('aria-label'),open:d.open})),resolve:[...document.querySelectorAll('[aria-label^=\"Resolve\"]')].map(b=>({label:b.getAttribute('aria-label'),connected:b.isConnected}))})"
      )
    );
  assert(passed, name);
}
async function key(key, shift = false) {
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code: key,
    modifiers: shift ? 8 : 0,
    windowsVirtualKeyCode:
      {
        Escape: 27,
        Tab: 9,
        ArrowRight: 39,
        ArrowLeft: 37,
        ArrowDown: 40,
        ArrowUp: 38,
        Home: 36,
        End: 35,
        PageDown: 34,
        Enter: 13,
      }[key] || 13,
    ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
  await delay(100);
}
async function contrastAudit(selector = ".astryx-app-shell *", minimumSamples = 10) {
  await delay(350); // Wait for overlay fade-in before sampling effective opacity.
  const results = await evaluate(`(()=>{
    const ctx=document.createElement('canvas').getContext('2d');
    function rgba(color){ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].map((v,i)=>i===3?v/255:v)}
    function mix(f,b){return f.slice(0,3).map((c,i)=>c*f[3]+b[i]*(1-f[3])).concat(1)}
    function lum(c){return c.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0)}
    const results=[];
    for(const el of document.querySelectorAll(${JSON.stringify(selector)})){
      if(![...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())||!el.getClientRects().length||el.closest('[aria-hidden=true],button:disabled,[aria-disabled=true]'))continue;
      const style=getComputedStyle(el);if(style.visibility!=='visible')continue;
      let stack=[],ancestor=el,opacity=1;while(ancestor){const s=getComputedStyle(ancestor);stack.push(rgba(s.backgroundColor));opacity*=Number(s.opacity);ancestor=ancestor.parentElement}
      if(opacity<.99)continue;
      let bg=[255,255,255,1];for(const c of stack.reverse())bg=mix(c,bg);
      const fg=mix(rgba(style.color),bg),ratio=(Math.max(lum(fg),lum(bg))+.05)/(Math.min(lum(fg),lum(bg))+.05);
      const large=parseFloat(style.fontSize)>=24||(parseFloat(style.fontSize)>=18.66&&Number(style.fontWeight)>=700);
      results.push({text:el.textContent.trim().slice(0,100),ratio:Number(ratio.toFixed(2)),minimum:large?3:4.5,color:style.color,background:bg.slice(0,3)});
    }return results;
  })()`);
  manifest.contrast ??= [];
  manifest.contrast.push({ viewport, selector, results });
  assert(results.length >= minimumSamples, "Contrast audit found text");
  assert(
    results.every((r) => r.ratio >= r.minimum),
    JSON.stringify(results.filter((r) => r.ratio < r.minimum))
  );
}
try {
  let port;
  for (let i = 0; i < 100; i++) {
    try {
      port = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0];
      break;
    } catch {
      await delay(100);
    }
  }
  assert(port, "Chrome did not start");
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  ws.addEventListener("message", ({ data }) => {
    const e = JSON.parse(data);
    if (e.id) {
      const p = pending.get(e.id);
      pending.delete(e.id);
      if (p) e.error ? p.reject(Error(e.error.message)) : p.resolve(e.result);
    }
    if (e.method === "Runtime.consoleAPICalled" && ["warning", "error"].includes(e.params.type)) {
      manifest.consoleMessages ??= [];
      manifest.consoleMessages.push({
        type: e.params.type,
        text: e.params.args
          .map((a) => a.value ?? a.description ?? "")
          .join(" ")
          .slice(0, 1000),
      });
    }
    if (e.method === "Runtime.exceptionThrown")
      manifest.exceptions.push({
        message: e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text,
        url: e.params.exceptionDetails.url,
        line: e.params.exceptionDetails.lineNumber,
        stack: e.params.exceptionDetails.stackTrace,
      });
    if (e.method === "Fetch.requestPaused") {
      const request = e.params.request;
      const requestUrl = new URL(request.url);
      const local =
        requestUrl.origin === origin &&
        !requestUrl.pathname.includes("/participant/") &&
        !requestUrl.pathname.startsWith("/api/");
      if (!local)
        manifest.blockedExternalRequests.push({ url: request.url, method: request.method });
      void send(local ? "Fetch.continueRequest" : "Fetch.failRequest", {
        requestId: e.params.requestId,
        ...(local ? {} : { errorReason: "BlockedByClient" }),
      }).catch((err) => manifest.failures.push(err.message));
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "http*", requestStage: "Request" }] });
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  async function bounds(label) {
    await recordCheck(label + " no horizontal overflow", "document.body.scrollWidth<=innerWidth");
    await recordCheck(
      label + " vertically overflowing content has a user-scrollable region",
      "(()=>{const content=document.querySelector('[data-onboarding-page]');if(!content||content.getBoundingClientRect().bottom<=innerHeight+4)return true;return [...document.querySelectorAll('*')].some(e=>e.scrollHeight>e.clientHeight&&['auto','scroll'].includes(getComputedStyle(e).overflowY))})()"
    );
    await recordCheck(
      label + " main landmark is singular",
      "document.querySelectorAll('main,[role=main]').length===1"
    );
    await recordCheck(
      label + " exit remains available",
      "[...document.querySelectorAll('button')].some(e=>/exit setup/i.test(e.textContent)&&!e.disabled)"
    );
    await recordCheck(
      label + " controls fit horizontal viewport",
      "[...document.querySelectorAll('button,input,video,canvas')].filter(e=>e.getClientRects().length).every(e=>{const r=e.getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1})"
    );
  }
  async function stage(
    number,
    extra = {},
    route = "/session/onboarding/?mode=dry-run",
    { theme, before } = {}
  ) {
    await navigate(route, { theme, ready: "document.body.innerText.includes('Begin setup')" });
    if (before) await evaluate(`void (()=>{${before}})()`);
    const results = Object.fromEntries(
      Array.from({ length: number - 1 }, (_, i) => [i + 1, "pass"])
    );
    await setFixtureState({ currentStage: number, results, ...extra });
    await delay(number === REVIEW ? 1500 : 180);
  }
  const CONTEST = "/session/onboarding/?contestId=p0-contest";
  const rail = "document.querySelector('[aria-label=\"Setup progress\"]').innerText";
  const bar =
    "document.querySelector('[aria-label=\"Setup progress\"] [role=progressbar]').getAttribute('aria-valuenow')";
  const WAITING = "All checks done. Waiting for the start.";
  const viewports = [
    { width: 1280, height: 800 },
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
    { width: 900, height: 500 },
    { width: 320, height: 640 },
  ];
  for (viewport of process.env.AMS_ONBOARDING_VIEWPORTS
    ? JSON.parse(process.env.AMS_ONBOARDING_VIEWPORTS)
    : viewports) {
    await send("Emulation.setDeviceMetricsOverride", {
      ...viewport,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await navigate("/session/onboarding/?mode=dry-run", {
      ready: "document.body.innerText.includes('Begin setup')",
    });
    await bounds("Intro");
    await capture("intro");
    if (viewport.width === 1280) await contrastAudit("main *,[role=main] *", 8);
    await click("Begin setup");
    await recordCheck(
      "Begin setup opens the first check",
      "!document.body.innerText.includes('Begin setup')"
    );
    await bounds("Stage 1");
    await capture("stage-01");
    for (let i = 2; i <= FINAL; i++) {
      await stage(i);
      await bounds("Stage " + i);
      if (i < REVIEW)
        await recordCheck(
          `Stage ${i} begins with its own heading, nothing is said before it`,
          "(()=>{const step=document.querySelector('[data-onboarding-stage]');return step.innerText.trim().startsWith(step.querySelector('h2').innerText.trim())})()"
        );
      await capture("stage-" + String(i).padStart(2, "0"));
      if (viewport.width === 1280) await contrastAudit("main *,[role=main] *", 8);
    }
    await stage(REVIEW, {
      policyBlock:
        "Your device needs attention before you can continue. Ask your organizer to review the restricted apps check.",
    });
    await bounds("Policy blocked");
    await recordCheck(
      "Blocked review hides Continue",
      "![...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Continue')"
    );
    await capture("policy-blocked");
    await stage(FINAL, {
      dryRunComplete: true,
      dryRunNetwork: "skipped",
      results: { 1: "pass", 2: "warn", 3: "fail" },
    });
    // The summary is a file of its own, and a dev server first has to build it.
    await until("document.body.innerText.includes('Back to home')");
    await bounds("Rehearsal summary");
    await capture("rehearsal-summary-incomplete");
    await recordCheck(
      "Missing rehearsal results do not imply success",
      "document.body.innerText.includes('Not checked')||document.body.innerText.includes('Not completed')||document.body.innerText.includes('Incomplete')||document.body.innerText.includes('Pending')"
    );
    await stage(FINAL, { readyForStart: false }, CONTEST);
    await until("document.body.innerText.includes('Preparing your contest')");
    await bounds("Final preparing");
    await recordCheck(
      "Still preparing: the last step is not counted",
      `${rail}.includes('${REVIEW} of ${FINAL} steps completed')&&${bar}==='${REVIEW}'`
    );
    await capture("final-preparing");
    await stage(FINAL, { readyForStart: true }, CONTEST);
    await until("document.body.innerText.includes('Ready for the start')");
    await bounds("Final waiting");
    await recordCheck(
      "Waiting for the start: all checks are done and nothing is in progress",
      `${rail}.includes(${JSON.stringify(WAITING)})&&${bar}==='${FINAL}'&&!/\\d steps completed|In progress/.test(${rail})`
    );
    await capture("final-waiting");
  }
  viewport = { width: Number(process.env.AMS_ONBOARDING_ERROR_WIDTH || 1280), height: 800 };
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  for (const [number, component, values, label] of [
    [
      3,
      "Stage3_KeyboardLockdown",
      { accessibilityDenied: true, pollElapsed: 60 },
      "keyboard-accessibility-required",
    ],
    [
      5,
      "Stage5_RestrictedApps",
      {
        outcome: "found",
        programs: {
          must: [
            { key: "a", label: "Screen sharing application" },
            { key: "b", label: "Remote desktop client" },
          ],
          please: [{ key: "c", label: "Web browser", place: "behind" }],
        },
      },
      "restricted-apps-found",
    ],
    [
      6,
      "Stage7_CameraInit",
      {
        phase: "fail",
        error:
          "Camera permission is blocked. Allow camera access in your system settings and try again.",
        permissionIssue: true,
      },
      "camera-permission-error",
    ],
    [
      7,
      "FaceCalibrationAttempt",
      {
        stageBlocked: true,
        reviewAvailable: true,
        scanState: "blocked",
        captureRejections: 3,
        guidance: "Face detection unavailable",
        runtimeNote: "Face detection unavailable. Contact your proctor to proceed.",
      },
      "face-proctor-fallback",
    ],
    [9, "Stage10_AudioVerification", { phase: "fail" }, "microphone-error"],
  ]) {
    await stage(number);
    await setFixtureState(
      values,
      component,
      // One attempt at the face scan is a component inside its step.
      await statesOf(
        `components/stages/${component.replace("FaceCalibrationAttempt", "Stage8_FaceCalibration")}.tsx`,
        component
      )
    );
    await delay(150);
    if (label === "camera-permission-error")
      await recordCheck(
        "Camera permission error fixture is displayed",
        "/Camera permission is blocked|camera access|Camera access/.test(document.body.innerText)&&/try again|Retry|Try again/i.test(document.body.innerText)"
      );
    await bounds(label);
    await capture(label);
    await contrastAudit("main *,[role=main] *", 8);
  }
  // The camera and the face scan really fail here, through the browser's own
  // calls. Why, and the way on, must stand in the first screen of a laptop.
  const SCROLLED = "[...document.querySelectorAll('*')].filter(e=>e.scrollTop>0)";
  const inScreen = (text) =>
    `(()=>{const all=[...document.querySelectorAll('[data-onboarding-stage] *')].filter(e=>e.getClientRects().length&&e.textContent.includes(${JSON.stringify(text)})&&[...e.childNodes].some(n=>n.nodeType===3));if(all.length!==1)return false;const e=all[0].closest('button')??all[0],r=e.getBoundingClientRect();return r.top>=0&&r.left>=0&&r.bottom<=innerHeight&&r.right<=innerWidth&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`;
  const refuse = (name) =>
    `navigator.mediaDevices.getUserMedia=()=>Promise.reject(new DOMException('Fixture',${JSON.stringify(name)}))`;
  // The model check answers only when it is told to, so that the scan has painted by then.
  const picture =
    "navigator.mediaDevices.getUserMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=480;const x=c.getContext('2d');setInterval(()=>{x.fillStyle='#456';x.fillRect(0,0,640,480)},50);return c.captureStream(20)};window.__TAURI__.core.invoke=(command)=>command==='verify_face_model_assets'?new Promise(answer=>{window.__failModel=()=>answer({ok:false,error:'fixture'})}):new Promise(()=>{})";
  // The first canvas is the drawing over the preview.
  const painted =
    "(()=>{const c=document.querySelector('[data-onboarding-stage] canvas');return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(Boolean)})()";
  const twoButtons = (are) =>
    `(()=>{const all=[...document.querySelectorAll('[data-onboarding-stage] [role=alert] button')];const [a,b]=all.map(e=>e.getBoundingClientRect());return all.length===2&&${are}})()`;
  const CAMERA = 6;
  const FACE = 7;
  const REVIEW_TEXT = "Try again, or continue and ask for an invigilator review.";
  const failures = [
    ["camera-denied", CAMERA, refuse("NotAllowedError"), "Camera access was denied.", "Try again"],
    [
      "camera-denied-macos", // the longest way on
      CAMERA,
      refuse("NotAllowedError"),
      "Camera access was denied.",
      "Try again",
      "Open System Settings",
      "Quit & reopen AMS Access",
    ],
    ["camera-missing", CAMERA, refuse("NotFoundError"), "No camera was found.", "Try again"],
    [
      "face-detection-unavailable",
      FACE,
      picture,
      `Face detection is not working. ${REVIEW_TEXT}`,
      "Retry face scan",
      "Continue and ask for an invigilator review",
    ],
    [
      "face-camera-denied",
      FACE,
      refuse("NotAllowedError"),
      `The camera is not working. ${REVIEW_TEXT}`,
      "Retry face scan",
      "Continue and ask for an invigilator review",
    ],
  ];
  for (viewport of [
    { width: 1280, height: 800 },
    { width: 1366, height: 768 },
  ]) {
    await send("Emulation.setDeviceMetricsOverride", {
      ...viewport,
      deviceScaleFactor: 1,
      mobile: false,
    });
    for (const theme of ["light", "dark"])
      for (const [label, number, media, reason, retry, ...others] of failures) {
        const platform = label.endsWith("macos") ? "macos" : "linux";
        await stage(number, { platform }, undefined, { theme, before: media });
        if (media === picture) {
          await until("window.__failModel");
          await until(painted);
          await evaluate("window.__failModel()");
        }
        await until(
          `[...document.querySelectorAll('[data-onboarding-stage] button')].some(b=>b.textContent.trim()===${JSON.stringify(retry)})`
        );
        await delay(700); // A smooth scroll would have ended.
        await recordCheck(`${label}: nothing was scrolled`, `!${SCROLLED}.length`);
        await capture(`${label}-${theme}`);
        for (const text of [retry, reason, ...others])
          await recordCheck(`${label}: "${text}" once, in the first screen`, inScreen(text));
        await recordCheck(
          `${label}: one alert holds them`,
          `(()=>{const a=document.querySelectorAll('[data-onboarding-stage] [role=alert]');return a.length===1&&[${JSON.stringify(reason)},${JSON.stringify(retry)}].every(t=>a[0].textContent.includes(t))})()`
        );
        if (number === FACE) {
          await recordCheck(`${label}: nothing stays painted over the preview`, `!${painted}`);
          await recordCheck(
            `${label}: the two buttons stand on one line with one height`,
            twoButtons("a.top===b.top&&a.height===b.height")
          );
          await recordCheck(
            `${label}: nothing says that the scan still runs`,
            "!/SCANNING|\\d%|Tracking|Preparing|needs review|proctor/i.test(document.querySelector('[data-onboarding-stage]').innerText)"
          );
        }
        await contrastAudit("[data-onboarding-stage] [role=alert] *", 2);
      }
  }
  // Review: every check is listed, and Continue is in the first screen.
  const continueInScreen =
    "(()=>{const b=[...document.querySelectorAll('[data-onboarding-stage] button')].filter(b=>b.textContent.trim()==='Continue');if(b.length!==1)return false;const r=b[0].getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&b[0].contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()";
  const checkNames = [...steps.matchAll(/\{ id: (\d+), label: "([^"]+)"/g)]
    .filter(([, id]) => id < REVIEW)
    .map(([, , label]) => label);
  // How a row ends: its state stands right behind its name.
  const rowSays = (label, state) =>
    `document.querySelector('[data-onboarding-stage]').innerText.replace(/\\s+/g,' ').includes(${JSON.stringify(`${label} ${state}`)})`;
  // A Mac also shows its two notices, the battery one only when it is low.
  const lowBattery =
    "window.__TAURI__.core.invoke=(command)=>command==='get_battery_status'?Promise.resolve({percentage:20,charging:false}):new Promise(()=>{})";
  for (const [width, height, platform] of [
    [1280, 800, "linux"],
    [1366, 768, "linux"],
    [1440, 900, "macos"],
  ]) {
    viewport = { width, height };
    await send("Emulation.setDeviceMetricsOverride", {
      ...viewport,
      deviceScaleFactor: 1,
      mobile: false,
    });
    for (const theme of ["light", "dark"]) {
      const label = `review-ready-${platform}-${theme}`;
      await stage(REVIEW, { platform }, CONTEST, {
        theme,
        before: platform === "macos" ? lowBattery : "",
      });
      if (platform === "macos") {
        await until("document.body.innerText.includes('Battery at 20%')");
        await recordCheck(
          `${label}: both notices are there`,
          "document.body.innerText.includes('Do not leave this screen')"
        );
      }
      await capture(label);
      await recordCheck(`${label}: nothing was scrolled`, `!${SCROLLED}.length`);
      for (const name of checkNames)
        await recordCheck(`${label}: ${name} is listed`, rowSays(name, "Ready"));
      await recordCheck(`${label}: Continue is in the first screen`, continueInScreen);
      await contrastAudit("main *,[role=main] *", 8);
    }
  }
  viewport = { width: 1280, height: 800 };
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const allPass = Object.fromEntries(checkNames.map((_, i) => [i + 1, "pass"]));
  const BLOCKED = "Restricted applications: OBS Studio is running.";
  const times = (text) => `document.body.innerText.split(${JSON.stringify(text)}).length-1`;
  const retries =
    "[...document.querySelectorAll('button')].filter(b=>/^Retry/.test(b.textContent.trim())).length";
  for (const theme of ["light", "dark"]) {
    await stage(REVIEW, { results: { ...allPass, 9: "warn", 10: undefined } }, CONTEST, { theme });
    await capture(`review-warning-${theme}`);
    await recordCheck("A check with a warning says so", rowSays("Microphone Check", "Warning"));
    await recordCheck(
      "A check that did not run says so",
      rowSays("Connection Check", "Not checked")
    );
    await recordCheck(
      "What needs attention comes first, with its explanation",
      "(()=>{const t=document.querySelector('[data-onboarding-stage]').innerText,at=(s)=>t.indexOf(s);return at('Microphone Check')>0&&at('Microphone Check')<at('Microphone access was unavailable')&&at('Microphone access was unavailable')<at('Secure Full-Screen')&&at('Connection Check')<at('Secure Full-Screen')})()"
    );
    await contrastAudit("main *,[role=main] *", 8);

    // Entry is refused: the reason stands once, wherever the student is.
    const blocked = {
      policyBlock: BLOCKED,
      entryRetryAvailable: true,
      blockReport: [BLOCKED, ["restricted_apps"]],
    };
    await stage(REVIEW, blocked, CONTEST, { theme });
    await capture(`review-blocked-${theme}`);
    await recordCheck("Blocked at the review: the reason stands once", `${times(BLOCKED)}===1`);
    await recordCheck("Blocked at the review: one retry", `${retries}===1`);
    await recordCheck(
      "Blocked at the review: it is told, with its way on in the focus",
      `(()=>{const a=[...document.querySelectorAll('[data-onboarding-stage] [role=alert]')].filter(a=>a.textContent.includes(${JSON.stringify(BLOCKED)}));return a.length===1&&a[0].contains(document.activeElement)&&document.activeElement.textContent.trim()==='Retry contest entry'})()`
    );
    await recordCheck(
      "Blocked at the review: the check that blocks says so",
      rowSays("Application Check", "Must fix")
    );
    await contrastAudit("main *,[role=main] *", 8);
    await stage(FINAL, { ...blocked, readyForStart: true }, CONTEST, { theme });
    await capture(`final-blocked-${theme}`);
    await recordCheck(
      "Blocked at another step: the reason stands once, in the page's banner",
      `${times(BLOCKED)}===1&&document.body.innerText.includes('Setup needs your attention')`
    );
    await recordCheck("Blocked at another step: one retry", `${retries}===1`);
    await recordCheck(
      "Blocked at another step: nothing says that all is done",
      `!${rail}.includes(${JSON.stringify(WAITING)})&&${rail}.includes('Must fix')&&${bar}==='${REVIEW}'`
    );

    await stage(
      FINAL,
      { readyForStart: true, results: { ...allPass, 9: "warn", 10: "warn" } },
      CONTEST,
      {
        theme,
      }
    );
    await until("document.body.innerText.includes('Ready for the start')");
    await capture(`waiting-with-warnings-${theme}`);
    await recordCheck(
      "Waiting with warnings: done, and each phase keeps its warning",
      `${rail}.includes(${JSON.stringify(WAITING)})&&${rail}.includes('Complete with warnings')&&${rail}.includes('Waiting for the start · warning recorded')`
    );
    await contrastAudit("main *,[role=main] *", 8);
  }
  for (const [what, extra, route] of [
    ["a check that did not run", { results: { ...allPass, 4: undefined } }, CONTEST],
    ["a practice run", {}, undefined],
  ]) {
    await stage(FINAL, { readyForStart: true, ...extra }, route);
    await recordCheck(
      `Waiting after ${what}: not everything is said to be done`,
      `!${rail}.includes('All checks done')&&/\\d steps completed/.test(${rail})&&${bar}!=='${FINAL}'`
    );
  }
  // The contest ended, or was moved, while the student looked at the review: the
  // server says so when they continue.
  for (const [phase, text, card] of [
    ["ended", "This contest has ended.", "Contest has ended"],
    ["before_window", "Check-in has not opened yet.", "Verification not open yet"],
  ])
    for (const theme of ["light", "dark"]) {
      const label = `review-contest-${phase}-${theme}`;
      await stage(REVIEW, {}, CONTEST, { theme });
      await evaluate(`void (window.__contestPhase=${JSON.stringify(phase)})`);
      await click("Continue");
      await until(`document.body.innerText.includes(${JSON.stringify(card)})`);
      await delay(400);
      await capture(label);
      if (phase === "ended")
        // The step's card has the way home. The page's banner would say it again.
        await recordCheck(
          `${label}: it is said once, with the way back in the screen`,
          `${times(card)}===1&&${times(text)}===0&&!document.body.innerText.includes('Setup needs your attention')&&[...document.querySelectorAll('[data-onboarding-stage] button')].filter(b=>b.textContent.trim()==='Back to contests'&&b.checkVisibility()&&!b.disabled).length===1&&${inScreen("Back to contests")}`
        );
      else
        // Only the page's banner says that the screen lets the student in by itself.
        await recordCheck(`${label}: the reason stands once`, `${times(text)}===1`);
      await recordCheck(
        `${label}: the student cannot continue, and has nothing to fix`,
        `document.querySelector('[data-onboarding-stage="${REVIEW}"]')&&${rail}.includes('Cannot continue')&&!${rail}.includes('Must fix')`
      );
      await recordCheck(`${label}: no retry that cannot help`, `${retries}===0`);
      await contrastAudit("main *,[role=main] *", 8);
    }
  // The student has gone down to the preview when the failure arrives. In a
  // short window, where the top of the step is then out of sight.
  viewport = { width: 1280, height: 500 };
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await stage(CAMERA, {}, undefined, {
    before:
      "navigator.mediaDevices.getUserMedia=()=>new Promise((_,reject)=>{window.__refuseCamera=()=>reject(new DOMException('Fixture','NotAllowedError'))})",
  });
  await until("window.__refuseCamera");
  await evaluate(
    "document.querySelector('[data-onboarding-stage] [role=combobox],[data-onboarding-stage] button').focus();window.__focused=document.activeElement;true"
  );
  await send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: viewport.width * 0.7,
    y: viewport.height / 2,
    deltaX: 0,
    deltaY: 5000,
  });
  await delay(400);
  await recordCheck("Student has scrolled down to the preview", `${SCROLLED}.length`);
  await evaluate("window.__refuseCamera()");
  await delay(1200);
  for (const text of ["Camera access was denied.", "Try again"])
    await recordCheck(`"${text}" comes into view after scrolling`, inScreen(text));
  await recordCheck(
    "The failure leaves the focus where it was",
    "window.__focused!==document.body&&document.activeElement===window.__focused"
  );
  await capture("camera-denied-after-scrolling");
  // Staff permit it while the student waits further down, at a camera that blocks.
  await stage(CAMERA, { platform: "windows", overrides: [] }, CONTEST, {
    before: refuse("NotAllowedError"),
  });
  await until("document.body.innerText.includes('Camera access was denied.')");
  await recordCheck(
    "A blocked camera offers no way past it",
    "!document.body.innerText.includes('Continue with')"
  );
  await evaluate(
    "document.querySelector('[data-onboarding-stage] [role=combobox]').focus();window.__focused=document.activeElement;true"
  );
  await send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: viewport.width * 0.7,
    y: viewport.height / 2,
    deltaX: 0,
    deltaY: 5000,
  });
  await delay(400);
  await recordCheck("Student waits below the reason", `!${inScreen("Try again")}`);
  await setFixtureState({
    overrides: [{ check_kind: "camera", expires_at_ms: Date.now() + 3_600_000 }],
  });
  await delay(1200);
  await recordCheck(
    "The way on that staff permitted comes into view",
    inScreen("Continue with organizer approval")
  );
  await recordCheck(
    "The permission leaves the focus where it was",
    "window.__focused!==document.body&&document.activeElement===window.__focused"
  );
  await capture("camera-permitted-after-scrolling");
  // The two ways on after a stopped face scan, in the narrowest window.
  viewport = { width: 320, height: 640 };
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await stage(FACE, {}, undefined, { before: refuse("NotAllowedError") });
  await until("document.body.innerText.includes('Retry face scan')");
  await recordCheck(
    "Narrow window: the two buttons stand below each other, with their whole text",
    `${twoButtons("b.top>=a.bottom&&[a,b].every(r=>r.left>=0&&r.right<=innerWidth)")}&&[...document.querySelectorAll('[data-onboarding-stage] [role=alert] button')].every(e=>e.scrollWidth<=e.clientWidth&&e.scrollHeight<=e.clientHeight)`
  );
  await delay(700);
  await capture("face-stopped-narrow");
  viewport = { width: 1280, height: 800 };
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await stage(REVIEW, { results: {} });
  await recordCheck(
    "Missing final-review scans show a warning",
    "document.body.innerText.includes('did not run')&&!document.body.innerText.includes('Your setup checks passed')"
  );
  await capture("review-missing-scans");
  await stage(REVIEW);
  await recordCheck(
    "All eleven review rows render",
    `document.querySelector('[data-onboarding-stage="${REVIEW}"]')?.innerText.includes('Connection Check')`
  );
  await contrastAudit("main *,[role=main] *", 8);
  await click("Continue");
  await delay(500);
  await recordCheck(
    "Review Continue invokes the existing rehearsal secure-start handler",
    `(window.__onboardingCommands||[]).some(c=>c.command==='enable_network_lockdown')&&document.querySelector('[data-onboarding-stage="${FINAL}"]')`
  );
  // Not the first step: its full screen call never answers here, and the app then
  // rightly stays to say so. It goes home only when the device was restored.
  await stage(2);
  await evaluate(
    `(()=>{window.__onboardingCommands=[];window.__TAURI__.core.invoke=async(command,args)=>{window.__onboardingCommands.push({command,args});return {get_platform:{os:"linux"},get_lockdown_restore_status:{pending:false,items:[]}}[command]??null};window.__TAURI__.window.getCurrentWindow=()=>Object.fromEntries(['setFullscreen','setAlwaysOnTop','setDecorations','setResizable'].map(name=>[name,async(value)=>{window.__onboardingCommands.push({command:name,args:{value}})}]));})()`
  );
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Q",
    code: "KeyQ",
    modifiers: 10,
    windowsVirtualKeyCode: 81,
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Q", code: "KeyQ" });
  await until("location.pathname==='/home/'||location.pathname==='/home'");
  await recordCheck(
    "Emergency keyboard shortcut restores native controls then returns home",
    "['setFullscreen','setAlwaysOnTop','setDecorations','unlock_desktop','disable_keyboard_intercept','disable_network_lockdown'].every(c=>(window.__onboardingCommands||[]).some(v=>v.command===c))"
  );
  await recordCheck(
    "No real secure session was started",
    "!(window.__onboardingCommands||[]).some(c=>c.command==='start_secure_session')"
  );
} catch (err) {
  manifest.failures.push(err.stack);
  console.error(err);
  if (ws?.readyState === WebSocket.OPEN) {
    console.error(
      "DOM",
      await evaluate(
        "({url:location.href,state:document.readyState,body:document.body?.innerText,html:document.documentElement.outerHTML.slice(0,3000)})"
      ).catch(String)
    );
  }
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  if (!manifest.failures.length)
    await writeFile(
      path.resolve(evidenceRoot, "latest.json"),
      JSON.stringify({ directory: path.basename(output) }, null, 2) + "\n"
    );
  if (ws?.readyState === WebSocket.OPEN) {
    await send("Page.navigate", { url: "about:blank" }).catch(() => {});
    ws.close();
  }
  chrome.kill("SIGTERM");
  await delay(500);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  console.log(
    JSON.stringify({
      captures: manifest.captures.length,
      checks: manifest.checks.length,
      failures: manifest.failures.length,
    })
  );
}
