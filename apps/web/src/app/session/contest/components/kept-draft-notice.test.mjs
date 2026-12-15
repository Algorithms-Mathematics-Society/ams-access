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
