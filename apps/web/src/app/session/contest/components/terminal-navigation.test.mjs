import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { emptyRunHint } from "../run-hint.ts";
import * as summary from "../result-summary.ts";
import * as language from "./language.ts";
import { memoryLabel } from "../memory-label.ts";
import { deriveSubmitButton } from "../submit-button.ts";

const compiled = ts.transpileModule(
  readFileSync(new URL("./TerminalPanel.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
).outputText;

function harness() {
  let selected = "all",
    deps,
    effect,
    tree,
    layout,
    slot = 0;
  const refs = [];
  const panel = {
    clientHeight: 200,
    scrollHeight: 900,
    scrollTop: 0,
    contains: () => panel.typing,
    getBoundingClientRect: () => ({ top: 100 }),
  };
  // The results start 400 below the panel's upper edge when nothing is scrolled.
  const start = { getBoundingClientRect: () => ({ top: 100 + 400 - panel.scrollTop }) };
  const draw = (props) => {
    slot = 0;
    tree = context.exports.TerminalPanel(props);
    for (const node of [...all("VStack"), ...all("div")])
      if (node.props.ref) node.props.ref.current = node.type === "div" ? start : panel;
  };
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    document: { activeElement: { matches: () => true } },
    require(name) {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "react")
        return {
          useMemo: (fn) => fn(),
          memo: (fn) => fn,
          useRef: (first) => (refs[slot++] ??= { current: first }),
          useLayoutEffect: (fn) => (layout = fn),
          useState: () => [
            selected,
            (value) => {
              selected = value;
            },
          ],
          useEffect(fn, next) {
            if (!deps || next.some((value, i) => value !== deps[i])) effect = fn;
            deps = next;
          },
        };
      if (name === "@/lib/date-time-format")
        return { dateTimeFormatter: (options) => new Intl.DateTimeFormat(undefined, options) };
      if (name === "../run-hint") return { emptyRunHint };
      if (name === "../memory-label") return { memoryLabel };
      if (name === "./language") return language;
      if (name === "../result-summary") return summary;
      if (name === "../custom-cases")
        return { ranCaseExamples: () => [], casesChangedSinceRun: () => false };
      return new Proxy({}, { get: (_, key) => key });
    },
  };
  vm.runInNewContext(compiled + "\nexports.AttemptRowForTest = AttemptRow;", context);
  let props = {
    problemLabel: "A",
    runMode: "all",
    customCases: [],
    runViews: { all: {}, custom: {} },
    submissionsList: [],
    runProgressSteps: [],
    testResults: {},
    testResultFilter: "all",
  };
  function all(type, node = tree) {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap((child) => all(type, child ?? null));
    return [...(node.type === type ? [node] : []), ...all(type, node.props?.children ?? null)];
  }
  return {
    render(next = {}) {
      props = { ...props, ...next };
      effect = undefined;
      draw(props);
      effect?.();
      draw(props);
      layout?.();
    },
    attempt(props) {
      tree = context.exports.AttemptRowForTest(props);
    },
    text() {
      const visit = (node) => {
        if (node == null || typeof node === "boolean") return "";
        if (Array.isArray(node)) return node.map(visit).join("");
        if (typeof node === "object") return visit(node.props?.children);
        return String(node);
      };
      return visit(tree);
    },
    choose(tab) {
      selected = tab;
    },
    panel,
    json: () => JSON.stringify(tree),
    tab: () => selected,
    results: () => all("ResultsPanel")[0]?.props,
    buttons: () => all("Button"),
  };
}

test("Run polls cannot replace a newer queued submission or steal output tabs", () => {
  const h = harness();
  const selection = { source: "submission" };
  h.render({
    resultSelection: selection,
    latestAttempt: { id: "submission", status: "QUEUED" },
    latestAttemptPending: true,
  });
  h.choose("custom");
  h.render();
  h.render({ runResult: { id: "run", status: "RUNNING" }, isRunning: true });
  assert.equal(h.tab(), "custom");
  h.choose("all");
  h.render();
  assert.equal(h.results().submitted, true);
  assert.equal(h.results().isRunning, true);
  h.choose("custom");
  h.render({
    latestAttempt: { id: "submission", status: "COMPLETED", final_verdict: "AC" },
    latestAttemptPending: false,
  });
  assert.equal(h.tab(), "custom");
  h.choose("all");
  h.render();
  assert.equal(h.results().verdict, "AC");
});

test("the result of Run custom is brought into the panel when the run ends", () => {
  const h = harness();
  const custom = { resultSelection: { source: "run" }, runMode: "custom" };
  const run = () => h.render({ ...custom, problemLabel: "A", isRunning: true });
  const scrolled = () => {
    const at = h.panel.scrollTop;
    h.panel.scrollTop = 0;
    return at;
  };
  h.render(custom);
  run();
  assert.equal(scrolled(), 0, "not while it runs");
  h.render({ isRunning: false });
  assert.equal(scrolled(), 400);
  h.render();
  assert.equal(scrolled(), 0, "once");

  run();
  h.render({ problemLabel: "B", isRunning: false });
  assert.equal(scrolled(), 0, "another problem was opened");
  h.render({ isRunning: true, runMode: "all" });
  h.render({ isRunning: false });
  assert.equal(scrolled(), 0, "the ordinary Run starts at the top");

  run();
  h.choose("attempts");
  h.render({ isRunning: false });
  assert.equal(scrolled(), 0, "another tab is open");
  h.choose("custom");
  run();
  h.panel.typing = true;
  h.render({ isRunning: false });
  assert.equal(scrolled(), 0, "the next case is being typed");
  h.panel.typing = false;
  run();
  h.panel.scrollHeight = 550;
  h.panel.clientHeight = 600;
  h.render({ isRunning: false });
  assert.equal(scrolled(), 0, "it is in sight already");
});

test("a new Run action selects Run, but an older submission completion cannot steal it", () => {
  const h = harness();
  h.render({
    resultSelection: { source: "run" },
    runViews: { all: { result: { status: "QUEUED" } }, custom: {} },
    latestAttempt: { id: "old", status: "RUNNING" },
  });
  h.render({ latestAttempt: { id: "old", status: "COMPLETED", final_verdict: "WA" } });
  assert.equal(h.results().submitted, false);
  assert.equal(h.results().verdict, "QUEUED");
});

test("Run errors and compiler output never leak into selected submission results", () => {
  const h = harness();
  h.render({
    resultSelection: { source: "submission" },
    runResult: { status: "CE", compile_output: "old error" },
    runViews: { all: { timedOut: true, error: "old error" }, custom: {} },
    latestAttempt: { id: "submission", status: "COMPLETED", final_verdict: "AC" },
  });
  assert.equal(h.results().error, null);
  assert.equal(h.results().compilerText, undefined);
  assert.equal(h.results().compilerIsError, false);
});

test("Check again rechecks the pane's attempt, not whichever mode ran last", () => {
  const h = harness();
  const modes = [];
  h.render({
    resultSelection: { source: "run" },
    runMode: "custom",
    runViews: { all: { timedOut: true, status: { label: "Still running" } }, custom: {} },
    onCheckRunAgain: (mode) => modes.push(mode),
  });
  h.choose("all");
  h.render();
  h.buttons()
    .find((button) => button.props.label === "Check again")
    .props.onClick();
  assert.deepEqual(modes, ["all"]);
});

test("compiler diagnostics belong to the selected Run pane", () => {
  const h = harness();
  h.render({
    resultSelection: { source: "run" },
    runMode: "custom",
    runResult: { status: "AC" },
    runViews: {
      all: { result: { status: "CE", compile_output: "sample compile error" } },
      custom: { result: { status: "AC" } },
    },
    onJumpToCompilerError: () => {},
  });
  h.choose("all");
  h.render();
  assert.equal(h.results().compilerText, "sample compile error");
  assert.equal(h.results().compilerIsError, true);
  assert.equal(h.results().onJumpToCompilerError, undefined);
  h.choose("custom");
  h.render();
  assert.equal(h.results().compilerText, undefined);
  assert.equal(h.results().compilerIsError, false);
});

test("each Run pane reports changes against its own source snapshot", () => {
  const h = harness();
  h.render({
    resultSelection: { source: "run" },
    runMode: "custom",
    runViews: {
      all: { result: { status: "AC" }, sourceChanged: true },
      custom: { result: { status: "AC" }, sourceChanged: false },
    },
  });
  assert.equal(h.results().stale, false);
  h.choose("all");
  h.render();
  assert.equal(h.results().stale, true);
});

test("attempt rows preserve original test numbering, filtered empty states and toggle identity", () => {
  const h = harness();
  const toggled = [];
  const props = {
    sub: {
      id: "attempt-A",
      attempt_no: 2,
      status: "COMPLETED",
      final_verdict: "WA",
      language: "cpp17",
      created_at: "2026-11-15T10:00:00Z",
      runtime_ms: 3,
      memory_kb: 1024,
      score: 0,
    },
    isExpanded: true,
    tests: [{ verdict: "AC" }, { verdict: "WA" }, { verdict: "WA", test_number: 42 }],
    testResultFilter: "failed",
    toggleExpandAttempt: (id) => toggled.push(id),
  };
  h.attempt(props);
  assert.match(h.text(), /1 \/ 3 test cases passed/);
  assert.match(h.text(), /Test 2/);
  assert.match(h.text(), /Test 42/);
  assert.doesNotMatch(h.text(), /Test 1/);
  h.buttons()[0].props.onClick();
  assert.deepEqual(toggled, ["attempt-A"]);
  h.attempt({ ...props, tests: [{ verdict: "AC" }] });
  assert.match(h.text(), /No failed tests/);
  h.attempt({ ...props, isExpanded: false });
  assert.doesNotMatch(h.text(), /test cases passed|Test 2/);
  h.attempt({ ...props, sub: { ...props.sub, status: "RUNNING", created_at: "invalid" } });
  assert.match(h.text(), /Grading in progress/);
  assert.doesNotMatch(h.text(), /test cases passed/);
});

test("an output-only custom run does not display an Accepted banner", () => {
  const h = harness();
  h.render({
    resultSelection: { source: "run" },
    runMode: "custom",
    runViews: {
      all: {},
      custom: {
        result: { status: "AC" },
        status: { label: "Accepted" },
        tests: [{ verdict: null }, { stdout_text: "sample output" }],
      },
    },
  });
  h.choose("custom");
  h.render();
  assert.equal(h.results().outputOnly, true);
  assert.doesNotMatch(h.text(), /Accepted/);

  h.render({
    runViews: {
      all: {},
      custom: {
        result: { status: "AC" },
        status: { label: "Accepted" },
        tests: [{ verdict: "AC" }, { stdout_text: "sample output" }],
      },
    },
  });
  assert.equal(h.results().outputOnly, false);
  assert.match(h.text(), /Accepted/);
});

// B-06 follow-up: test rows that are neither AC nor a candidate failure (a
// testcase verdict SE) are listed, so the summary must not say they will
// appear later.
test("the Attempts summary does not promise test rows that are already listed", () => {
  const h = harness();
  const attempt = {
    id: "s1",
    attempt_no: 1,
    problem_id: "A",
    status: "COMPLETED",
    final_verdict: "SE",
  };
  const tests = [
    { testcase_no: 1, verdict: "AC" },
    { testcase_no: 2, verdict: "SE" },
  ];
  h.choose("attempts");
  h.render({
    resultSelection: { source: "submission" },
    latestAttempt: attempt,
    latestAttemptTests: tests,
    latestAttemptPassed: 1,
    latestAttemptFirstFailed: null,
    submissionsList: [attempt],
    testResults: { s1: tests },
  });
  h.choose("attempts");
  h.render();
  assert.match(h.text(), /1 \/ 2 passed/);
  assert.doesNotMatch(h.text(), /will appear here/);
  assert.match(h.text(), /1 of 2 tests did not get a pass or fail verdict/);
  assert.doesNotMatch(h.text(), /with its verdict/);
  // Still being judged, with only some rows back: nothing reads as final.
  h.render({
    latestAttempt: { ...attempt, status: "RUNNING", final_verdict: null },
    latestAttemptPending: true,
    latestAttemptTests: [{ testcase_no: 1, verdict: "AC" }, { testcase_no: 2 }],
  });
  assert.doesNotMatch(h.text(), /did not get a pass or fail verdict/);
  assert.match(h.text(), /Judging is still in progress/);
  h.render({ latestAttemptPending: false });
  // With no rows yet, the promise is still the true thing to say.
  h.render({ latestAttemptTests: [], latestAttemptPassed: 0, testResults: {} });
  assert.match(h.text(), /will appear here when the judge returns them/);
});

// Review item 7: every row back so far passed, but the attempt is still being
// judged: that is not a final "all passed".
test("all rows passing so far does not read as final while judging", () => {
  const h = harness();
  const attempt = {
    id: "s1",
    attempt_no: 1,
    problem_id: "A",
    status: "RUNNING",
    final_verdict: null,
  };
  const tests = [{ testcase_no: 1, verdict: "AC" }];
  h.choose("attempts");
  h.render({
    resultSelection: { source: "submission" },
    latestAttempt: attempt,
    latestAttemptTests: tests,
    latestAttemptPassed: 1,
    latestAttemptFirstFailed: null,
    latestAttemptPending: true,
    submissionsList: [attempt],
    testResults: { s1: tests },
  });
  h.choose("attempts");
  h.render();
  assert.doesNotMatch(h.text(), /All visible tests passed\./);
  assert.match(h.text(), /All tests back so far passed\. Judging is still in progress\./);
  h.render({
    latestAttempt: { ...attempt, status: "COMPLETED", final_verdict: "AC" },
    latestAttemptPending: false,
  });
  assert.match(h.text(), /All visible tests passed\./);
});

// Audit D-04: on a problem with no sample tests, a Run is checked against
// the hidden tests (ams-api `_sample_only`, deliberate). The pane must say so
// rather than tell the candidate to check against sample cases.
test("a problem with no samples says what Run checks", () => {
  const h = harness();
  h.render({ resultSelection: { source: "run" }, sampleExamples: [] });
  assert.match(h.results().emptyHint, /no sample tests/);
  assert.match(h.results().emptyHint, /hidden tests/);
  assert.match(h.results().emptyHint, /not a submission/);
  assert.equal(h.results().noSamples, true);
  h.render({ sampleExamples: [{ input: "1", output: "1" }] });
  assert.equal(h.results().emptyHint, "Run your code to check it against the sample cases.");
  assert.equal(h.results().noSamples, false);
});

const submitLabel = deriveSubmitButton({
  isSubmitting: false,
  submissionError: null,
  hasSession: true,
  editorEmpty: false,
  judgingPending: false,
}).label;

test("the empty Attempts list names the button by its real label", () => {
  const h = harness();
  h.render();
  h.choose("attempts");
  h.render();
  assert.match(h.text(), new RegExp(`Press ${submitLabel} to send`));
  assert.doesNotMatch(h.text(), /Submit Solution/);
});

const attemptProps = (over = {}) => ({
  sub: {
    id: "a1",
    attempt_no: 1,
    status: "COMPLETED",
    final_verdict: "AC",
    language: "cpp17",
    created_at: "2026-11-15T10:00:00Z",
    runtime_ms: 3,
    memory_kb: 2048,
    score: 0,
    ...over,
  },
  isExpanded: true,
  tests: undefined,
  testResultFilter: "all",
  toggleExpandAttempt: () => {},
});

test("attempt memory is never 0 MB: nothing when unmeasured, < 1 MB when tiny", () => {
  const h = harness();
  h.attempt(attemptProps({ memory_kb: 0 }));
  assert.doesNotMatch(h.text(), /Memory|0 ?MB|0 KB|N\/A.*N\/A/);
  h.attempt(attemptProps({ memory_kb: null }));
  assert.doesNotMatch(h.text(), /Memory/);
  h.attempt(attemptProps({ memory_kb: 300 }));
  assert.match(h.text(), /Memory: < 1 MB/);
  h.attempt(attemptProps({ memory_kb: 5120 }));
  assert.match(h.text(), /Memory: 5 MB/);
});

test("the latest-attempt summary and the failed-test line follow the same memory rule", () => {
  const h = harness();
  const attempt = {
    id: "a1",
    status: "COMPLETED",
    final_verdict: "WA",
    memory_kb: 0,
    runtime_ms: 4,
  };
  const base = {
    latestAttempt: attempt,
    latestAttemptPending: false,
    latestAttemptTests: [{ verdict: "WA" }],
    latestAttemptPassed: 0,
    latestAttemptFirstFailed: { verdict: "WA", memory_kb: 100 },
    submissionsList: [attempt],
  };
  h.render(base);
  h.choose("attempts");
  h.render(base);
  assert.doesNotMatch(h.text(), /0 ?MB|Memory N\/A/);
  assert.match(h.json(), /< 1 MB/);
  h.render({ latestAttempt: { ...attempt, memory_kb: 300 } });
  assert.match(h.text(), /< 1 MB/);
  h.render({ latestAttempt: { ...attempt, memory_kb: 7168 } });
  assert.match(h.text(), /7 MB/);
});

test("attempt chips show the picker's label, falling back to the raw id", () => {
  const h = harness();
  for (const [id, label] of [
    ["cpp17", "C++17"],
    ["cpp23", "C++23"],
    ["python3", "Python3"],
    ["java21", "Java21"],
    ["cpp", "C++17"],
    ["c", "C"],
    ["brainfuck", "brainfuck"],
  ]) {
    h.attempt(attemptProps({ language: id }));
    assert.ok(h.text().includes(`Attempt #1${label}`), `${id} -> ${label}: ${h.text()}`);
  }
});
