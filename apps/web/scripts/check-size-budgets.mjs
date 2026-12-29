#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Another folder only for this script's own test.
const root = process.env.AMS_WEB_ROOT ?? join(__dirname, "..");

function readBudget(name, fallback, unitBytes) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`Invalid ${name}: expected a positive number, got ${process.env[name]}`);
    process.exit(1);
  }
  return value * unitBytes;
}

const budgets = {
  outBytes: readBudget("AMS_BUDGET_WEB_OUT_MB", 45, 1024 * 1024),
  publicMediaPipeBytes: readBudget("AMS_BUDGET_MEDIAPIPE_MB", 40, 1024 * 1024),
  maxJsChunkBytes: readBudget("AMS_BUDGET_JS_CHUNK_KB", 500, 1024),
  defaultRouteJsBytes: readBudget("AMS_BUDGET_ROUTE_JS_KB", 460, 1024),
  // Each screen loads every style sheet: 257 KiB, measured 2026-12-26.
  routeCssBytes: readBudget("AMS_BUDGET_ROUTE_CSS_KB", 265, 1024),
  // Also what a screen loads later, which no page names: 3907 KiB, measured 2026-12-26.
  allJsBytes: readBudget("AMS_BUDGET_ALL_JS_KB", 4050, 1024),
};

// JS each exported screen executes on load, in KiB. Measured 2026-10-02 plus
// ~15% headroom: tight enough that one shared library leaking into every
// screen fails here (a 257 KiB KaTeX chunk once rode the root layout onto
// Login, Home and Onboarding while the largest-chunk check stayed green).
// Screens not listed use AMS_BUDGET_ROUTE_JS_KB.
const routeJsBudgetsKiB = {
  // Optional lazy Boost startup loader measures 600.57 KiB; retain a narrow margin.
  "/": 608,
  "/login/": 680,
  "/home/": 960,
  // v4.8.0 adds Location setup, fresh-photo resume and service/recovery UI.
  // The integrated CI export measures 0.77 MiB (~789 KiB). Allow 800 KiB
  // for that reviewed feature growth; other route/chunk/asset caps stay fixed.
  "/session/onboarding/": 800,
  "/results/": 640,
  // Multi-file editor/recovery and offline Boost reader measured 1917.39 KiB.
  // The 5.2 round of team-round work -- the full-page team view with its own
  // flamegraph renderer, teammate notices, the part picker, and microphone
  // selection -- took it to the 1940 ceiling exactly, leaving under 10 KiB of
  // margin. That is not a budget, it is a coin flip on whatever the minifier
  // does next, and three PRs in a row failed this check for reasons that had
  // nothing to do with their own size. Raised once, deliberately, with room
  // for the round to finish; it is not an invitation to spend it.
  "/session/contest/": 2000,
};

function dirSize(path) {
  if (!existsSync(path)) return 0;
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? dirSize(child) : statSync(child).size;
  }
  return total;
}

function files(path, matcher, out = []) {
  if (!existsSync(path)) return out;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) files(child, matcher, out);
    else if (matcher(child)) out.push(child);
  }
  return out;
}

function fmt(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

const checks = [];
const outDir = join(root, "out");
const mediaPipeDir = join(root, "public/mediapipe");

if (!existsSync(outDir)) {
  console.error("Size budget check failed: static export out/ is missing. Run next build first.");
  process.exit(1);
}

const jsChunks = files(join(outDir, "_next/static"), (path) => path.endsWith(".js"));
const largestChunk = jsChunks
  .map((path) => ({ path, size: statSync(path).size }))
  .sort((a, b) => b.size - a.size)[0];

if (!largestChunk) {
  console.error("Size budget check failed: no JS chunks found in out/_next/static.");
  process.exit(1);
}

checks.push({ label: "static export out/", actual: dirSize(outDir), budget: budgets.outBytes });
checks.push({
  label: "public/mediapipe/",
  actual: dirSize(mediaPipeDir),
  budget: budgets.publicMediaPipeBytes,
});
checks.push({
  label: `largest JS chunk (${relative(root, largestChunk.path)})`,
  actual: largestChunk.size,
  budget: budgets.maxJsChunkBytes,
});
checks.push({
  label: "all JS in _next/static",
  actual: jsChunks.reduce((sum, path) => sum + statSync(path).size, 0),
  budget: budgets.allJsBytes,
});

// Per screen: every <script src> the page loads, excluding noModule polyfills
// (a modern webview skips them). Shared chunks count once per screen.
const pages = files(outDir, (path) => path.endsWith(".html"));
if (pages.length === 0) {
  console.error("Size budget check failed: no exported HTML pages found in out/.");
  process.exit(1);
}
for (const page of pages) {
  const rel = relative(outDir, page).split("\\").join("/");
  const route =
    rel === "index.html" ? "/" : rel.endsWith("/index.html") ? `/${rel.slice(0, -10)}` : `/${rel}`;
  const html = readFileSync(page, "utf8");
  const styles = new Set(
    [...html.matchAll(/\bhref="(\/_next\/static\/[^"]+\.css)"/g)].map(([, href]) => href)
  );
  checks.push({
    label: `screen CSS ${route}`,
    actual: [...styles].reduce((sum, href) => sum + statSync(join(outDir, href)).size, 0),
    budget: budgets.routeCssBytes,
  });
  const scripts = new Set();
  for (const tag of html.match(/<script\b[^>]*>/g) ?? []) {
    if (/\bnomodule\b/i.test(tag)) continue;
    const src = tag.match(/\bsrc="(\/_next\/static\/[^"]+\.js)"/)?.[1];
    if (src) scripts.add(src);
  }
  let actual = 0;
  for (const src of scripts) {
    const path = join(outDir, src);
    if (!existsSync(path)) {
      console.error(`Size budget check failed: ${route} references missing ${src}.`);
      process.exit(1);
    }
    actual += statSync(path).size;
  }
  const kib = routeJsBudgetsKiB[route];
  checks.push({
    label: `screen JS ${route}`,
    actual,
    budget: kib === undefined ? budgets.defaultRouteJsBytes : kib * 1024,
  });
}

let failed = false;
for (const check of checks) {
  const ok = check.actual <= check.budget;
  failed ||= !ok;
  console.log(`${ok ? "OK" : "FAIL"} ${check.label}: ${fmt(check.actual)} / ${fmt(check.budget)}`);
}

if (failed) {
  console.error("Size budget check failed. Adjust budgets intentionally or reduce assets/chunks.");
  process.exit(1);
}
