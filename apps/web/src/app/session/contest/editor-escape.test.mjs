import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { editorOwnsEscape, escapeReachesPage, EDITOR_KEYS_HINT } from "./escape-ownership.ts";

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
  "escapeReachesPage",
  `${ts.transpileModule(blocker.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}; return blockShortcuts;`
)(() => false, editorOwnsEscape, escapeReachesPage);

// A fake element that matches the listed simple selectors (itself or an ancestor).
const within = (...matches) => ({
  closest: (selector) => (selector.split(",").some((s) => matches.includes(s.trim())) ? {} : null),
});
const inside = within(".cm-editor");
const outside = within();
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

// macOS WebKit gives a clicked button no focus: after a mouse click inside an
// open dialog the key goes to the page itself.
test("with nothing focused, Escape belongs to the dialog that is open", () => {
  for (const node of ["body", "documentElement"]) {
    let open = null;
    const doc = {
      querySelector: (selector) => (open && selector.split(", ").includes(open) ? {} : null),
    };
    const target = (doc[node] = { closest: () => null, ownerDocument: doc });
    assert.equal(press("Escape", target).prevented, true, "no dialog");
    for (open of ["dialog[open]", "[data-escape-dismiss]"])
      assert.equal(press("Escape", target).prevented, false, open);
    assert.equal(press("Escape", target, { metaKey: true }).prevented, true);
    // Focus on something outside the dialog is still not in it.
    assert.equal(press("Escape", { closest: () => null, ownerDocument: doc }).prevented, true);
  }
});

test("Escape reaches a dismissible dialog, so Help, Leave and the camera warning close on it (V-10)", () => {
  // A contest overlay whose focus trap has a dismiss callback marks itself.
  for (const target of [within("[data-escape-dismiss]"), within("dialog[open]")]) {
    const event = press("Escape", target);
    assert.equal(event.prevented, false);
    assert.equal(event.stopped, false);
  }
  // Modified Escape stays blocked even there.
  assert.equal(press("Escape", within("dialog[open]"), { altKey: true }).prevented, true);
  assert.equal(press("Escape", within("[data-escape-dismiss]"), { ctrlKey: true }).prevented, true);
  // An overlay that is deliberately not dismissible (announcement, finish
  // receipt, blocked app) has no marker: Escape is still swallowed there.
  assert.equal(press("Escape", within("[role=dialog]")).prevented, true);
  assert.equal(escapeReachesPage({ key: "Escape", target: outside }), false);
});
