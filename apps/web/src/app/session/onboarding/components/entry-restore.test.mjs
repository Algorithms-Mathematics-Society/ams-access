import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const element = (type, props, ...children) => ({ type, props: { ...props, children } });
const compiled = ts.transpileModule(
  readFileSync(new URL("./EntryRestore.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "element",
    },
  }
).outputText;
const exports = {};
new Function("require", "exports", "element", compiled)(
  () => new Proxy({}, { get: (_, key) => key }),
  exports,
  element
);

const nodes = (node) =>
  !node || typeof node !== "object"
    ? []
    : Array.isArray(node)
      ? node.flatMap(nodes)
      : [node, ...nodes(node.props?.children)];
const buttons = (phase, platform = "linux", isDisabled = false) =>
  nodes(
    exports.EntryRestoreView({ phase, platform, isDisabled, onRestore() {}, onDiscard() {} })
  ).filter((node) => node.type === "Button");
const labels = (...args) => buttons(...args).map(({ props }) => `${props.variant}: ${props.label}`);

const RESTORE = "primary: Restore system settings";
const DISCARD = "secondary: Discard saved keyboard recovery";

test("giving up the saved keyboard settings is offered only after restoring failed", () => {
  assert.deepEqual(labels("hidden"), []);
  assert.deepEqual(labels("offered"), [RESTORE]);
  assert.deepEqual(labels("working"), ["primary: Restoring..."]);
  assert.deepEqual(labels("failed"), [RESTORE, DISCARD]);
  assert.deepEqual(labels("discard-failed"), [RESTORE, DISCARD]);
  assert.deepEqual(labels("restored"), []);
  assert.deepEqual(labels("discarded"), []);
});

test("only Linux keeps keyboard settings that can be given up", () => {
  assert.deepEqual(labels("failed", "macos"), [RESTORE]);
  assert.deepEqual(labels("failed", "windows"), [RESTORE]);
  assert.deepEqual(labels("failed", null), [RESTORE]);
});

test("the buttons wait while contest entry is tried again", () => {
  assert.ok(buttons("failed", "linux", true).every(({ props }) => props.isDisabled));
});

test("restoring is offered when settings are changed or the reason names it", () => {
  const still = { pending: true, items: [] };
  const clean = { pending: false, items: [] };
  assert.equal(exports.restoreOffered("Check-in has not opened yet.", clean), false);
  assert.equal(exports.restoreOffered("Check-in has not opened yet.", null), false);
  assert.equal(exports.restoreOffered("Keyboard lockdown failed.", still), true);
  assert.equal(
    exports.restoreOffered("In Settings, select Restore system settings before starting.", clean),
    true
  );
});

test("the outcome is what the app reports, and a refusal is a failure", async () => {
  const app = (answers) => {
    const calls = [];
    const run = async (command) => {
      calls.push(command);
      if (answers[command] instanceof Error) throw answers[command];
      return answers[command];
    };
    return { calls, run };
  };
  const restored = app({ retry_lockdown_restore: { pending: false } });
  assert.equal(await exports.restoreNow(restored.run), "restored");
  assert.deepEqual(restored.calls, ["retry_lockdown_restore"]);
  assert.equal(
    await exports.restoreNow(app({ retry_lockdown_restore: { pending: true } }).run),
    "failed"
  );
  assert.equal(
    await exports.restoreNow(app({ retry_lockdown_restore: new Error("no") }).run),
    "failed"
  );
  const left = (pending) =>
    app({ discard_keyboard_recovery: undefined, get_lockdown_restore_status: { pending } });
  assert.equal(await exports.discardNow(left(false).run), "discarded");
  assert.equal(await exports.discardNow(left(true).run), "offered");
  assert.equal(
    await exports.discardNow(app({ discard_keyboard_recovery: new Error("no") }).run),
    "discard-failed"
  );
});
