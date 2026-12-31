import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  MAX_COPIES,
  copyFromOutput,
  copyFromProblem,
  copyFromReference,
  dragFromProblem,
  isAllowedClipboard,
  isFromOutput,
  openAllowedClipboard,
  registerAllowedClipboard,
  registerOutput,
  resetAllowedClipboard,
} from "./clipboard-provenance.ts";

const HELPER = "def gcd(a, b):\n    while b:\n        a, b = b, a % b\n    return a";
const disk = () => {
  const kept = new Map();
  return {
    kept,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, value),
  };
};

test("pre-contest and external clipboard contents of any length are rejected", () => {
  openAllowedClipboard("s1", null);
  for (const text of ["x", "answer", "int main() {}", "external\ncode", "", " "]) {
    assert.equal(isAllowedClipboard(text), false);
  }
});

test("own code stays own for the whole session: 6 minutes, 2 hours, and after other copies", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  openAllowedClipboard("s1", disk());
  registerAllowedClipboard(HELPER);
  for (const minutes of [0, 6, 114]) {
    t.mock.timers.tick(minutes * 60_000);
    assert.equal(isAllowedClipboard(HELPER), true, `after ${minutes} more minutes`);
    registerAllowedClipboard(`another ${minutes}`);
  }
});

test("changed line ends and outer spaces do not make it somebody else's", () => {
  openAllowedClipboard("s1", null);
  registerAllowedClipboard(HELPER);
  for (const text of [
    HELPER.replaceAll("\n", "\r\n"),
    HELPER.replaceAll("\n", "\r"),
    `${HELPER}\n`,
    `\r\n  ${HELPER} \t\r\n`,
  ])
    assert.equal(isAllowedClipboard(text), true, JSON.stringify(text));
});

test("a part of it, more than it, and a text that only looks like it come from outside", () => {
  openAllowedClipboard("s1", null);
  registerAllowedClipboard(HELPER);
  for (const text of [
    "a, b = b, a % b",
    `${HELPER}\nexternal code`,
    HELPER.replace("a % b", "a / b"),
    HELPER.replace("gcd", "gcb"),
    HELPER.replace("    while", "  while"),
    HELPER.toUpperCase(),
  ])
    assert.equal(isAllowedClipboard(text), false, text);
  // The part was copied here as well: then it is their own.
  registerAllowedClipboard("a, b = b, a % b");
  assert.equal(isAllowedClipboard("a, b = b, a % b"), true);
  assert.equal(isAllowedClipboard(HELPER), true);
});

test("after a reload or a crash the same session finds its copies, another one does not", () => {
  const store = disk();
  openAllowedClipboard("s1", store);
  registerAllowedClipboard(HELPER);
  // A crash runs no cleanup, a page that is left does.
  openAllowedClipboard("s1", store);
  assert.equal(isAllowedClipboard(HELPER), true);
  resetAllowedClipboard();
  assert.equal(isAllowedClipboard(HELPER), false);
  openAllowedClipboard("s1", store);
  assert.equal(isAllowedClipboard(HELPER), true);
  assert.equal(isAllowedClipboard("int main() {}"), false);
  openAllowedClipboard("s2", store);
  assert.equal(isAllowedClipboard(HELPER), false);
  registerAllowedClipboard("x");
  openAllowedClipboard("s1", store);
  assert.equal(isAllowedClipboard(HELPER), false, "one session at a time is kept");
});

test("only fingerprints are kept, a bounded number of a fixed size, and no damage stops it", () => {
  const store = disk();
  openAllowedClipboard("s1", store);
  registerAllowedClipboard("secret ".repeat(100_000));
  for (let i = 0; i < MAX_COPIES + 20; i++) {
    registerAllowedClipboard(HELPER);
    registerAllowedClipboard(`text ${i}`);
  }
  const [written] = store.kept.values();
  assert.ok(!/secret |def gcd|text /.test(written));
  assert.ok(written.length < MAX_COPIES * 40, String(written.length));
  assert.equal(JSON.parse(written).copies.length, MAX_COPIES);
  assert.equal(isAllowedClipboard(HELPER), true, "used again and again, so it stays");
  assert.equal(isAllowedClipboard("text 0"), false, "the oldest one went");
  // Another session has other numbers for the same text.
  const other = disk();
  openAllowedClipboard("s1", other);
  registerAllowedClipboard(HELPER);
  const [again] = other.kept.values();
  assert.ok(!JSON.parse(written).copies.includes(JSON.parse(again).copies[0]));

  for (const damaged of [
    "{",
    "null",
    '{"session":"s1"}',
    '{"session":"s1","salt":[1],"copies":[]}',
  ])
    openAllowedClipboard("s1", { getItem: () => damaged, setItem() {} });
  openAllowedClipboard("s1", {
    getItem: () => null,
    setItem() {
      throw Error("QuotaExceededError");
    },
  });
  registerAllowedClipboard(HELPER);
  assert.equal(isAllowedClipboard(HELPER), true);
});

test("text selected in the problem can be pasted, a selection beyond it is as before", () => {
  openAllowedClipboard("s1", null);
  const inside = {};
  const pane = { contains: (node) => node === inside };
  const copy = (text, node) => {
    const written = [];
    copyFromProblem(
      {
        currentTarget: pane,
        clipboardData: { setData: (type, value) => written.push(type, value) },
        preventDefault: () => written.push("prevented"),
      },
      text === null
        ? null
        : {
            toString: () => text,
            rangeCount: 1,
            getRangeAt: () => ({ commonAncestorContainer: node }),
          }
    );
    return written;
  };
  assert.deepEqual(copy("3 5\n1 2 3", inside), ["text/plain", "3 5\n1 2 3", "prevented"]);
  assert.equal(isAllowedClipboard("3 5\r\n1 2 3"), true);
  assert.deepEqual(copy("problem and more", {}), []);
  assert.equal(isAllowedClipboard("problem and more"), false);
  assert.deepEqual([copy("", inside), copy(null, inside)], [[], []]);
});

test("text dragged out of the problem is as good as copied, a link or a picture stays there", () => {
  openAllowedClipboard("s1", null);
  const inside = {};
  const drag = (text) => {
    const done = [];
    dragFromProblem(
      {
        currentTarget: { contains: (node) => node === inside },
        dataTransfer: { setData: (type, value) => done.push(type, value) },
        preventDefault: () => done.push("stopped"),
      },
      {
        toString: () => text,
        rangeCount: 1,
        getRangeAt: () => ({ commonAncestorContainer: inside }),
      }
    );
    return done;
  };
  assert.deepEqual(drag("3 5\n1 2 3"), ["text/plain", "3 5\n1 2 3"]);
  assert.equal(isAllowedClipboard("3 5\n1 2 3"), true);
  assert.deepEqual(drag(""), ["stopped"]);
});

test("an example of the reference may be pasted, and only what is on that page", () => {
  openAllowedClipboard("s1", disk());
  const page = "std::lower_bound\nExample\n#include <algorithm>\nint main()\n{\n    f();\n}\n";
  const example = "#include <algorithm>\r\nint main() {\r\n\tf();\r\n}";
  assert.equal(isAllowedClipboard(example), false, "nothing was copied from it yet");
  for (const nothing of [null, undefined, "", " \n"]) copyFromReference(nothing);
  assert.equal(isAllowedClipboard("x"), false);
  copyFromReference(page);
  assert.equal(isAllowedClipboard(example), true);
  for (const text of ["int main() { g(); }", " ", "\n", ""])
    assert.equal(isAllowedClipboard(text), false, JSON.stringify(text));
  // Pasted once, it is theirs, also after many other pages.
  for (let i = 0; i < 9; i++) copyFromReference(`page ${i}`);
  assert.deepEqual([example, "std::lower_bound"].map(isAllowedClipboard), [true, false]);
  openAllowedClipboard("s2", disk());
  assert.equal(isAllowedClipboard("page 8"), false, "another session starts empty");
});

test("program output stays out of the editor, and staff hear where it was copied", () => {
  openAllowedClipboard("s1", null);
  copyFromOutput({}, { toString: () => "42\n17" });
  copyFromOutput({ value: "before 1 2 3 after", selectionStart: 7, selectionEnd: 12 }, null);
  copyFromOutput(null, null);
  registerOutput("error: expected ;");
  for (const text of ["42\r\n17", "1 2 3", "error: expected ;"])
    assert.deepEqual([isAllowedClipboard(text), isFromOutput(text)], [false, true], text);
  for (const text of ["", "before", "outside"]) assert.equal(isFromOutput(text), false);

  const source = readFileSync(new URL("./editor-pane.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function reportBlockedPaste(");
  const code = ts.transpileModule(source.slice(start, source.indexOf("\n}\n", start) + 3), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const told = [];
  const report = new Function(
    "isFromOutput",
    "recordProctorSignal",
    "window",
    "currentSession",
    "enqueueFor",
    `${code}; return reportBlockedPaste;`
  )(
    isFromOutput,
    (signal) => told.push(signal),
    {},
    () => "s1",
    () => {}
  );
  report({ external: true, len: 5 }, "42\n17");
  report({ external: true, len: 7 }, "outside");
  assert.deepEqual(
    told.map(({ severity, evidence }) => [severity, evidence.external, evidence.len]),
    [
      ["warning", false, 5],
      ["critical", true, 7],
    ]
  );
  assert.match(told[0].detail, /copied inside the exam/);
  assert.ok(!JSON.stringify(told).includes("42"), "the text itself is never told");
});

test("every panel with text of our own says so when it is copied", () => {
  const read = (name) => readFileSync(new URL(`./components/${name}.tsx`, import.meta.url), "utf8");
  for (const name of ["ProblemPane", "AnnouncementOverlay", "ReferenceSheet"])
    assert.match(read(name), /onCopy=\{\(event\) => copyFromProblem\(event, window/, name);
  assert.match(read("ProblemPane"), /onDragStart=\{\(event\) => dragFromProblem\(event, window/);
  assert.match(
    read("TerminalPanel"),
    /onDragStart=\{\(event\) => copyFromOutput\(event\.target, w/
  );
  assert.match(read("ReferencePanel"), /copyFromReference\(shadowRef/);
  assert.match(read("TerminalPanel"), /copyFromOutput\(event\.target, window/);
});

test("editor paste handler prevents insertion and shows notice for short external text", () => {
  const source = readFileSync(new URL("./editor-pane.tsx", import.meta.url), "utf8").replaceAll(
    "\r\n",
    "\n"
  );
  const body = source.slice(
    source.indexOf("        const text = event.clipboardData"),
    source.indexOf("      },\n    }),", source.indexOf("        const text = event.clipboardData"))
  );
  const handler = new Function(
    "event",
    "isAllowedClipboard",
    "reportBlockedPaste",
    "metaPayload",
    "onBlockedPaste",
    body
  );
  resetAllowedClipboard();
  let prevented = 0,
    notice = 0;
  const event = { clipboardData: { getData: () => "x" }, preventDefault: () => prevented++ };
  assert.equal(
    handler(
      event,
      isAllowedClipboard,
      () => {},
      {},
      () => notice++
    ),
    true
  );
  assert.equal(prevented, 1);
  assert.equal(notice, 1);
  registerAllowedClipboard("x");
  assert.equal(
    handler(
      event,
      isAllowedClipboard,
      () => {},
      {},
      () => notice++
    ),
    false
  );
  assert.equal(prevented, 1);
  const client = roomSource();
  assert.match(
    client,
    /openAllowedClipboard\(sessionId, ownStorage\(\)\);\s+setViolationSession\(sessionId\)/
  );
  assert.match(client, /return \(\) => \{\s+resetAllowedClipboard\(\)/);
});

test("copying, pasting and dragging one's own code gives staff nothing, a blocked text gives one event", () => {
  const source = readFileSync(new URL("./editor-pane.tsx", import.meta.url), "utf8");
  const start = source.indexOf("    EditorView.domEventHandlers({");
  const end = source.indexOf("    lineNumbers(),", start);
  assert.ok(start > 0 && end > start);
  const code = ts.transpileModule(`extensions = [${source.slice(start, end)}]`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const told = [];
  let handlers;
  const extensions = new Function(
    "EditorView",
    "registerAllowedClipboard",
    "isAllowedClipboard",
    "reportBlockedPaste",
    "setEditorEscapeFocused",
    "metaPayload",
    "onBlockedPaste",
    `let extensions; ${code}; return extensions;`
  )(
    {
      domEventHandlers: (them) => ((handlers = them), []),
      clipboardOutputFilter: EditorView.clipboardOutputFilter,
    },
    registerAllowedClipboard,
    isAllowedClipboard,
    (facts) => told.push(facts),
    () => {},
    {},
    () => {}
  );
  const state = EditorState.create({ doc: HELPER, extensions });
  /** What CodeMirror does with every text on its way to the clipboard. */
  const copy = (text) =>
    state.facet(EditorView.clipboardOutputFilter).reduce((out, filter) => filter(out, state), text);
  const paste = (text) =>
    handlers.paste({ clipboardData: { getData: () => text }, preventDefault() {} }, {});
  openAllowedClipboard("s1", null);
  for (let i = 0; i < 50; i++) {
    assert.equal(copy(HELPER), HELPER);
    assert.equal(paste(HELPER), false, "it goes into the editor");
  }
  assert.deepEqual(told, []);
  assert.equal(paste("int main() {}\n"), true);
  assert.deepEqual(told, [{ external: true, len: 14, lines: 2 }]);

  // Dragging follows the same rule. CodeMirror sends its own text through the same filter.
  const drop = (text, { files = [], readOnly = false } = {}) => {
    let stopped = false;
    const taken = handlers.drop(
      { dataTransfer: { files, getData: () => text }, preventDefault: () => (stopped = true) },
      { state: { readOnly } }
    );
    assert.equal(stopped, taken);
    return taken;
  };
  told.length = 0;
  for (let i = 0; i < 50; i++) assert.equal(drop(copy(`own ${i}`)), false, "it moves");
  assert.equal(drop(""), false);
  assert.equal(drop("outside", { readOnly: true }), false, "the editor refuses it by itself");
  assert.deepEqual(told, []);
  assert.equal(drop("int f() {}\n"), true);
  assert.equal(drop("", { files: [{}] }), true);
  assert.deepEqual(told, [
    { external: true, len: 11, lines: 2 },
    { external: true, len: 0, lines: 1 },
  ]);
});
