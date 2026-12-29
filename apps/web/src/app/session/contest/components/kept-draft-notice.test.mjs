import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { sameAnswer } from "../answer-buffer.ts";

// Review blocker on 0c4d255: when a newer server copy opens over different
// code this device held, that code is offered back, not dropped. Review of
// 39743e4: the notice is one line with Restore; the details fold away, and
// Hide puts it out of the way without discarding anything.
const js = ts.transpileModule(
  readFileSync(new URL("./KeptDraftNotice.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }
).outputText;
const exported = {};
// The notice moves focus after a frame; tests that do not look at focus
// let that frame never come.
const noFrame = () => 0;
globalThis.requestAnimationFrame = noFrame;
// Which copy the question is about, as React keeps it between two draws.
let asked;
new Function("require", "exports", js)((name) => {
  if (name === "react")
    return {
      useState: (first) => [asked === undefined ? first : asked, (next) => (asked = next)],
      // What the effects do, and the focus: questions-give-way.test.mjs.
      useEffect() {},
      useRef: (first) => ({ current: first }),
      useCallback: (fn) => fn,
    };
  if (name === "react/jsx-runtime")
    return {
      jsx: (type, props, key) => ({ type, props, key }),
      jsxs: (type, props, key) => ({ type, props, key }),
      Fragment: "Fragment",
    };
  if (name.endsWith("answer-buffer")) return { sameAnswer };
  return new Proxy({}, { get: (_, key) => String(key) });
}, exported);

// The notice's Banner, inside its focus wrapper and the provider that
// names the details toggle.
const COPY = { language: "cpp17", files: [{ name: "main.cpp", content: "kept" }] };
const render = (props = {}) =>
  exported.KeptDraftNotice({ onRestore: () => {}, onDismiss: () => {}, copy: COPY, ...props });
const notice = (props = {}) => {
  let node = render(props);
  while (node && node.type !== "Banner" && !props.hidden) node = [node.props.children].flat()[0];
  return node;
};
const list = (node) => [node].flat(Infinity).filter(Boolean);
// The header's actions, and everything in the folded details.
const actions = (banner) => list(banner.props.endContent.props.children);
const action = (banner, label) => actions(banner).find((node) => node.props.label === label);
const details = (banner) => list(banner.props.children.props.children);
const detailText = (banner) =>
  details(banner)
    .filter((node) => node.type === "span")
    .map((node) => node.props.children)
    .join(" ");
const discard = (banner) =>
  details(banner).find((node) => node.props?.label === "Discard this copy");
const question = (props) => render(props).props.children[1];
const answer = (props, label) =>
  list(question(props).props.children.props.children).find((node) => node.props.label === label);
/** Discard this copy, and yes. */
const discardIt = (props) => {
  asked = undefined;
  discard(notice(props)).props.onClick();
  answer(props, "Discard copy").props.onClick();
};

test("the kept-code notice is one line with Restore, and details fold away", () => {
  const calls = [];
  const props = {
    onRestore: () => calls.push("restore"),
    onDismiss: () => calls.push("dismiss"),
    onHide: () => calls.push("hide"),
  };
  const banner = notice(props);
  assert.equal(banner.type, "Banner");
  assert.equal(banner.props.title, "Other code for this problem is kept");
  assert.equal(banner.props.description, undefined, "no second line");
  assert.notEqual(banner.props.isDismissable, true, "the X discarded a copy");
  assert.notEqual(banner.props.defaultIsExpanded, true);
  action(banner, "Restore").props.onClick();
  action(banner, "Hide").props.onClick();
  discardIt(props);
  assert.deepEqual(calls, ["restore", "hide", "dismiss"]);
  assert.match(detailText(banner), /not in the editor is kept on this device/);
  assert.match(
    detailText(banner),
    /Restore swaps it with the code in the editor, which is kept in its place/
  );
  assert.match(detailText(banner), /Hide keeps it/);
  assert.doesNotMatch(`${banner.props.title} ${detailText(banner)}`, /\u2014/);
});

// The old title, "Newer saved code was opened", was untrue once Restore had
// swapped: the copy offered is then the editor's previous code.
test("the title does not claim newer saved code was opened", () => {
  for (const props of [{}, { more: 2 }, { locked: true }, { onlyInMemory: true }]) {
    const banner = notice(props);
    assert.doesNotMatch(`${banner.props.title} ${detailText(banner)}`, /Newer saved code/);
  }
});

test("hidden, it leaves a visible way to bring it back and discards nothing", () => {
  const calls = [];
  const hidden = notice({
    hidden: true,
    more: 1,
    onShow: () => calls.push("show"),
    onDismiss: () => calls.push("dismiss"),
  });
  const button = list(hidden.props.children).find((node) => node.type === "Button");
  assert.equal(button.props.label, "Show kept code (2)");
  button.props.onClick();
  assert.deepEqual(calls, ["show"]);
});

// Review F2: when the code could not be stored aside it exists only in this
// window, and the notice says so, open, with how to free space.
test("code that could not be set aside is offered with a plain warning", () => {
  const banner = notice({ onlyInMemory: true });
  assert.equal(banner.props.title, "Other code for this problem is not saved on this device");
  assert.equal(banner.props.defaultIsExpanded, true);
  assert.match(detailText(banner), /could not be set aside on this device/);
  assert.match(detailText(banner), /not saved here until you restore it or discard it/);
  assert.match(detailText(banner), /Discarding kept copies frees space on this device/);
  assert.ok(action(banner, "Restore"));
});

// Review F6: after the bell the editor is locked; Restore must not rewrite it,
// and the code stays kept.
test("a locked editor offers no restore and says the code stays kept", () => {
  const banner = notice({
    onRestore: () => {
      throw new Error("restored into a locked editor");
    },
    locked: true,
  });
  assert.equal(action(banner, "Restore"), undefined);
  assert.match(detailText(banner), /editor is locked/);
});

// V23: Restore could not write on this device; nothing changed.
test("a failed Restore says nothing changed, how to free space, and opens", () => {
  const banner = notice({ restoreFailed: true });
  assert.equal(banner.props.title, "Restore failed: nothing was changed");
  assert.equal(banner.props.defaultIsExpanded, true);
  assert.match(detailText(banner), /could not save it on this device, so nothing was changed/);
  assert.match(detailText(banner), /stays kept/);
  assert.match(detailText(banner), /Restore again to retry/);
  assert.match(detailText(banner), /Discarding kept copies frees space on this device/);
  // Open on the failure itself, not only when the notice first appeared.
  assert.notEqual(banner.key, notice().key);
});

// Model check (D4): kept copies form a list; the notice counts them and says
// when the oldest was dropped.
test("the notice counts kept copies and says when the oldest was dropped", () => {
  const banner = notice({ more: 2, droppedOldest: true });
  assert.equal(banner.props.title, "Other code for this problem is kept (3 copies)");
  assert.match(detailText(banner), /2 older copies are kept too/);
  assert.match(detailText(banner), /oldest kept copy was dropped to make room/);
  assert.match(detailText(banner), /Discard this copy deletes it/);
  assert.match(detailText(notice({ more: 1 })), /1 older copy is kept too/);
  assert.doesNotMatch(detailText(notice()), /older|dropped|frees space/);
});

// Review of #541: a held copy with three copies stored. The notice says the
// list is full (not the storage) and offers the one action that makes room.
test("with three copies stored, the notice offers to discard the oldest and restore", () => {
  const calls = [];
  const banner = notice({
    onlyInMemory: true,
    restoreFailed: true,
    listFull: true,
    more: 2,
    onRestore: () => calls.push("make room"),
  });
  assert.equal(banner.props.title, "Three earlier copies are already kept");
  assert.equal(action(banner, "Restore"), undefined);
  action(banner, "Discard oldest and restore").props.onClick();
  assert.deepEqual(calls, ["make room"]);
  assert.match(detailText(banner), /Nothing is discarded until you press it/);
  assert.doesNotMatch(detailText(banner), /Restore again to retry|frees space/);
});

// Review of #541, nit 4b: focus landed on the page body after Hide, Show
// and the last Discard; and the details toggle was only named "Expand".
test("focus follows Hide, Show and the last Discard, and the toggle says what it opens", () => {
  const focused = [];
  const present = new Set();
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.document = {
    querySelector: (selector) =>
      present.has(selector) ? { focus: () => focused.push(selector) } : null,
  };
  try {
    const outer = render();
    assert.equal(outer.props["data-kept-notice"], "shown");
    const [provider] = outer.props.children;
    assert.equal(
      provider.props.overrides.en["@astryx.banner.expand"],
      "Show details of the kept code"
    );
    present.add("[data-kept-notice=hidden] button");
    action(notice(), "Hide").props.onClick();
    present.clear();
    present.add("[data-kept-notice=shown] button");
    const hidden = render({ hidden: true });
    list(hidden.props.children)
      .find((node) => node.type === "Button")
      .props.onClick();
    // The last copy discarded: no notice left, so the editor.
    present.clear();
    present.add(".cm-content");
    discardIt();
    assert.deepEqual(focused, [
      "[data-kept-notice=hidden] button",
      "[data-kept-notice=shown] button",
      ".cm-content",
    ]);
  } finally {
    globalThis.requestAnimationFrame = noFrame;
    delete globalThis.document;
  }
});

// One press deleted code that may exist nowhere else.
test("discarding a copy asks first, and deletes only the copy it asked about", () => {
  const calls = [];
  const props = { onDismiss: () => calls.push("dismiss") };
  asked = undefined;
  assert.equal(question(props).props.open, false);
  discard(notice(props)).props.onClick();
  assert.deepEqual(calls, [], "deleted without a question");
  assert.equal(question(props).props.open, true);
  assert.equal(question(props).props.title, "Discard this copy?");
  assert.equal(
    question(props).props.subtitle,
    "It is deleted and cannot be brought back. The code in the editor stays."
  );
  // Another copy is offered meanwhile: the question was not about that one.
  assert.equal(question({ ...props, copy: { ...COPY, language: "python3" } }).props.open, false);
  answer(props, "Cancel").props.onClick();
  assert.equal(question(props).props.open, false);
  assert.deepEqual(calls, []);
  discard(notice(props)).props.onClick();
  question(props).props.onClose();
  assert.equal(question(props).props.open, false, "Escape means no");
  discard(notice(props)).props.onClick();
  answer(props, "Discard copy").props.onClick();
  assert.deepEqual(calls, ["dismiss"]);
  assert.equal(question(props).props.open, false);
});
