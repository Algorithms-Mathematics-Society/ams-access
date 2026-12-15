import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// The real advanceWarn from page.tsx, run with its dependencies stubbed.
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "page.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let callback;
(function visit(node) {
  if (
    ts.isVariableDeclaration(node) &&
    node.name.getText(ast) === "advanceWarn" &&
    node.initializer &&
    ts.isCallExpression(node.initializer)
  )
    callback = node.initializer.arguments[0];
  ts.forEachChild(node, visit);
})(ast);
assert.ok(callback, "advanceWarn must exist in page.tsx");
const code = ts.transpileModule(`(${callback.getText(ast)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function run(stage, calls) {
  let details = {};
  const advanceWarn = new Function(
    "advanceController",
    "stageRun",
    "createFaceReviewRequest",
    "warningRecordsRef",
    "setWarningDetails",
    `return ${code}`
  )(
    { advance: () => true },
    { stage },
    () => ({ request() {} }),
    { current: new Map() },
    (update) => {
      details = typeof update === "function" ? update(details) : update;
    }
  );
  for (const detail of calls) advanceWarn(detail);
  return details;
}

test("a later keyboard warning without its own detail drops the earlier one (review item 5)", () => {
  // First visit: the harmless Linux explanation. Later visit: a real failure,
  // which must fall back to the review's "needs attention" guidance.
  assert.deepEqual(run(3, ["Linux explanation", undefined]), {});
  assert.deepEqual(run(3, ["Linux explanation"]), { 3: "Linux explanation" });
  assert.deepEqual(run(3, [undefined, "Newer detail"]), { 3: "Newer detail" });
});
