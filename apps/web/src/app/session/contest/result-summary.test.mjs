import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RUN_FAILED_NOTE,
  runPassedTitle,
  resultSummary,
  candidateCheckFailed,
  pointsLabel,
  firstFailedTest,
  failedTestTitle,
  failedTestNote,
} from "./result-summary.ts";
import * as classicScoring from "./classic-scoring.ts";
import { outputText } from "./execution-output.ts";
import { contestTimestamp, clockDifferenceMessage } from "./contest-information.ts";

test("missing/unknown aggregate verdict never invents acceptance or wrong answer", () => {
  for (const verdict of [null, undefined, "", "COMPLETED", "new-status"]) {
    const view = resultSummary(verdict);
    assert.equal(view.title, "Overall verdict unavailable");
    assert.equal(view.tone, "unknown");
  }
});
test("worker failures remain distinct from candidate runtime and compile failures", () => {
  for (const code of ["SE", "IE", "FAILED"]) {
    assert.equal(resultSummary(code).tone, "unknown");
    assert.match(resultSummary(code).explanation, /not a verdict that your code is wrong/);
    assert.equal(candidateCheckFailed(code), false);
  }
  for (const code of ["RE", "CE", "WA", "TLE", "MLE", "OLE"]) {
    assert.equal(resultSummary(code).tone, "failure");
    assert.equal(candidateCheckFailed(code), true);
  }
  assert.match(resultSummary("RE").explanation, /Passed checks do not override/);
});
test("known aggregate verdict and pending states retain their meaning", () => {
  assert.equal(resultSummary("AC").tone, "success");
  for (const code of ["QUEUED", "RUNNING", "PENDING"])
    assert.equal(resultSummary(code).tone, "unknown");
  assert.equal(resultSummary(null, true).title, "Compile error");
});
test("unavailable output is not represented as actual empty stdout", () => {
  assert.equal(outputText(undefined), "Not provided by the judge");
  assert.equal(outputText(null), "Not provided by the judge");
  assert.equal(outputText(""), "(empty output)");
  assert.equal(outputText("0"), "0");
});
test("schedule is explicit UTC across offset inputs and malformed values", () => {
  assert.equal(contestTimestamp("2026-10-24T14:00:00+05:30"), "2026-10-24 08:30 UTC");
  assert.equal(contestTimestamp("invalid"), "Not provided");
  assert.equal(contestTimestamp(null), "Not provided");
});
test("clock warning requires verified server time and meaningful skew", () => {
  assert.equal(clockDifferenceMessage(false, 0, 120000), null);
  assert.equal(clockDifferenceMessage(true, 1000, 59000), null);
  assert.match(clockDifferenceMessage(true, 1000, 61000), /server time/);
  assert.match(clockDifferenceMessage(true, 100000, 0), /does not extend/);
});

// Render the actual panel to an element tree; no browser/native effects needed.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
const panelJs = ts.transpileModule(
  readFileSync(new URL("./components/ResultsPanel.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }
).outputText;
function panelTree(props) {
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    require(name) {
      if (name === "react")
        return {
          useState: (value) => [value, () => {}],
          useMemo: (fn) => fn(),
          useEffect: () => {},
        };
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "../result-summary")
        return {
          resultSummary,
          runPassedTitle,
          candidateCheckFailed,
          pointsLabel,
          RUN_FAILED_NOTE,
        };
      if (name === "../classic-scoring") return classicScoring;
      if (name === "../sample-join") return { sampleOrdinals: () => [], exampleFor: () => null };
      if (name === "../memory-label")
        return { memoryLabel: (kb) => (kb > 0 ? `${Math.round(kb / 1024)} MB` : null) };
      if (name === "../family-summary") return { GATE_KIND: "symbolic" };
      return new Proxy({}, { get: (_, key) => String(key) });
    },
  };
  vm.runInNewContext(panelJs, context);
  return context.exports.ResultsPanel({
    tests: [],
    emptyHint: "Nothing submitted",
    ...props,
  });
}
function renderedPanel(props) {
  function text(node) {
    if (node == null || typeof node === "boolean") return "";
    if (Array.isArray(node)) return node.map(text).join(" ");
    if (typeof node === "object") return text(node.props?.children);
    return String(node);
  }
  return text(panelTree(props));
}
test("actual panel keeps zero-row judge failures visible", () => {
  const text = renderedPanel({ verdict: "FAILED" });
  assert.match(text, /Judging could not be completed/);
  assert.doesNotMatch(text, /Nothing submitted/);
});
test("actual panel does not derive overall success or failure from testcase subsets", () => {
  for (const verdict of ["AC", "WA"]) {
    const text = renderedPanel({ tests: [{ verdict, kind: "io" }] });
    assert.match(text, /Overall verdict unavailable/);
    assert.doesNotMatch(text, /Accepted|Wrong answer/);
  }
});
test("actual panel does not blame a broken source rule for an infrastructure error", () => {
  const text = renderedPanel({
    verdict: "SE",
    tests: [{ verdict: "SE", kind: "symbolic", label: "Rule" }],
  });
  assert.match(text, /Judging could not be completed/);
  assert.doesNotMatch(text, /A source rule was broken/);
});

// An ICPC judge stops at the first failure, so its rows are not the test set.
test("actual panel counts a Polygon submission against the real number of tests", () => {
  const rows = ["AC", "AC", "WA"].map((verdict, i) => ({ verdict, testcase_no: i + 1 }));
  const text = renderedPanel({
    verdict: "WA",
    tests: rows,
    submitted: true,
    cpScoring: "icpc",
    totalTests: 50,
  });
  assert.match(text, /2 of 50 tests passed, then judging stopped/);
  assert.doesNotMatch(text, /2\s*\/\s*3/);
  // Any other problem keeps its own count.
  assert.match(
    renderedPanel({ verdict: "WA", tests: rows, submitted: true }),
    /2\s*\/\s*3\s+passed/
  );
});
test("actual panel labels IOI points as this attempt's, not the problem's result", () => {
  const text = renderedPanel({
    verdict: "WA",
    tests: [{ verdict: "AC" }, { verdict: "WA" }, { verdict: "SK" }],
    submitted: true,
    cpScoring: "ioi",
    points: 40,
    totalTests: 3,
  });
  assert.match(text, /This attempt:\s+40 points/);
  assert.match(text, /1 of 3 tests passed, 1 not run/);
});

test("IOI points read as a score, not as a float", () => {
  assert.equal(pointsLabel(40), "40 points");
  assert.equal(pointsLabel(0), "0 points");
  assert.equal(pointsLabel(1), "1 point");
  // A third of 100, and the sum 0.1 + 0.2: what division and addition leave.
  assert.equal(pointsLabel(100 / 3), "33.33 points");
  assert.equal(pointsLabel(0.1 + 0.2), "0.3 points");
  // Never more than was earned: 99.995 is not 100, and a subtask threshold
  // the real score missed must not appear reached. Cut, not rounded.
  assert.equal(pointsLabel(99.995), "99.99 points");
  assert.equal(pointsLabel(99.999), "99.99 points");
  assert.equal(pointsLabel(0.999), "0.99 points");
  // Cutting must not take a cent off a score that is already exact.
  assert.equal(pointsLabel(0.29), "0.29 points");
  assert.equal(pointsLabel(1.15), "1.15 points");
  // Earned something, but under what two places can show: not "0 points".
  assert.equal(pointsLabel(0.004), "less than 0.01 points");
  // Not a score: say nothing rather than "NaN points".
  for (const value of [null, undefined, NaN, Infinity, -5, "40"])
    assert.equal(pointsLabel(value), null);
});

// B-05: ams-api's TestcaseOut names the number `testcase_no` and the judge's
// comment `checker_message`. The Attempts banner read `test_number` and
// `message`, which nothing sends, so it always said "Test ? failed".
test("the Attempts banner names the failing test from the fields the API sends", async () => {
  const wire = [
    { kind: "io", testcase_no: 6, label: "6", verdict: "AC", checker_message: "" },
    { kind: "io", testcase_no: 7, label: "7", verdict: "WA", checker_message: "expected 4, got 5" },
    { kind: "io", testcase_no: 9, label: "9", verdict: "TLE", checker_message: "" },
  ];
  const failed = firstFailedTest(wire);
  assert.equal(failed, wire[1]);
  assert.equal(failedTestTitle(failed), "Test 7 failed");
  assert.equal(failedTestNote(failed), "expected 4, got 5");
  assert.equal(failedTestNote(wire[2]), "");
  // The names the room used before ams-api still read.
  assert.equal(failedTestTitle({ verdict: "WA", test_number: 3 }), "Test 3 failed");
  assert.equal(
    failedTestTitle({ verdict: "WA", test_number: 3, is_hidden: true }),
    "Hidden test 3 failed"
  );
  assert.equal(failedTestNote({ verdict: "RE", message: "signal 11" }), "signal 11");
  assert.equal(failedTestTitle({ verdict: "WA" }), "Test ? failed");
  // A row with no verdict is not the failure, and all-AC has none.
  assert.equal(firstFailedTest([{ verdict: "" }, { verdict: null }, { verdict: "AC" }]), null);
  assert.equal(firstFailedTest(null), null);

  const { readFileSync } = await import("node:fs");
  const panel = readFileSync(new URL("./components/TerminalPanel.tsx", import.meta.url), "utf8");
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.match(panel, /title=\{failedTestTitle\(latestAttemptFirstFailed\)\}/);
  assert.match(panel, /tr\.testcase_no \?\? tr\.test_number \?\? originalIndex \+ 1/);
  assert.match(client, /const latestAttemptFirstFailed = firstFailedTest\(latestAttemptTests\);/);
  assert.doesNotMatch(panel, /latestAttemptFirstFailed\.test_number/);
});

// B-06: ams-api tells the candidate about a FAILED submission in
// `error_message` (services/evaluation.py FAILED_SUBMISSION_MESSAGE). The room
// never rendered it and said the opposite: ask before resubmitting, it may
// count as another attempt.
const SERVER_FAILED_MESSAGE =
  "System error: the judge could not finish this submission. It was not counted against you. Please submit again.";
test("a failed judging shows the server's sentence and never contradicts it", () => {
  for (const code of ["SE", "IE", "FAILED"]) {
    assert.doesNotMatch(
      resultSummary(code).explanation,
      /may count as another attempt|before resubmitting/
    );
    assert.equal(
      resultSummary(code, false, SERVER_FAILED_MESSAGE).explanation,
      SERVER_FAILED_MESSAGE
    );
    assert.match(
      resultSummary(code, false, "  ").explanation,
      /not a verdict that your code is wrong/
    );
  }
  // The note is about judging that never completed, and nothing else.
  assert.equal(resultSummary("WA", false, SERVER_FAILED_MESSAGE).explanation, "");

  const submission = renderedPanel({
    verdict: "FAILED",
    submitted: true,
    failureNote: SERVER_FAILED_MESSAGE,
  });
  assert.match(submission, /Judging could not be completed/);
  assert.match(submission, /It was not counted against you\. Please submit again\./);
  assert.doesNotMatch(submission, /invigilator|another attempt/);

  // Under a Run nothing was submitted: no word about submitting or attempts,
  // even when a submission's note is passed alongside.
  const run = renderedPanel({ verdict: "SE", failureNote: SERVER_FAILED_MESSAGE });
  assert.match(run, new RegExp(RUN_FAILED_NOTE.replaceAll(".", "\\.")));
  assert.doesNotMatch(run, /submit again|another attempt|invigilator/);

  const terminal = readFileSync(new URL("./components/TerminalPanel.tsx", import.meta.url), "utf8");
  assert.match(terminal, /failureNote=\{latestAttempt\?\.error_message\}/);
});

// Audit D-04: a Run on a problem with no samples comes back with the hidden
// set's verdict and no rows. It is explained, and no runtime of 0 ms is shown.
test("a no-sample Run says it was checked against the hidden tests and is not a submission", () => {
  const run = renderedPanel({ verdict: "AC", runtimeMs: 0, tests: [], noSamples: true });
  assert.match(run, /no sample tests/);
  assert.match(run, /checked against the hidden tests and is not a submission/);
  assert.match(run, /Submit to score/);
  assert.doesNotMatch(run, /Runtime: 0 ms/);
  const withSamples = renderedPanel({ verdict: "AC", runtimeMs: 12, tests: [] });
  assert.doesNotMatch(withSamples, /hidden tests/);
  // A submission is never described as a Run.
  const submitted = renderedPanel({ verdict: "AC", submitted: true, tests: [], noSamples: true });
  assert.doesNotMatch(submitted, /not a submission/);
});

// "Accepted" under a Run: a candidate stopped there and never pressed Submit.
test("a Run that passed is never called accepted, nor shown in green", () => {
  const says = (props) => renderedPanel({ verdict: "AC", tests: [], ...props });
  const cases = [
    [{ neverSubmitted: true }, "Samples passed. Not submitted yet."],
    [{ neverSubmitted: true, customRun: true }, "Your tests passed. Not submitted yet."],
    [{ neverSubmitted: true, noSamples: true }, "This run passed. Not submitted yet."],
    // Submitted before, or the attempts could not be read: no claim about it.
    [{}, "Samples passed. A run is not a submission."],
  ];
  for (const [props, headline] of cases) {
    const text = says(props);
    assert.ok(text.includes(headline), `${headline} in ${text}`);
    assert.doesNotMatch(text, /Accepted/);
    const drawn = JSON.stringify(panelTree({ verdict: "AC", ...props }));
    assert.doesNotMatch(drawn, /color-success/);
  }
  const submitted = says({ submitted: true });
  assert.match(submitted, /Accepted/);
  assert.match(JSON.stringify(panelTree({ verdict: "AC", submitted: true })), /color-success/);
  assert.doesNotMatch(submitted, /Not submitted|not a submission/);
});

test("the room words a passed Run without a verdict and in grey", () => {
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.match(client, /runStatusLabelMap[^}]*AC: "Run finished"/);
  assert.equal(client.match(/VERDICT_(COLORS|BG|BORDER)\[runTone\(/g)?.length, 3);
  assert.doesNotMatch(client, /VERDICT_(COLORS|BG|BORDER)\[slice/);
});
