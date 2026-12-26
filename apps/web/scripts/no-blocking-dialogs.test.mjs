import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// These four hold the whole page until somebody answers. On Linux the app ends a
// page that gives no sign of life for a minute (linux_page_recovery.rs), so a
// student who reads such a question for that long would lose the page. During an
// exam they would also stop the checks. Ask in the page itself, as Home and the
// contest do.
const BLOCKING = new Set(["alert", "confirm", "prompt", "print"]);
const WINDOW = new Set(["window", "globalThis", "self", "top", "parent"]);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** `file:line: name` for each use of the browser's own four, not of a function called the same. */
export function findBlockingDialogs(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const own = new Set();
  const used = [];
  const visit = (node) => {
    if (node.name && ts.isIdentifier(node.name) && !ts.isPropertyAccessExpression(node))
      own.add(node.name.text);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression))
      used.push([node, node.expression.text, false]);
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      WINDOW.has(node.expression.text)
    )
      used.push([node, node.name.text, true]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return used
    .filter(([, name, onWindow]) => BLOCKING.has(name) && (onWindow || !own.has(name)))
    .map(([node, name]) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      return `${file}:${line + 1}: ${name}`;
    });
}

test("no page opens a dialog that holds the whole page", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "apps/web/src", "packages"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) => /\.(ts|tsx|js|jsx|mjs)$/.test(file) && !/\.test\.\w+$/.test(file));
  assert.ok(files.length > 100, "expected to find the pages");
  const found = files.flatMap((file) =>
    findBlockingDialogs(file, readFileSync(path.join(repoRoot, file), "utf8"))
  );
  assert.deepEqual(
    found,
    [],
    "alert, confirm, prompt and print stop the whole page until they are answered, and on Linux " +
      "the app ends a page that stands still for a minute. Ask inside the page instead"
  );
});

test("the search tells the browser's dialogs from functions with the same name", () => {
  const find = (text) => findBlockingDialogs("a.tsx", text);
  assert.deepEqual(find("ok();\nif (confirm('x')) alert(1);"), [
    "a.tsx:2: confirm",
    "a.tsx:2: alert",
  ]);
  assert.deepEqual(find("window.prompt('x')"), ["a.tsx:1: prompt"]);
  assert.deepEqual(find("const a = <button onClick={window.print}>P</button>;"), [
    "a.tsx:1: print",
  ]);
  assert.deepEqual(find("async function confirm() {}\nconfirm();"), []);
  assert.deepEqual(find("// alert(1)\nconst text = 'print(1)'; log.print(1);"), []);
});
