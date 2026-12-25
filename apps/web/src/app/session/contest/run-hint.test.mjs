import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyRunHint } from "./run-hint.ts";

// Solo-round follow-up item 6. A problem whose statement shows no examples
// (an interactive cp problem) said its Run checks the hidden tests. When the
// package marks sample tests (`cp.sample_tests`, cp_packages.py), a Run is
// judged on all tests but shows only those (participant.py `_sample_only`):
// the hint must say so. With no sample tests at all, the hidden tests'
// verdict is what a Run shows, as before.
test("the pre-Run hint says what a Run checks in each case", () => {
  assert.equal(
    emptyRunHint({ custom: false, showRun: true, noExamples: true, sampleTests: 0 }),
    "This problem has no sample tests. Run checks your code against the hidden tests and is not a submission; Submit to score."
  );
  // Mutant H1: one marked sample test is enough.
  assert.match(
    emptyRunHint({ custom: false, showRun: true, noExamples: true, sampleTests: 1 }),
    /its sample tests/
  );
  const marked = emptyRunHint({ custom: false, showRun: true, noExamples: true, sampleTests: 2 });
  assert.doesNotMatch(marked, /hidden tests/);
  assert.match(marked, /sample tests/);
  assert.match(marked, /not a submission/);
  assert.equal(
    emptyRunHint({ custom: false, showRun: true, noExamples: false, sampleTests: 2 }),
    "Run your code to check it against the sample cases."
  );
  assert.equal(
    emptyRunHint({ custom: true, showRun: true, noExamples: true, sampleTests: 0 }),
    "Run your custom cases to see their output."
  );
  assert.equal(
    emptyRunHint({ custom: false, showRun: false, noExamples: true, sampleTests: 0 }),
    "Nothing submitted for this problem yet."
  );
});

// cp-judge runs test 1 only for a Run of a Polygon problem without samples
// (judge.py `_icpc`, `samples_only`): "the hidden tests" promised all of them.
test("a Polygon problem without samples says its Run covers the first test only", () => {
  const hint = emptyRunHint({
    custom: false,
    showRun: true,
    noExamples: true,
    sampleTests: 0,
    cp: true,
  });
  assert.match(hint, /the first test only/);
  assert.match(hint, /not a submission/);
  assert.doesNotMatch(hint, /hidden tests/);
});

test("the room passes the problem's sample test count to the results panel", () => {
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.match(client, /sampleTestCount=\{questions\[activeQ\]\?\.cp\?\.sample_count \?\? 0\}/);
  const panel = readFileSync(new URL("./components/TerminalPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /emptyRunHint\(\{/);
});

test("an unconfirmed submission is not called nothing", () => {
  const hint = emptyRunHint({
    custom: false,
    showRun: false,
    noExamples: false,
    sampleTests: 1,
    attemptsKnown: false,
  });
  assert.equal(hint, "No submission of this problem is confirmed yet.");
});
