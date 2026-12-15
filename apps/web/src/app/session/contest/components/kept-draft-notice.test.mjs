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

test("the kept-code notice names what happened and restores or discards on request", () => {
  const calls = [];
  const banner = exported.KeptDraftNotice({
    onRestore: () => calls.push("restore"),
    onDismiss: () => calls.push("dismiss"),
  });
  assert.equal(banner.type, "Banner");
  assert.match(banner.props.title, /Newer saved code was opened/);
  assert.match(banner.props.description, /different code for this problem\. It is kept/);
  assert.equal(banner.props.isDismissable, true);
  const button = banner.props.endContent;
  assert.equal(button.props.label, "Restore the text from this device");
  button.props.onClick();
  banner.props.onDismiss();
  assert.deepEqual(calls, ["restore", "dismiss"]);
  assert.doesNotMatch(`${banner.props.title} ${banner.props.description}`, /\u2014/);
});

// Review F2: when the code could not be stored aside it exists only in this
// window, and the notice says so.
test("code that could not be set aside is offered with a plain warning", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    onlyInMemory: true,
  });
  assert.match(banner.props.description, /could not be set aside on this device/);
  assert.match(banner.props.description, /not saved here until you restore it or dismiss/);
  assert.equal(banner.props.endContent.props.label, "Restore the text from this device");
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
  assert.equal(banner.props.endContent, undefined);
  assert.match(banner.props.description, /editor is locked/);
});

// V23: Restore put the code in the editor but the device write failed.
test("a failed Restore says the code is shown, not yet saved, and still kept", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    restoreFailed: true,
  });
  assert.match(banner.props.description, /in the editor but could not be saved on this device yet/);
  assert.match(banner.props.description, /stays kept here/);
  assert.match(banner.props.description, /Restore again to retry/);
});

// Review round 5, F6: only one copy is kept; when it replaced an earlier one,
// the notice says so rather than claiming the earlier code is still kept.
test("a kept copy that replaced an earlier one says so", () => {
  const banner = exported.KeptDraftNotice({
    onRestore: () => {},
    onDismiss: () => {},
    replacedEarlier: true,
  });
  assert.match(
    banner.props.description,
    /replaces code kept from an earlier restore, which is no longer kept/
  );
  const plain = exported.KeptDraftNotice({ onRestore: () => {}, onDismiss: () => {} });
  assert.doesNotMatch(plain.props.description, /earlier restore/);
});
