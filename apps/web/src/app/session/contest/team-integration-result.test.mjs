import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
const source = readFileSync(
  new URL("./components/TeamIntegrationResult.tsx", import.meta.url),
  "utf8"
);
const out = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const module = { exports: {} };
const element = (type, props, key) => ({ type, props, key });
new Function("require", "module", "exports", out)(
  (name) =>
    name === "react/jsx-runtime"
      ? { jsx: element, jsxs: element }
      : name === "@/lib/team-vote"
        ? { integrationStatus: () => "Completed" }
        : new Proxy({}, { get: (_, p) => String(p) }),
  module,
  module.exports
);
function text(node) {
  if (node == null || node === false) return "";
  if (Array.isArray(node)) return node.map(text).join(" ");
  if (typeof node !== "object") return String(node);
  // Banner carries its message as `title`, which is rendered, not metadata.
  return [node.props.label, node.props.title, node.props.description, node.props.children]
    .map(text)
    .join(" ");
}
const result = () => ({
  revision: 4,
  status: "completed",
  verdict: "AC",
  details: {
    integration_verdict: "AC",
    passed_count: 2,
    total_count: 2,
    project_failure: false,
    failing_parts: [],
    substitutions: [{ label: "3", reason: "not supplied", excused: false }],
    parts: [{ label: "3", verdict: "AC", passed_count: 2, total_count: 2, substituted: true }],
  },
});
test("a substituted AC is never rendered as a pass or credited integration", () => {
  const rendered = text(module.exports.TeamIntegrationResult({ result: result() }));
  assert.doesNotMatch(rendered, /\bAC\b/);
  assert.match(rendered, /scores nothing/);
  // The badge names the part, so a team with one borrowed part out of four
  // can see which one to go and sort out.
  assert.match(rendered, /No credit while part 3 is substituted/);
  assert.match(rendered, /Substituted/);
});

test("a part borrowed for an absent member is credited, and says so", () => {
  // The screen behind "agar koi member absent hai toh humari kya galti?":
  // the suite had passed every check and the dialog still read as a refusal.
  const r = result();
  r.details.substitutions = [{ label: "3", reason: "not supplied", excused: true }];
  const rendered = text(module.exports.TeamIntegrationResult({ result: r })).replaceAll(
    /\s+/g,
    " "
  );
  assert.match(rendered, /does not cost your team the integration credit/);
  assert.match(rendered, /absences excused/);
  assert.doesNotMatch(rendered, /No credit while/);
  // Still worth nothing on its own: the part is not the member's work.
  assert.match(rendered, /scores nothing on its own/);
  assert.match(rendered, /Substituted/);
});

test("one excused part does not pardon a second that is not", () => {
  const r = result();
  r.details.substitutions = [
    { label: "2", reason: "not supplied", excused: true },
    { label: "3", reason: "not supplied", excused: false },
  ];
  const rendered = text(module.exports.TeamIntegrationResult({ result: r })).replaceAll(
    /\s+/g,
    " "
  );
  assert.match(rendered, /No credit while part 3 is substituted/);
  assert.doesNotMatch(rendered, /absences excused/);
});
test("part verdicts and suite verdict are separate and project-wide failure avoids blame", () => {
  const r = result();
  r.details.substitutions = [];
  r.details.parts[0].substituted = false;
  r.details.integration_verdict = "WA";
  r.details.project_failure = true;
  r.details.failing_parts = ["3"];
  const rendered = text(module.exports.TeamIntegrationResult({ result: r })).replaceAll(
    /\s+/g,
    " "
  );
  assert.match(rendered, /Part 3 2 \/ 2 Accepted/);
  // The row's 2/2 is the sum over the PARTS. It must not be printed beside
  // the suite's verdict: a full count next to a WA is the screen that sent a
  // team hunting for a platform bug instead of their own failing check.
  assert.doesNotMatch(rendered, /Integration suite 2 \/ 2 checks/);
  assert.match(rendered, /no single part/);
  assert.doesNotMatch(rendered, /Look at part/);
});
test("the integration row counts the suite's own checks, not the parts'", () => {
  const r = result();
  r.details.substitutions = [];
  r.details.parts[0].substituted = false;
  r.details.integration_verdict = "WA";
  r.details.project_failure = true;
  r.details.failing_parts = [];
  r.details.integration_passed_count = 9;
  r.details.integration_total_count = 10;
  r.details.integration_tests = [
    { name: "Pipeline.TheLoopIsFoundAsABackEdge", passed: true, message: null },
    {
      name: "Pipeline.WhatIsLiveMatchesWhatTheLoopActuallyNeeds",
      passed: false,
      message: 'integration_gtest.cpp:162: Failure\nValue of: p.live_in[done].contains("s")',
    },
  ];
  const rendered = text(module.exports.TeamIntegrationResult({ result: r })).replaceAll(
    /\s+/g,
    " "
  );
  assert.match(rendered, /Integration suite 9 \/ 10 checks WA/);
  // The roster, and the assertion that failed: the one question a team has
  // when the suite goes red, which until now never left the server.
  assert.match(rendered, /1 of 2 checks failed/);
  assert.match(rendered, /Pipeline\.WhatIsLiveMatchesWhatTheLoopActuallyNeeds/);
  assert.match(rendered, /integration_gtest\.cpp:162/);
  assert.match(rendered, /Pipeline\.TheLoopIsFoundAsABackEdge/);
  // Named in the banner too, because the failure spans the parts.
  assert.match(rendered, /The project fails as a whole: Pipeline\.WhatIsLive/);
});
test("a suite that fails everywhere names a few checks, not all of them", () => {
  // The parser allows 200 checks of 200 characters. Joined into the banner's
  // title that is a wall of text above the verdict it was meant to explain;
  // the full list is one click away, in the collapsed list above the banner.
  const r = result();
  r.details.substitutions = [];
  r.details.integration_verdict = "WA";
  r.details.project_failure = true;
  r.details.integration_tests = Array.from({ length: 40 }, (_, i) => ({
    // Parameterised suites repeat a name.
    name: i < 2 ? "Pipeline.Repeated" : `Pipeline.Check${i}`,
    passed: false,
    message: null,
  }));
  const tree = module.exports.TeamIntegrationResult({ result: r });
  const banners = [];
  const keys = [];
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === "Banner") banners.push(n.props.title);
    if (n.key != null && n.type === "VStack") keys.push(n.key);
    walk(n.props.children);
  })(tree);
  assert.deepEqual(
    banners.filter((title) => /fails as a whole/.test(title)),
    [
      "The project fails as a whole: Pipeline.Repeated, Pipeline.Repeated, Pipeline.Check2 and 37 more.",
    ]
  );
  assert.equal(keys.length, 40);
  assert.equal(new Set(keys).size, 40, "two checks with one name are still two rows");
});
test("a suite with no test list still renders its verdict", () => {
  const r = result();
  r.details.integration_verdict = "WA";
  delete r.details.integration_tests;
  const rendered = text(module.exports.TeamIntegrationResult({ result: r })).replaceAll(
    /\s+/g,
    " "
  );
  assert.match(rendered, /Integration suite/);
  assert.doesNotMatch(rendered, /checks failed/);
});
test("missing detail does not advertise a passing summary", () => {
  const r = result();
  r.details = null;
  const rendered = text(module.exports.TeamIntegrationResult({ result: r }));
  assert.doesNotMatch(rendered, /\bAC\b/);
  assert.match(rendered, /pass cannot be confirmed/);
});

test("a running integration shows it is running, and claims nothing about the result", () => {
  const r = result();
  r.status = "running";
  r.details = null;
  const tree = module.exports.TeamIntegrationResult({ result: r });
  const rendered = text(tree);
  const types = [];
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    types.push(n.type);
    walk(n.props.children);
  })(tree);
  assert.ok(types.includes("Spinner"));
  // Nothing is said about parts or a pass until there is a result to say it about.
  assert.doesNotMatch(rendered, /pass cannot be confirmed|Part 3/);
});

const viewSource = readFileSync(
  new URL("./components/TeamResultsView.tsx", import.meta.url),
  "utf8"
);
const viewOut = ts.transpileModule(viewSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const viewModule = { exports: {} };
new Function("require", "module", "exports", viewOut)(
  (name) =>
    name === "react/jsx-runtime"
      ? { jsx: element, jsxs: element }
      : name === "next/dynamic"
        ? { default: () => "DynamicSection" }
        : name === "./TeamIntegrationResult"
          ? { TeamIntegrationResult: "IntegrationResult" }
          : new Proxy({}, { get: (_, p) => String(p) }),
  viewModule,
  viewModule.exports
);
function integrationRevisions(node) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(integrationRevisions);
  if (node.type === "IntegrationResult") return [node.props.result?.revision ?? null];
  return integrationRevisions(node.props.children);
}
test("integration view retains current judging and distinct previous result", () => {
  const render = (integration, last_result) =>
    integrationRevisions(
      viewModule.exports.default({
        contestUid: "contest",
        board: { team: { uid: "team" }, submission: { integration, last_result } },
      })
    );
  const previous = result(),
    current = { ...result(), revision: 5, status: "running" };
  assert.deepEqual(render(current, previous), [5, 4]);
  assert.deepEqual(render(previous, previous), [4]);
  assert.deepEqual(render(null, previous), [4]);
  assert.deepEqual(render(null, null), [null]);
});
test("parent navigation selects live board and benchmark views", () => {
  for (const section of ["live", "benchmarks"]) {
    const tree = viewModule.exports.default({
      contestUid: "contest",
      board: { team: { uid: "team" } },
      section,
    });
    assert.deepEqual(integrationRevisions(tree), []);
    const children = tree.props.children.filter(Boolean);
    assert.equal(children.length, 1);
    assert.equal(children[0].props.visible, true);
    assert.equal(children[0].props.contestUid, "contest");
  }
});
