import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Runs the real useFocusTrap with React's effect hook stubbed, against a fake root.
const source = readFileSync(new URL("./components/hooks.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function load() {
  const effects = [];
  const owners = [];
  const exports = {};
  new Function("require", "exports", code)((name) => {
    if (name === "react")
      return {
        useRef: () => ({ current: null }),
        useEffect: (fn) => effects.push(fn),
        useState: () => [],
      };
    if (name === "../escape-ownership")
      return {
        ESCAPE_DISMISS_ATTRIBUTE: "data-escape-dismiss",
        acquireOrdinaryEscape: () => {
          owners.push("held");
          return () => owners.push("released");
        },
      };
    return new Proxy({}, { get: () => () => {} });
  }, exports);
  return { effects, owners, useFocusTrap: exports.useFocusTrap };
}
function root() {
  const attributes = new Map();
  return {
    attributes,
    querySelectorAll: () => [],
    focus() {},
    contains: () => false,
    setAttribute: (k, v) => attributes.set(k, v),
    removeAttribute: (k) => attributes.delete(k),
  };
}
const withDocument = (fn) => {
  const previous = globalThis.document;
  globalThis.document = {
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    body: {},
  };
  try {
    fn();
  } finally {
    globalThis.document = previous;
  }
};
globalThis.HTMLElement ??= class {};

test("a dismissible focus trap marks its dialog and owns Escape while open (V-10)", () =>
  withDocument(() => {
    const { effects, owners, useFocusTrap } = load();
    const ref = useFocusTrap(true, () => {});
    ref.current = root();
    const cleanup = effects[0]();
    assert.equal(ref.current.attributes.has("data-escape-dismiss"), true);
    assert.deepEqual(owners, ["held"], "the native hook lets Escape through while it is open");
    cleanup();
    assert.equal(ref.current.attributes.has("data-escape-dismiss"), false);
    assert.deepEqual(owners, ["held", "released"]);
  }));

test("a trap without a dismiss callback (announcement, receipt) is not marked", () =>
  withDocument(() => {
    const { effects, owners, useFocusTrap } = load();
    const ref = useFocusTrap(true);
    ref.current = root();
    effects[0]()?.();
    assert.equal(ref.current.attributes.size, 0);
    assert.deepEqual(owners, []);
  }));

test("focus inside an open native dialog lets the native hook pass Escape; leaving it re-blocks", async () => {
  const { dialogEscapeFocus } = await import("./escape-ownership.ts");
  const previousWindow = globalThis.window;
  const calls = [];
  globalThis.window = {
    __TAURI__: { core: { invoke: async (command, args) => calls.push([command, args.blocked]) } },
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    const inDialog = { closest: (s) => (s === "dialog[open]" ? {} : null) };
    const outside = { closest: () => null };
    dialogEscapeFocus(inDialog);
    await flush();
    assert.deepEqual(calls.at(-1), ["set_escape_blocked", false]);
    const count = calls.length;
    dialogEscapeFocus(inDialog); // moving within the dialog: no extra native call
    await flush();
    assert.equal(calls.length, count);
    dialogEscapeFocus(outside);
    await flush();
    assert.deepEqual(calls.at(-1), ["set_escape_blocked", true]);
    dialogEscapeFocus(null);
    await flush();
    assert.equal(calls.length, count + 1);
  } finally {
    globalThis.window = previousWindow;
  }
});
