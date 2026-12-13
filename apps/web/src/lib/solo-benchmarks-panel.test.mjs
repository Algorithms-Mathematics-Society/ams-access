// Runs the Judge panel's real effects and handlers with controlled browser IO,
// the way team-benchmarks.test.mjs runs the team panel.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as teamHelpers from "./team-benchmarks.ts";
import * as soloHelpers from "./solo-benchmarks.ts";
import * as flamegraph from "./flamegraph.ts";

const source = readFileSync(
  new URL("../app/session/contest/components/SoloBenchmarks.tsx", import.meta.url),
  "utf8"
);
const slots = [],
  effects = [],
  pending = [],
  requests = [],
  ticks = [];
let cursor = 0,
  generation = 1,
  authListener;
const changed = (deps, previous) => !previous || deps.some((v, j) => !Object.is(v, previous[j]));
const react = {
  useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [
      slots[i],
      (v) => {
        slots[i] = typeof v === "function" ? v(slots[i]) : v;
      },
    ];
  },
  useMemo(fn, deps) {
    const i = cursor++;
    if (changed(deps, slots[i]?.deps)) slots[i] = { deps, value: fn() };
    return slots[i].value;
  },
  useCallback(fn) {
    return fn;
  },
  useRef(initial) {
    const i = cursor++;
    return (slots[i] ??= { current: initial });
  },
  useEffect(fn, deps) {
    const i = cursor++;
    if (changed(deps, effects[i]?.deps))
      pending.push(() => {
        effects[i]?.cleanup?.();
        effects[i] = { deps, cleanup: fn() };
      });
  },
};
const ex = {};
new Function(
  "require",
  "exports",
  "fetch",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
)(
  (name) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime")
      return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (name.includes("team-benchmarks")) return teamHelpers;
    if (name.includes("solo-benchmarks")) return soloHelpers;
    if (name.endsWith("lib/flamegraph")) return flamegraph;
    if (name.includes("candidate-auth"))
      return { authHeaders: () => ({ Authorization: "Bearer test" }), participantToken: () => "t" };
    if (name.includes("proctor-api"))
      return {
        authGeneration: () => generation,
        subscribeAuthChanges: (fn) => {
          authListener = fn;
          return () => {};
        },
      };
    if (name.includes("api-base")) return { resolveApiBase: () => "/api" };
    return new Proxy({}, { get: (_, key) => String(key) });
  },
  ex,
  (url, options) => {
    const request = { url, ...options };
    requests.push(request);
    return new Promise((resolve) => {
      request.resolve = resolve;
    });
  },
  () => 1,
  () => {},
  (fn) => ticks.push(fn),
  () => {}
);
const render = () => {
  cursor = 0;
  const result = ex.SoloBenchmarks({ contestUid: "contest", visible: true });
  while (pending.length) pending.shift()();
  return result;
};
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [
    node,
    ...(Array.isArray(node.props?.children) ? node.props.children : [node.props?.children])
      .flat(Infinity)
      .flatMap(nodes),
  ];
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const json = (value) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const uid = (n) => `${String(n).padStart(8, "0")}-1111-1111-1111-111111111111`;
// Twelve submissions to one problem, the newest still queued: two pages of
// history, and a panel that polls.
const history = Array.from({ length: 12 }, (_, i) => ({
  uid: uid(i),
  revision: 12 - i,
  status: i === 0 ? "queued" : "ok",
  pending_remeasurement: i === 0,
  median_ns: 250_000,
  iqr_ns: 500,
  has_profile: false,
  problem_label: "B",
  speedup: 2,
  baseline_median_ns: 500_000,
}));
const pager = (tree) => nodes(tree).find((n) => n.props?.label === "Measurement pages");

render();
assert.equal(requests.length, 1, "opening the panel loads the history");
requests[0].resolve(json(history));
await settle();
let tree = render();
tree = render();
assert.equal(pager(tree).props.page, 1);
assert.equal(ticks.length, 1, "an open measurement starts the poll");

// A poll that lands while an earlier read is still out must not start a
// second one: on a slow server the answers can arrive out of order, and the
// older one would put "Queued" back over a measurement that has finished.
ticks[0]();
assert.equal(requests.length, 2);
ticks[0]();
assert.equal(requests.length, 2, "one history read at a time");

// Reading the second page while the newest run is still queued: the poll
// brings the same history back, and that is not a reason to turn the page.
pager(tree).props.onChange(2);
tree = render();
assert.equal(pager(tree).props.page, 2);
requests[1].resolve(json(history));
await settle();
tree = render();
tree = render();
assert.equal(pager(tree).props.page, 2, "a poll keeps the page being read");
ticks[0]();
assert.equal(requests.length, 3, "the poll resumes once the read has finished");

// The line above the measurements is the summary, tone included.
const best = (tree) => nodes(tree).find((n) => /^Your best/.test(n.props?.title ?? ""));
assert.equal(best(tree).props.status, "success");
assert.equal(best(tree).props.title, "Your best on problem B: 2\u00d7 faster than the starter.");

// Refresh is the contestant asking for the newest measurements, as in the
// team panel: it returns to page 1. Only the poll leaves the page alone.
const refresh = (tree) => nodes(tree).find((n) => n.props?.label === "Refresh measurements");
requests[2].resolve(json(history));
await settle();
tree = render();
assert.equal(pager(tree).props.page, 2);
refresh(tree).props.onClick();
assert.equal(requests.length, 4);
requests[3].resolve(json(history));
await settle();
tree = render();
tree = render();
assert.equal(pager(tree).props.page, 1, "Refresh returns to the newest measurements");

console.log(
  "solo benchmarks panel: single-flight poll, page, Refresh, summary and abandoned reads pass"
);
