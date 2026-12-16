import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Review blocker on 0c4d255: when a newer server copy opens over different
// code this device held, that code is offered back, not dropped.
const js = ts.transpileModule(
  readFileSync(new URL("./KeptDraftNotice.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }
).outputText;
const exported = {};
new Function("require", "exports", js)((name) => {
  if (name === "react/jsx-runtime")
    return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  return new Proxy({}, { get: (_, key) => String(key) });
}, exported);

// The notice's sentence and its Restore action, both inside the description.
const sentence = (banner) => banner.props.description.props.children[0].props.children;
const restoreButton = (banner) => banner.props.description.props.children[1];

test("the kept-code notice names what happened and restores or discards on request", () => {
  const calls = [];
  const banner = exported.KeptDraftNotice({
    onRestore: () => calls.push("restore"),
    onDismiss: () => calls.push("dismiss"),
  });
  assert.equal(banner.type, "Banner");
  assert.match(banner.props.title, /Newer saved code was opened/);
  assert.match(sentence(banner), /different code for this problem\. It is kept/);
  assert.equal(banner.props.isDismissable, true);
  const button = restoreButton(banner);
  assert.equal(button.props.label, "Restore the text from this device");
  button.props.onClick();
  banner.props.onDismiss();
  assert.deepEqual(calls, ["restore", "dismiss"]);
  assert.doesNotMatch(`${banner.props.title} ${sentence(banner)}`, /\u2014/);
});

// Review F2: when the code could not be stored aside it exists only in this
// window, and the notice says so.
test("code that could not be set aside is offered with a plain warning", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    onlyInMemory: true,
  });
  assert.match(sentence(banner), /could not be set aside on this device/);
  assert.match(sentence(banner), /not saved here until you restore it or dismiss/);
  assert.equal(restoreButton(banner).props.label, "Restore the text from this device");
});

// Review F6: after the bell the editor is locked; Restore must not rewrite it,
// and the code stays kept.
test("a locked editor offers no restore and says the code stays kept", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {
      throw new Error("restored into a locked editor");
    },
    onDismiss: () => {},
    locked: true,
  });
  assert.equal(restoreButton(banner), null);
  assert.match(sentence(banner), /editor is locked/);
});

// V23: Restore put the code in the editor but the device write failed.
test("a failed Restore says nothing changed and the copy stays kept", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    restoreFailed: true,
  });
  assert.match(
    sentence(banner),
    /could not be restored: this device could not save it, so nothing was changed/
  );
  assert.match(sentence(banner), /stays kept/);
  assert.match(sentence(banner), /Restore again to retry/);
});

// Model check (D4): kept copies form a list; the notice says how many older
// copies exist, when the oldest was dropped, that Restore swaps, and what
// Dismiss discards.
test("the notice counts older copies and says what Restore and Dismiss do", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    more: 2,
    droppedOldest: true,
  });
  assert.match(sentence(banner), /2 older copies are kept too/);
  assert.match(sentence(banner), /oldest kept copy was dropped to make room/);
  assert.match(
    sentence(banner),
    /Restore swaps it with the code in the editor, which is kept in its place/
  );
  assert.match(sentence(banner), /Dismiss discards this copy/);
  const one = exported.KeptDraftNotice({ onRestore: () => {}, onDismiss: () => {}, more: 1 });
  assert.match(sentence(one), /1 older copy is kept too/);
  const plain = exported.KeptDraftNotice({ onRestore: () => {}, onDismiss: () => {} });
  assert.doesNotMatch(sentence(plain), /older|dropped/);
});
