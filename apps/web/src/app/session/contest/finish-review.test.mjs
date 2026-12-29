// The window before "Finish and exit", drawn with plain objects.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { finishSubmitNote } from "./submission-state.ts";

const compiled = ts.transpileModule(
  readFileSync(new URL("./components/TopBar.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
).outputText;

function review(questions, props = {}) {
  const jsx = (type, given) => ({ type, props: given });
  const context = {
    exports: {},
    require: (name) =>
      name === "react/jsx-runtime"
        ? { jsx, jsxs: jsx }
        : name === "react"
          ? { useRef: (current) => ({ current }), useEffect: () => {} }
          : new Proxy({}, { get: (_, key) => key }),
  };
  vm.runInNewContext(compiled, context);
  const tree = context.exports.TopBar({
    clock: {},
    submitConfirm: true,
    timeUpState: "idle",
    markedQuestionIds: [],
    finishQuestions: questions.map((question) => ({
      title: "Paths",
      submissionCount: 1,
      pendingCount: 0,
      hasAccepted: true,
      ...question,
    })),
    ...props,
  });
  const all = (node) =>
    !node || typeof node !== "object"
      ? []
      : Array.isArray(node)
        ? node.flatMap(all)
        : [node, ...all(node.props?.children)];
  const text = (node) =>
    node == null || typeof node === "boolean"
      ? ""
      : Array.isArray(node)
        ? node.map(text).join("")
        : typeof node === "object"
          ? text(node.props?.children)
          : String(node);
  const nodes = all(tree);
  return {
    rows: nodes.filter((node) => node.props?.as === "li").map(text),
    alerts: nodes.filter((node) => node.props?.role === "alert").map(text),
    finish: nodes.find((node) => node.props?.label === "Finish and exit").props,
  };
}

test("a Submit that failed is told for its problem, and the contest can still be finished", () => {
  const failed = finishSubmitNote("A", "again", true);
  const { rows, alerts, finish } = review([
    { id: "A", failedSubmit: failed },
    { id: "B", failedSubmit: null },
  ]);
  assert.match(rows[0], /Last Submit not confirmed/);
  assert.doesNotMatch(rows[1], /Last Submit/);
  assert.deepEqual(alerts, [
    "Your last Submit for problem A was not confirmed. Go back and press Submit again.",
  ]);
  assert.ok(!finish.isDisabled);
});

test("nothing is said while the Submit is on its way, or when it arrived", () => {
  assert.deepEqual(review([{ id: "A" }]).alerts, []);
  const waiting = review([{ id: "A" }], { submissionPending: true });
  assert.deepEqual([waiting.alerts, waiting.finish.isDisabled], [[], true]);
});

test("what is said fits what became of the Submit", () => {
  const note = (outcome, open = true) => finishSubmitNote("B", outcome, open)?.sentence;
  assert.equal(note(undefined), undefined);
  assert.equal(note({ received: {} }), undefined, "the server has it");
  assert.match(note("again"), /not confirmed\. Go back and press Submit again\.$/);
  for (const outcome of ["failed", "notice"])
    assert.equal(
      note(outcome),
      "Your last Submit for problem B did not go through. Go back to see why."
    );
  // Nothing can be submitted any more: no advice that cannot be followed.
  assert.equal(note("again", false), "Your last Submit for problem B was not confirmed.");
  assert.equal(note("failed", false), "Your last Submit for problem B did not go through.");
});
