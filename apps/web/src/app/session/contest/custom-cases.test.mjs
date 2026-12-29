import { roomSource } from "./room-source.mjs";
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
  hasContent,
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
  const client = roomSource();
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

// A case can be a long input that was typed by hand; one press deleted it.
test("removing a case asks first when something is typed in it", async () => {
  const { default: ts } = await import("typescript");
  const js = ts.transpileModule(
    readFileSync(new URL("./components/CustomCasesPanel.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }
  ).outputText;
  const exported = {};
  const jsx = (type, props) => ({ type, props });
  let asked;
  new Function("require", "exports", js)((name) => {
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    if (name === "react")
      return {
        useState: (first) => [asked === undefined ? first : asked, (id) => (asked = id)],
        // What the effects do, and the focus: components/questions-give-way.test.mjs.
        useEffect() {},
        useRef: (first) => ({ current: first }),
        useCallback: (fn) => fn,
      };
    if (name.endsWith("custom-cases")) return { MAX_CUSTOM_CASES, canRun, hasContent, newCase };
    return new Proxy({}, { get: (_, key) => String(key) });
  }, exported);
  const all = (node) =>
    [node]
      .flat(Infinity)
      .filter(Boolean)
      .flatMap((one) => (one.props ? [one, ...all(one.props.children)] : []));
  let cases = [
    { id: "typed", input: "3\n1 2 3", expected: null },
    { id: "blank", input: " \n", expected: null },
    { id: "expected", input: "", expected: "6" },
    { id: "new", input: "", expected: "" },
  ];
  let readOnly = false;
  const nodes = () =>
    all(
      exported.CustomCasesPanel({
        cases,
        onChange: (next) => (cases = next(cases)),
        onRun() {},
        isRunning: false,
        readOnly,
        runDisabledReason: null,
      })
    );
  const press = (label) =>
    nodes()
      .find(({ props }) => props.label === label)
      .props.onClick();
  const question = () => nodes().find(({ type }) => type === "AccessDialog").props;
  const ids = () => cases.map(({ id }) => id).join(" ");

  press("Remove case 4");
  press("Remove case 2");
  assert.equal(ids(), "typed expected", "an empty case needs no question");
  assert.equal(question().open, false);
  press("Remove case 1");
  assert.equal(ids(), "typed expected", "deleted without a question");
  assert.equal(question().open, true);
  assert.equal(question().title, "Remove case 1?");
  assert.equal(question().subtitle, "What is typed in it is deleted and cannot be brought back.");
  press("Cancel");
  assert.equal(question().open, false);
  assert.equal(ids(), "typed expected");
  press("Remove case 2");
  assert.equal(question().title, "Remove case 2?");
  readOnly = true;
  assert.equal(question().open, false, "after the end nothing is removed");
  readOnly = false;
  press("Remove case");
  assert.equal(ids(), "typed");
  assert.equal(question().open, false);
});
