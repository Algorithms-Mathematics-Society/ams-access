import test from "node:test";
import assert from "node:assert/strict";

import {
  newCase,
  sendable,
  canRun,
  toWire,
  MAX_CUSTOM_CASES,
  ranCaseExamples,
  casesChangedSinceRun,
} from "./custom-cases.ts";
import { exampleFor, sampleOrdinals } from "./sample-join.ts";
import { readFileSync } from "node:fs";

test("a fresh case is empty and unjudged", () => {
  const c = newCase();
  assert.equal(c.input, "");
  assert.equal(c.expected, null);
});

test("ids are unique, so React keys do not collide", () => {
  const ids = new Set(Array.from({ length: 50 }, () => newCase().id));
  assert.equal(ids.size, 50);
});

test("a case with no input is dropped rather than sent", () => {
  const cases = [
    { id: "a", input: "", expected: null },
    { id: "b", input: "5", expected: null },
  ];
  assert.deepEqual(
    sendable(cases).map((c) => c.id),
    ["b"]
  );
});

test("nothing to run when every case is blank", () => {
  assert.equal(canRun([{ id: "a", input: "", expected: null }]), false);
  assert.equal(canRun([]), false);
});

test("expected output is omitted when unjudged, not sent as empty", () => {
  // "" is a legitimate expected output. Sending it for an unjudged case
  // would judge the program against printing nothing.
  const [wire] = toWire([{ id: "a", input: "1", expected: null }]);
  assert.equal("expected" in wire, false);
});

test("an empty expected output is still judged", () => {
  const [wire] = toWire([{ id: "a", input: "1", expected: "" }]);
  assert.equal(wire.expected, "");
});

test("labels are positional over the sendable cases only", () => {
  const wire = toWire([
    { id: "a", input: "", expected: null },
    { id: "b", input: "x", expected: null },
    { id: "c", input: "y", expected: "z" },
  ]);
  assert.deepEqual(
    wire.map((w) => w.label),
    ["Case 1", "Case 2"]
  );
});

test("the cap matches what the API enforces", () => {
  assert.equal(MAX_CUSTOM_CASES, 20);
});

// B-14: the judge echoes a custom case's label and output only, so the pane
// joins each row to a case by "Case N". Joined against the cases on screen,
// deleting or editing one after a run put another case's input beside the old
// output.
test("a custom result row keeps the input it was produced from", () => {
  let cases = [
    { id: "c1", input: "1 2\n", expected: null },
    { id: "c2", input: "40 2\n", expected: "42\n" },
  ];
  const sent = toWire(cases);
  const rows = sent.map((c, i) => ({
    kind: "io",
    testcase_no: i + 1,
    label: c.label,
    verdict: "",
    stdout_text: i ? "42\n" : "3\n",
  }));
  const shown = (row, index) =>
    exampleFor(row, sampleOrdinals(rows)[index], ranCaseExamples(sent, cases));
  assert.equal(casesChangedSinceRun(sent, cases), false);
  assert.equal(shown(rows[0], 0).input, "1 2\n");
  assert.equal(shown(rows[0], 0).output, undefined);
  assert.equal(shown(rows[1], 1).output, "42\n");

  // The first case is deleted and nothing is run again.
  cases = cases.filter((c) => c.id !== "c1");
  assert.equal(shown(rows[0], 0).input, "1 2\n");
  assert.equal(shown(rows[1], 1).input, "40 2\n");
  assert.equal(casesChangedSinceRun(sent, cases), true);

  // An edit is a change too; an added blank row is not (it is never sent).
  assert.equal(casesChangedSinceRun(sent, [{ id: "c1", input: "1 3\n", expected: null }]), true);
  const untouched = [
    { id: "c1", input: "1 2\n", expected: null },
    { id: "c2", input: "40 2\n", expected: "42\n" },
    { id: "c3", input: "", expected: null },
  ];
  assert.equal(casesChangedSinceRun(sent, untouched), false);
  // A run with no record falls back to the cases on screen, and warns of nothing.
  assert.equal(ranCaseExamples(undefined, cases)[0].input, "40 2\n");
  assert.equal(casesChangedSinceRun(undefined, cases), false);
});

test("the room records the cases with the run and the pane reads that record", () => {
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("./components/TerminalPanel.tsx", import.meta.url), "utf8");
  assert.match(
    client,
    /cases: useCustomCases \? toWire\(casesOverride \?\? customCases\) : undefined,/
  );
  assert.match(client, /sentCases: runSources\[runQuestionKey\]\?\.custom\?\.cases,/);
  assert.match(panel, /ranCaseExamples\(sentCases, customCases\)/);
  assert.match(panel, /casesChangedSinceRun\(sentCases, customCases\) && \(/);
  assert.doesNotMatch(panel, /sendable\(customCases\)\.map/);
});
