import { strict as assert } from "node:assert";
import {
  parseBenchmarks,
  benchmarkStatus,
  benchmarkTrend,
  readBoundedResponse,
  rememberProfile,
} from "./team-benchmarks.ts";
const run = {
  uid: "11111111-1111-1111-1111-111111111111",
  revision: 3,
  status: "ok",
  median_ns: 100,
  iqr_ns: 5,
  repetitions: 7,
  instructions: 400,
  has_profile: true,
  parts_profile: [{ owner: "1", share: 0.5, top_symbols: [["foo", 40]] }],
};
const parsed = parseBenchmarks([run]);
assert.equal(parsed[0].parts[0].symbols[0][0], "foo");
assert.equal(parsed[0].error, null);
assert.equal(parseBenchmarks([{ ...run, error: null }])[0].error, null);
assert.equal(
  parseBenchmarks([{ ...run, error: "Too noisy; retrying." }])[0].error,
  "Too noisy; retrying."
);
assert.equal(parseBenchmarks([{ ...run, error: "x".repeat(1000) }])[0].error.length, 300);
assert.equal(parsed[0].iqr, 5);
const pendingRuns = parseBenchmarks([{ ...run, status: "noisy", pending_remeasurement: true }]);
assert.match(benchmarkStatus(pendingRuns[0]), /Re-measuring\. Not a regression/);
assert.equal(benchmarkTrend(pendingRuns).length, 0);
assert.equal(benchmarkTrend(parsed).length, 1);
assert.throws(() => parseBenchmarks([run, run]));
assert.throws(() => parseBenchmarks([{ ...run, uid: "../../secret" }]));
assert.deepEqual(
  parseBenchmarks([{ ...run, parts_profile: [{ owner: "x", share: Infinity }] }])[0].parts,
  []
);
assert.equal((await readBoundedResponse(new Response("abc"), 3)).length, 3);
await assert.rejects(readBoundedResponse(new Response("abcd"), 3), /too large/);
console.log("benchmark parsing, pending trend and stream limits pass");

// Execute the component's real effects and handlers with controlled browser IO.
const { readFileSync } = await import("node:fs");
const ts = (await import("typescript")).default;
const helpers = await import("./team-benchmarks.ts");
const source = readFileSync(
  new URL("../app/session/contest/components/TeamBenchmarks.tsx", import.meta.url),
  "utf8"
);
const slots = [],
  effects = [],
  pending = [],
  requests = [],
  revoked = [],
  ticks = [];
let cursor = 0,
  token = "signed-in",
  epoch = 1,
  authListener,
  resolveRequest;
const flamegraph = await import("./flamegraph.ts");
const react = {
  useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = initial;
    return [
      slots[i],
      (v) => {
        slots[i] = typeof v === "function" ? v(slots[i]) : v;
      },
    ];
  },
  useMemo(fn) {
    return fn();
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
    if (!effects[i] || deps.some((v, j) => !Object.is(v, effects[i].deps[j])))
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
  "URL",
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
    if (name.includes("team-benchmarks")) return helpers;
    if (name.includes("flamegraph")) return flamegraph;
    if (name.includes("candidate-auth"))
      return {
        authHeaders: () => ({ Authorization: "Bearer test" }),
        participantToken: () => token,
      };
    if (name.includes("proctor-api"))
      return {
        authGeneration: () => epoch,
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
    requests.push({ url, ...options });
    return new Promise((resolve) => {
      resolveRequest = resolve;
    });
  },
  () => 1,
  () => {},
  { createObjectURL: () => "blob:test", revokeObjectURL: (url) => revoked.push(url) },
  (fn) => ticks.push(fn),
  () => {}
);
const render = (visible, contestUid = "contest") => {
  cursor = 0;
  const result = ex.TeamBenchmarks({ contestUid, visible });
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
    ...nodes(node.props?.description),
  ];
}
const json = (value) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

render(false);
assert.equal(requests.length, 0);
render(true);
assert.equal(requests.length, 1);
assert.equal(requests[0].headers.Authorization, "Bearer test");
render(true);
assert.equal(requests.length, 1, "renders do not start more requests");
epoch++;
const resolveStale = resolveRequest;
authListener();
assert.equal(requests[0].signal.aborted, true, "sign out aborts request");
assert.equal(requests.length, 2, "a new sign-in reloads the visible history");
resolveStale(json([run]));
await new Promise((r) => setImmediate(r));
assert.deepEqual(slots[0], [], "stale authenticated response is discarded");
render(false);
assert.equal(requests[1].signal.aborted, true, "hidden view aborts request");
render(true);
assert.equal(requests.length, 3);
render(false);
assert.equal(requests[2].signal.aborted, true, "hidden view aborts request");

// The profile is drawn from data the app parses, never from markup the worker
// sent: no path exists for a profile to inject anything into the document.
assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML\s*=/);
// Folded stacks are not offered as a file; they are read and drawn.
assert.doesNotMatch(source, /download/i);
// The run, with its flamegraph, is ahead of the trend chart (the browser harness checks the layout).
assert.ok(
  source.indexOf("<RunDetail") < source.indexOf("<Trend trend"),
  "run detail precedes the trend"
);
assert.match(source, /parseFoldedStacks/);

render(true);
resolveRequest(json([run]));
await new Promise((r) => setImmediate(r));

// Selecting a run fetches its profile and draws it, with no button to press.
const detail = (tree) => nodes(tree).find((n) => n.props?.run !== undefined);
let tree = render(true);
assert.equal(detail(tree).props.run.uid, run.uid, "the newest run is selected on load");
const stacksRequest = requests.at(-1);
assert.match(stacksRequest.url, /\/stacks$/, "the profile artifact is requested for the selection");
resolveRequest(
  new Response("main;foo 90\nmain;[external] 10\n", { headers: { "content-type": "text/plain" } })
);
await new Promise((r) => setImmediate(r));
tree = render(true);
const profile = detail(tree).props.profile;
assert.ok(profile, "the folded stacks become a profile the app draws");
assert.equal(profile.total, 100);
assert.equal(profile.frames[0].name, "All samples");
assert.ok(
  profile.frames.some((f) => f.name === "foo" && f.value === 90),
  "the hot frame survives the parse"
);
assert.equal(
  profile.frames.find((f) => f.name === "foo").owner,
  "1",
  "a frame the profile attributes is coloured by the part that owns it"
);
// An artifact that does not arrive as text is refused rather than drawn.
assert.match(source, /The measurement came back in an unexpected format/);

// A failed request belongs to the old identity and must clear on sign-out.
nodes(render(true))
  .find((n) => n.props?.label === "Refresh measurements")
  .props.onClick();
resolveRequest(new Response("unavailable", { status: 503 }));
await new Promise((r) => setImmediate(r));
const errorBanner = () =>
  nodes(render(true)).find((n) => n.type === "Banner" && n.props.status === "error");
assert.ok(errorBanner());
const beforeSignOut = requests.length;
token = null;
epoch++;
authListener();
assert.equal(requests.length, beforeSignOut, "sign-out must not fetch another history");
assert.equal(errorBanner(), undefined, "sign-out clears the old identity's request error");

// Paging only changes the rendered slice of the already-loaded history.
token = "next-session";
epoch++;
authListener();
const history = Array.from({ length: 61 }, (_, i) => ({
  ...run,
  uid: `11111111-1111-1111-1111-${String(i).padStart(12, "0")}`,
  revision: i + 1,
}));
resolveRequest(json(history));
await new Promise((r) => setImmediate(r));
const runRows = () =>
  nodes(render(true)).filter(
    (n) => n.type === "ListItem" && n.props?.["aria-current"] !== undefined
  );
const pager = () => nodes(render(true)).find((n) => n.type === "Pagination");
assert.equal(runRows().length, 10);
// After the newly selected run has asked for its profile: paging itself must
// add nothing.
const pagingRequests = requests.length;
pager().props.onChange(7);
assert.equal(runRows().length, 1, "the last page holds the remainder");
assert.equal(requests.length, pagingRequests, "paging makes no requests");
nodes(render(true))
  .find((n) => n.props?.label === "Refresh measurements")
  .props.onClick();
resolveRequest(json(history.slice(0, 30)));
await new Promise((r) => setImmediate(r));
assert.equal(pager().props.page, 1, "a reload returns to the newest measurements");
assert.equal(runRows().length, 10);
epoch++;
authListener();
resolveRequest(json(history));
await new Promise((r) => setImmediate(r));
assert.equal(pager().props.page, 1, "identity changes reset pagination");

// A queued run is polled for. The poll is not the team pressing Refresh: it
// must not turn the page they are reading, and it must not overlap itself.
nodes(render(true))
  .find((n) => n.props?.label === "Refresh measurements")
  .props.onClick();
const queued = [{ ...history[0], status: "queued", has_profile: false }, ...history.slice(1)];
resolveRequest(json(queued));
await new Promise((r) => setImmediate(r));
render(true);
assert.equal(ticks.length, 1, "an open measurement starts the poll");
pager().props.onChange(3);
const beforePoll = requests.length;
ticks[0]();
ticks[0]();
assert.equal(requests.length, beforePoll + 1, "one history read at a time");
resolveRequest(json(queued));
await new Promise((r) => setImmediate(r));
assert.equal(pager().props.page, 3, "a poll keeps the page being read");
ticks[0]();
assert.equal(requests.length, beforePoll + 2, "the poll resumes once the read has finished");
resolveRequest(json(history));
await new Promise((r) => setImmediate(r));

// A read abandoned by a sign-in change answers late. It must not hand the
// Refresh button back while the new identity's read is still out: a press
// there starts a second read beside it.
const refreshButton = () =>
  nodes(render(true)).find((n) => n.props?.label === "Refresh measurements");
refreshButton().props.onClick();
const answerLate = resolveRequest;
epoch++;
authListener();
answerLate(json(history));
await new Promise((r) => setImmediate(r));
assert.equal(refreshButton().props.isDisabled, true, "still reading for the new sign-in");
resolveRequest(json(history));
await new Promise((r) => setImmediate(r));
assert.equal(refreshButton().props.isDisabled, false);

// The worker sends top_symbols as {symbol, samples} objects (tests/fixtures/bench/ok.json).
const workerShape = parseBenchmarks([
  {
    ...run,
    parts_profile: [
      {
        owner: "1",
        share: 0.97,
        top_symbols: [{ symbol: "ingest(int)", samples: 594 }, { symbol: 1 }],
      },
    ],
  },
]);
assert.deepEqual(workerShape[0].parts[0].symbols, [["ingest(int)", 594]]);

// Profiles are immutable per run: bounded, newest kept, and reused across close/open.
let cache = new Map();
for (const id of ["a", "b", "c", "a", "d"]) cache = rememberProfile(cache, id, id, 3);
assert.deepEqual([...cache.keys()], ["c", "a", "d"], "bounded; oldest evicted, reuse refreshes");

const stacksCount = () => requests.filter((r) => r.url.endsWith("/stacks")).length;
token = "cache-session";
epoch++;
authListener();
render(true);
resolveRequest(json([run]));
await new Promise((r) => setImmediate(r));
render(true);
const beforeReopen = stacksCount();
resolveRequest(new Response("main;foo 100\n", { headers: { "content-type": "text/plain" } }));
await new Promise((r) => setImmediate(r));
assert.ok(detail(render(true)).props.profile, "profile cached");
render(false);
render(true);
resolveRequest(json([run]));
await new Promise((r) => setImmediate(r));
const reopened = detail(render(true));
assert.equal(stacksCount(), beforeReopen, "reopening does not refetch the cached profile");
assert.ok(reopened.props.profile, "cached profile is shown after reopen");
assert.equal(reopened.props.profiling, false, "no stale loading state");
render(true, "other-contest");
resolveRequest(json([{ ...run, uid: "22222222-2222-2222-2222-222222222222" }]));
await new Promise((r) => setImmediate(r));
assert.equal(detail(render(true, "other-contest")).props.profile, null, "team change clears");
assert.equal(stacksCount(), beforeReopen + 1, "other team fetches its own profile");
console.log("benchmark profile cache passes");

// B-12: ams-api's `waiting` is "not dispatched yet" and `queued` is "in
// progress". The two captions were the other way round in both panels.
{
  const { openRunCaption } = await import("./team-benchmarks.ts");
  const { readFileSync } = await import("node:fs");
  const waiting = openRunCaption("waiting"),
    queued = openRunCaption("queued");
  assert.match(waiting.text, /^Not started yet\./);
  assert.doesNotMatch(`${waiting.label} ${waiting.text}`, /Measuring|Being measured/);
  assert.equal(waiting.label, "Waiting to start");
  assert.match(queued.text, /^Being measured\./);
  assert.equal(queued.label, "Measuring");
  // Each panel's run detail, rendered for an open run in either status.
  const solo = await import("./solo-benchmarks.ts");
  for (const name of ["SoloBenchmarks", "TeamBenchmarks"]) {
    const panel = readFileSync(
      new URL(`../app/session/contest/components/${name}.tsx`, import.meta.url),
      "utf8"
    );
    const exported = {};
    new Function(
      "require",
      "exports",
      ts.transpileModule(`${panel}\nexports.RunDetailForTest = RunDetail;`, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
      }).outputText
    )((module) => {
      if (module === "react") return react;
      if (module === "react/jsx-runtime")
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
        };
      if (module.includes("team-benchmarks")) return helpers;
      if (module.includes("solo-benchmarks")) return solo;
      return new Proxy({}, { get: (_, key) => String(key) });
    }, exported);
    for (const status of ["waiting", "queued"]) {
      const tree = exported.RunDetailForTest({
        run: { status, revision: 1, parts: [], speedup: null },
        profile: null,
        profiling: false,
      });
      const bar = nodes(tree).find((node) => node.type === "ProgressBar");
      const caption = nodes(tree).find(
        (node) => node.type === "Text" && node.props?.children === openRunCaption(status).text
      );
      assert.equal(bar?.props.label, openRunCaption(status).label, `${name} ${status}`);
      assert.ok(caption, `${name} ${status}: caption not shown`);
    }
  }
  console.log("open run captions match the server's statuses");
}
