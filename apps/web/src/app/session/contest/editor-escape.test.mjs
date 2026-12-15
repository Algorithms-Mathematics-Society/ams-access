import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { editorOwnsEscape, EDITOR_KEYS_HINT } from "./escape-ownership.ts";

// The real window-level shortcut blocker from the contest page, run against fake events.
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let blocker;
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "blockShortcuts") blocker = node;
  ts.forEachChild(node, visit);
})(ast);
assert.ok(blocker, "blockShortcuts must exist in client.tsx");
const blockShortcuts = new Function(
  "isBlockedCmdShortcut",
  "editorOwnsEscape",
  `${ts.transpileModule(blocker.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}; return blockShortcuts;`
)(() => false, editorOwnsEscape);

const inside = { closest: (selector) => (selector === ".cm-editor" ? {} : null) };
const outside = { closest: () => null };
function press(key, target, mods = {}) {
  const event = {
    key,
    target,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
  blockShortcuts(event);
  return event;
}

test("Escape inside the code editor reaches CodeMirror, so Escape then Tab leaves it (D-09)", () => {
  const event = press("Escape", inside);
  assert.equal(event.prevented, false);
  assert.equal(event.stopped, false);
});

test("Escape everywhere else, and any modified Escape, is still blocked", () => {
  for (const [target, mods] of [
    [outside, {}],
    [null, {}],
    [inside, { altKey: true }],
    [inside, { ctrlKey: true }],
    [inside, { metaKey: true }],
  ]) {
    const event = press("Escape", target, mods);
    assert.equal(event.prevented, true, JSON.stringify(mods));
    assert.equal(event.stopped, true);
  }
  // Nothing else about the blocker changed.
  assert.equal(press("F11", inside).prevented, true);
  assert.equal(press("Tab", inside, { altKey: true }).prevented, true);
  assert.equal(press("a", inside).prevented, false);
});

test("the editor tells keyboard users how to leave it", () => {
  assert.match(EDITOR_KEYS_HINT, /Escape, then Tab/);
});
