import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { windowOverRoom } from "./escape-ownership.ts";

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

// An announcement comes while somebody types: the next Space pressed its button.
test("a window that comes by itself takes the focus, not its first button", () => {
  const previous = globalThis.document;
  let press;
  globalThis.document = {
    activeElement: null,
    addEventListener: (_, handler) => (press = handler),
    removeEventListener() {},
    body: {},
  };
  try {
    const place = (name, more) => ({
      name,
      ...more,
      focus() {
        document.activeElement = this;
      },
    });
    const button = place("button", { hasAttribute: () => false, getAttribute: () => null });
    const windowRoot = place("window", { ...root(), querySelectorAll: () => [button] });
    const open = (startAt) => {
      const { effects, useFocusTrap } = load();
      useFocusTrap(true, undefined, startAt).current = windowRoot;
      effects[0]();
      return document.activeElement.name;
    };
    assert.equal(open(undefined), "button", "as before for a window that the student opened");
    assert.equal(open("window"), "window");
    // From there Shift+Tab would leave the window for the room behind it.
    let stopped = false;
    press({ key: "Tab", shiftKey: true, preventDefault: () => (stopped = true) });
    assert.ok(stopped);
    assert.equal(document.activeElement.name, "button");
  } finally {
    globalThis.document = previous;
  }
});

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

// Review item 4: Contest information focuses its heading before showModal()
// opens the dialog, so no focus event follows the opening. The watcher must
// re-check focus when any dialog opens or closes.
test("a dialog that takes focus before it opens still gets Escape from the native hook", async () => {
  const { watchDialogEscape } = await import("./escape-ownership.ts");
  const previousWindow = globalThis.window;
  const previousObserver = globalThis.MutationObserver;
  const calls = [];
  globalThis.window = {
    __TAURI__: { core: { invoke: async (command, args) => calls.push([command, args.blocked]) } },
  };
  let observerCallback;
  let observed;
  globalThis.MutationObserver = class {
    constructor(callback) {
      observerCallback = callback;
    }
    observe(target, options) {
      observed = options;
    }
    disconnect() {
      observerCallback = null;
    }
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const dialog = { open: false };
  const heading = { closest: (s) => (s === "dialog[open]" && dialog.open ? {} : null) };
  const listeners = {};
  const doc = {
    activeElement: null,
    documentElement: {},
    addEventListener: (type, fn) => (listeners[type] = fn),
    removeEventListener: (type) => delete listeners[type],
  };
  try {
    const stop = watchDialogEscape(doc);
    assert.deepEqual(observed.attributeFilter, ["open"]);
    // Focus moves to the heading first, while the dialog is still closed.
    doc.activeElement = heading;
    listeners.focusin({ target: heading });
    await flush();
    const before = calls.length;
    // Then showModal() sets the open attribute: no focus event follows.
    dialog.open = true;
    observerCallback([]);
    await flush();
    assert.deepEqual(calls.at(-1), ["set_escape_blocked", false]);
    assert.ok(calls.length > before);
    // Closing re-blocks even though focus has not moved yet.
    dialog.open = false;
    observerCallback([]);
    await flush();
    assert.deepEqual(calls.at(-1), ["set_escape_blocked", true]);
    stop();
    assert.equal(observerCallback, null);
    assert.equal(listeners.focusin, undefined);
  } finally {
    globalThis.window = previousWindow;
    globalThis.MutationObserver = previousObserver;
  }
});

test("the native hook lets Escape through after a mouse click left nothing focused", async () => {
  const { watchDialogEscape } = await import("./escape-ownership.ts");
  const previousWindow = globalThis.window;
  const previousObserver = globalThis.MutationObserver;
  const calls = [];
  globalThis.window = {
    __TAURI__: { core: { invoke: async (_command, args) => calls.push(args.blocked) } },
  };
  let changed;
  globalThis.MutationObserver = class {
    constructor(callback) {
      changed = callback;
    }
    observe() {}
    disconnect() {}
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const listeners = {};
  const view = {};
  const events = (map) => ({
    addEventListener: (type, fn) => (map[type] = fn),
    removeEventListener: (type) => delete map[type],
  });
  let open = true;
  let windowFocused = true;
  const doc = {
    ...events(listeners),
    defaultView: events(view),
    documentElement: {},
    hasFocus: () => windowFocused,
    querySelector: () => (open ? {} : null),
  };
  doc.body = { closest: () => null, ownerDocument: doc };
  doc.activeElement = doc.body;
  try {
    const stop = watchDialogEscape(doc);
    listeners.focusin({ target: { closest: () => ({}) } });
    listeners.focusout({ relatedTarget: null });
    await flush();
    assert.equal(calls.at(-1), false, "still the dialog's");
    windowFocused = false;
    listeners.focusout({ relatedTarget: null });
    await flush();
    assert.equal(calls.at(-1), true, "the window lost the focus");
    windowFocused = true;
    view.focus();
    await flush();
    assert.equal(calls.at(-1), false);
    open = false;
    changed();
    await flush();
    assert.equal(calls.at(-1), true, "the dialog closed");
    stop();
    assert.deepEqual([Object.keys(listeners), Object.keys(view)], [[], []]);
  } finally {
    globalThis.window = previousWindow;
    globalThis.MutationObserver = previousObserver;
  }
});

// The design library writes aria-modal on its dialogs also while they are closed, and
// the one for a lost connection is in the page during the whole exam.
test("only a window that is open lies over the room", () => {
  const part = (tag, attributes, shown) => ({
    getClientRects: () => (shown ? [{}] : []),
    matches: (selector) =>
      selector.split(",").some((one) => {
        const [, name, wanted, not] = one
          .trim()
          .match(/^(\w*)((?:\[[^\]]+\])*)(?::not\((\w+)\))?$/);
        const has = [...wanted.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
        return (
          (!name || name === tag) &&
          not !== tag &&
          has.every(
            ([, key, value]) => key in attributes && (value ?? attributes[key]) === attributes[key]
          )
        );
      }),
  });
  const modal = { "aria-modal": "true" };
  const closed = [
    part("dialog", modal, false),
    // A popover with settings, put away.
    part("div", { ...modal, role: "dialog" }, false),
    part("section", {}, true),
  ];
  const over = (...parts) => {
    const previous = globalThis.document;
    const all = (selector) => parts.filter((one) => one.matches(selector));
    globalThis.document = { querySelectorAll: all, querySelector: (it) => all(it)[0] ?? null };
    try {
      return windowOverRoom();
    } finally {
      globalThis.document = previous;
    }
  };
  assert.equal(over(...closed), false, "nothing is open");
  assert.equal(over(...closed, part("dialog", { ...modal, open: "" }, true)), true, "a question");
  assert.equal(over(...closed, part("div", modal, true)), true, "an announcement");
});
