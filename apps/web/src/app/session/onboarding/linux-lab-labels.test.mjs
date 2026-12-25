// The Linux lab goes through setup by the exact words on the buttons, but it only
// runs at night. This says on the pull request when a button got other words.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const lab = readFileSync(
  path.join(here, "../../../../../../tests/linux-e2e/e2e/candidate.py"),
  "utf8"
);

/** Every text a `label` of the setup screens can have, and the text of its buttons. */
function setupLabels() {
  const labels = new Set();
  const texts = (node) => {
    if (ts.isStringLiteral(node) || ts.isJsxText(node)) labels.add(node.text.trim());
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(texts);
    else if (ts.isJsxExpression(node) && node.expression) texts(node.expression);
  };
  const files = readdirSync(here, { recursive: true }).filter((name) => name.endsWith(".tsx"));
  for (const name of files) {
    const ast = ts.createSourceFile(
      name,
      readFileSync(path.join(here, name), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const visit = (node) => {
      if (ts.isJsxAttribute(node) && node.name.getText(ast) === "label" && node.initializer)
        texts(node.initializer);
      if (ts.isJsxElement(node) && /button$/i.test(node.openingElement.tagName.getText(ast)))
        node.children.forEach(texts);
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return labels;
}

test("every button the Linux lab presses to move setup on is a button of setup", () => {
  const onward = lab.match(/^ONWARD = \(\n([\s\S]*?)^\)/m);
  assert.ok(onward, "ONWARD is not where this test looks for it");
  const wanted = [...onward[1].matchAll(/"([^"]+)"/g)].map(([, label]) => label);
  assert.ok(wanted.length >= 4, `only ${wanted.length} labels read`);
  const there = setupLabels();
  assert.deepEqual(
    wanted.filter((label) => !there.has(label)),
    []
  );
});
