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
  assert.equal(
    note("failed"),
    "Your last Submit for problem B did not go through. Go back to see why."
  );
  // Held back on purpose: the server may have this very code already.
  assert.equal(
    note("notice"),
    "Nothing was sent at your last Submit for problem B. Go back to see why."
  );
  // Nothing can be submitted any more: no advice that cannot be followed.
  assert.equal(note("again", false), "Your last Submit for problem B was not confirmed.");
  assert.equal(note("failed", false), "Your last Submit for problem B did not go through.");
  assert.equal(note("notice", false), "Nothing was sent at your last Submit for problem B.");
});

// Leaving the room when the computer could not be given back completely.
import { leaveGateCopy } from "./entry-wait.ts";

test("a restoration that failed does not say that the contest could not be opened", () => {
  assert.deepEqual(leaveGateCopy(true), {
    status: "warning",
    heading: "Some device settings are still changed",
    title: "Restoration is incomplete or could not be verified.",
    hint: null,
  });
  assert.equal(leaveGateCopy(false).heading, "Device cleanup could not be confirmed");
});

test("the screen names the steps that are left", () => {
  const code = ts.transpileModule(
    readFileSync(new URL("./components/GateScreens.tsx", import.meta.url), "utf8"),
    {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }
  ).outputText;
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    require: (name) =>
      name === "react/jsx-runtime"
        ? { jsx, jsxs: jsx }
        : name === "../entry-wait"
          ? { leaveGateCopy, loadGateCopy: () => ({ heading: "Unable to open your contest" }) }
          : new Proxy({}, { get: (_, key) => key }),
  };
  vm.runInNewContext(code, context);
  const shown = (leaving) =>
    JSON.stringify(context.exports.ContestLoadErrorScreen({ loadError: "x", leaving }));
  const items = [{ label: "Keyboard", fix_command: "run this" }];
  assert.match(shown({ restore: { pending: true, items } }), /still changed.*Keyboard.*run this/);
  assert.doesNotMatch(shown({ restore: null }), /still changed|Unable|ListItem/);
  assert.match(shown(undefined), /Unable to open your contest/);
});

// Enter on "Finish and exit" may still be held when the receipt opens.
import { roomSource } from "./room-source.mjs";

test("the receipt itself takes the focus, not its first button", () => {
  const effect =
    /useEffect\((\(\) => \{\s*if \([^}]*finishReceiptDialogRef\.current\?\.focus[^}]*\}\)?;?\s*\})/.exec(
      roomSource()
    )?.[1];
  assert.ok(effect);
  const focused = (timeUpState, leaveConfirm) => {
    let taken = false;
    const finishReceiptDialogRef = { current: { focus: () => (taken = true) } };
    new Function("timeUpState", "leaveConfirm", "finishReceiptDialogRef", `(${effect})()`)(
      timeUpState,
      leaveConfirm,
      finishReceiptDialogRef
    );
    return taken;
  };
  assert.equal(focused("submitting", false), true);
  assert.equal(focused("submitting", true), false, "the question whether to leave has it");
  assert.equal(focused("submitted", false), false, "nothing is taken from the keyboard later");
  assert.equal(focused("idle", false), false);
});
