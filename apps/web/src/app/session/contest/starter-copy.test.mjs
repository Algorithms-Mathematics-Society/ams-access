// F9: opening a problem stores its starter on the device, and after a normal
// finish that copy made Sign out ask "Discard unsubmitted work?". These tests
// run the room's own code: the opening of a problem, the save, the finish, and
// Home's question.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { cpp } from "@codemirror/lang-cpp";
import { python } from "@codemirror/lang-python";
import * as buffer from "./answer-buffer.ts";
import { clearSettledDrafts } from "./draft-workspace.ts";
import { finishReceiptView, requestFinish } from "./contest-confidence.ts";
import { formatSource } from "./format-code.ts";
import { isStarterCopy } from "./starter-copy.ts";
import { isCompilationUnit } from "./source-workspace.ts";
import * as language from "./components/language.ts";
import { hasOwnUnsentWork } from "../../../lib/participant-exit.ts";

const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("client.tsx", source, ts.ScriptTarget.Latest, true, 4);
const lifted = {};
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name) lifted[node.name.text] ??= node.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const room = ts.transpileModule(
  [
    "loadQuestionWithAnswers",
    "handleLanguageChange",
    "handleCodeChange",
    "handleResetCode",
    "activeDraftSnapshot",
    "writeLocalAnswerBuffer",
    "markUnsavedOnDevice",
    "doSave",
    "handleSave",
    "handleContestExpiry",
    "handleSubmitConfirmed",
  ]
    .map((name) => {
      assert.ok(lifted[name], `${name} must remain a contest handler`);
      return lifted[name];
    })
    .join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

// The grammar half of editor-pane.tsx resolveLanguageBundle.
const resolveLanguageBundle = (name) =>
  name === "Python3" || name === "PyPy3" ? [python()] : [cpp()];

const OWNER = "candidate-a";
function makeStore() {
  const store = Object.create(null);
  Object.defineProperties(store, {
    getItem: { value: (key) => store[key] ?? null, writable: true },
    setItem: { value: (key, value) => void (store[key] = String(value)), writable: true },
    removeItem: { value: (key) => void delete store[key], writable: true },
  });
  return store;
}

const CUSTOM = "int solve(int n) {\n  // your code\n  return 0;\n}\n";
const question = (id, extra = {}) => ({
  id,
  title: `${id}. Problem`,
  order_index: 0,
  starter_code: CUSTOM,
  ...extra,
});
const SUBMITTED = { ok: true, json: async () => ({ status: "submitted" }) };

/** The room with React state as plain fields; `render` is one commit. */
function open(
  questions,
  { store = makeStore(), sessionId = "s1", answer = async () => SUBMITTED } = {}
) {
  store.setItem(`ams_session_owner:${sessionId}`, OWNER);
  const s = {
    ...language,
    ...buffer,
    questions,
    activeQ: 0,
    sessionId,
    selectedLanguage: "C++23",
    questionFiles: {},
    questionActiveFile: {},
    questionEntrypoints: {},
    editorFiles: [],
    activeFileId: "",
    editorLocked: false,
    teamPartReadOnly: false,
    bellRung: false,
    localStorage: store,
    writeAnswerBuffer: buffer.write,
    formatSource,
    resolveLanguageBundle,
    isCompilationUnit,
    isStarterCopy,
    clearSettledDrafts,
    finishReceiptView,
    requestFinish,
    API_URL: "https://fixture.invalid",
    authHeaders: () => ({}),
    withTimeout: (promise) => promise,
    postJsonKeepalive: () => answer(),
    setTimeout: (callback) => callback(),
    window: {},
    stopNativeRecording() {},
    runExitTeardown: async () => {},
    latestActiveDraftRef: { current: null },
    unsavedOnDeviceRef: { current: [] },
    heldDraftsRef: { current: new Set() },
    settledDraftsRef: { current: new Set() },
    draftRevisionsRef: { current: {} },
    serverDraftRef: { current: {} },
    exitInFlightRef: { current: false },
    leavingWorkspaceRef: { current: false },
    submitInFlightRef: { current: false },
  };
  for (const match of room.matchAll(/\b(set[A-Z]\w+)\(/g)) s[match[1]] ??= () => {};
  for (const field of [
    "questionFiles",
    "questionActiveFile",
    "questionEntrypoints",
    "selectedLanguage",
  ])
    s[`set${field[0].toUpperCase()}${field.slice(1)}`] = (next) => {
      s[field] = typeof next === "function" ? next(s[field]) : next;
    };
  const call = (name, ...args) =>
    new Function("s", `with (s) { ${room}; return ${name}; }`)(s)(...args);
  const render = () => {
    const id = s.questions[s.activeQ].id;
    s.editorFiles = s.questionFiles[id];
    s.activeFileId = s.questionActiveFile[id];
    s.latestActiveDraftRef.current = null;
    call("writeLocalAnswerBuffer");
  };
  const show = (index) => {
    s.activeQ = index;
    call("loadQuestionWithAnswers", s.questions[index], {}, s.selectedLanguage);
    render();
  };
  show(0);
  return {
    s,
    store,
    call,
    render,
    show,
    type: (text) => (call("handleCodeChange", text), render()),
    language: (label) => (call("handleLanguageChange", label), render()),
    finish: () => call("handleSubmitConfirmed"),
    copy: (id) => buffer.read(store, sessionId, id),
    asks: () => hasOwnUnsentWork(store, OWNER),
  };
}

test("a problem opened and never edited is not work once the session is finished", async () => {
  const r = open([question("A"), question("B")]);
  r.type("int main() { return 1; }");
  r.s.serverDraftRef.current.A = "cpp\nint main() { return 1; }";
  r.show(1);
  assert.notEqual(r.copy("B").files[0].content, CUSTOM, "the room indents the starter");
  assert.equal(r.asks(), true);
  await r.finish();
  assert.equal(r.copy("A"), null, "the server holds it");
  assert.equal(r.copy("B"), null, "the starter");
  assert.equal(r.asks(), false);
});

test("every kind of starter is recognised, in every language it can be shown in", async () => {
  const files = [
    { path: "main.cpp", content: "int main(){}" },
    { path: "lib/x.h", content: "#pragma once" },
  ];
  const paper = [
    question("A", { starter_code: null }),
    question("B", { starter_code: "" }),
    question("C", { starter_code: "class S {\npublic:\nint f();\n};", judge_engine: "cxxprobe" }),
    question("D", { multi_file_enabled: true, starter_files: files }),
    question("E", { multi_file_enabled: true, starter_code: null }),
    question("F", { multi_file_enabled: true, entrypoint: "a/b.cpp" }),
  ];
  for (const label of ["C++23", "C++17", "Python3", "PyPy3", "Java21", "C", "Go"]) {
    const r = open([question("Z")]);
    r.s.questions = paper;
    r.s.selectedLanguage = label;
    paper.forEach((_, index) => r.show(index));
    assert.equal(r.copy("F").entrypoint, "a/b.cpp");
    await r.finish();
    for (const { id } of paper) assert.equal(r.copy(id), null, `${id} in ${label}`);
  }
});

test("one character, an emptied editor or a space at the end is work", async () => {
  for (const edit of [(t) => `${t}x`, (t) => `${t} `, () => "", (t) => t.replace("0", "1")]) {
    const r = open([question("A")]);
    r.type(edit(r.copy("A").files[0].content));
    await r.finish();
    assert.ok(r.copy("A"));
    assert.equal(r.asks(), true);
  }
});

test("edited back to the starter, by hand or with Reset, is the starter again", async () => {
  for (const back of [
    (r, starter) => r.type(starter),
    (r) => (r.call("handleResetCode"), r.render()),
  ]) {
    const r = open([question("A")]);
    const starter = r.copy("A").files[0].content;
    r.type("my work");
    back(r, starter);
    await r.finish();
    assert.equal(r.asks(), false);
  }
});

test("edited back while the edit is still on its way to the server: the question stays", async () => {
  const r = open([question("A")]);
  const starter = r.copy("A").files[0].content;
  r.type("my work");
  buffer.noteSend(r.store, "s1", "A", { revision: 1, fingerprint: "cpp\nmy work" });
  r.type(starter);
  await r.finish();
  assert.equal(r.asks(), true);
});

test("a finish while the starter itself is being backed up does not ask", async () => {
  const r = open([question("A")]);
  buffer.noteSend(r.store, "s1", "A", {
    revision: 1,
    fingerprint: `cpp\n${r.copy("A").files[0].content}`,
  });
  await r.finish();
  assert.equal(r.asks(), false);
});

test("a finish while a save of real work is on its way keeps the work", async () => {
  const r = open([question("A")]);
  r.type("my work");
  buffer.noteSend(r.store, "s1", "A", { revision: 1, fingerprint: "cpp\nmy work" });
  await r.finish();
  assert.equal(r.copy("A").files[0].content, "my work");
  assert.equal(r.asks(), true);
});

test("a language change alone is not work; an edit before or after it is", async () => {
  for (const starter_code of [null, CUSTOM]) {
    const r = open([question("A", { starter_code })]);
    r.language("Python3");
    r.language("Java21");
    await r.finish();
    assert.equal(r.asks(), false);
  }
  const before = open([question("A")]);
  before.type("my work");
  before.language("Python3");
  await before.finish();
  assert.equal(before.asks(), true);
  const after = open([question("A", { starter_code: null })]);
  after.language("Python3");
  after.type("print(1)");
  await after.finish();
  assert.equal(after.asks(), true);
});

test("a starter the organiser changed meanwhile is not recognised: the question stays", async () => {
  const r = open([question("A")]);
  r.s.questions = [question("A", { starter_code: "int solve(long n);\n" })];
  await r.finish();
  assert.ok(r.copy("A"));
  assert.equal(r.asks(), true);
});

test("a finish that failed removes nothing", async () => {
  for (const answer of [
    async () => {
      throw new Error("offline");
    },
    async () => ({ ok: false, json: async () => null }),
    async () => ({ ok: true, json: async () => ({ status: "active" }) }),
    async () => ({ ok: true, json: async () => ({ status: "abandoned", phase: "running" }) }),
  ]) {
    const r = open([question("A")], { answer });
    await r.finish();
    assert.ok(r.copy("A"));
  }
});

test("closed by the server or an invigilator: only the starter goes", async () => {
  for (const body of [{ status: "abandoned", phase: "ended" }, { status: "terminated" }]) {
    const r = open([question("A"), question("B")], {
      answer: async () => ({ ok: true, json: async () => body }),
    });
    r.type("my work");
    r.s.serverDraftRef.current.A = "cpp\nmy work";
    r.show(1);
    await r.finish();
    assert.equal(r.copy("A").files[0].content, "my work", "not a confirmed finish");
    assert.equal(r.copy("B"), null);
    assert.equal(r.asks(), true);
  }
});

test("only the finished session is touched", async () => {
  const store = makeStore();
  open([question("A")], { store, sessionId: "s0" });
  const r = open([question("A")], { store });
  await r.finish();
  assert.equal(r.copy("A"), null);
  assert.ok(buffer.read(store, "s0", "A"));
  assert.equal(r.asks(), true, "the other session was never finished");
});

test("another person on the same computer is not asked, and their finish leaves the work", async () => {
  const store = makeStore();
  const first = open([question("A")], { store, sessionId: "s0" });
  first.type("their work");
  const r = open([question("A")], { store });
  store.setItem("ams_session_owner:s1", "candidate-b");
  await r.finish();
  assert.equal(hasOwnUnsentWork(store, "candidate-b"), false);
  assert.equal(hasOwnUnsentWork(store, OWNER), true);
  assert.equal(buffer.read(store, "s0", "A").files[0].content, "their work");
});

test("an entry that cannot be read is kept, and asked about", async () => {
  for (const key of [buffer.bufferKey("s1", "B"), buffer.keptKey("s1", "B")])
    for (const broken of ['{"files":[{"content":"half of my wo', "", "{}", "[]", '{"files":[]}']) {
      const r = open([question("A"), question("B")]);
      r.store.setItem(key, broken);
      await r.finish();
      assert.equal(r.store.getItem(key), broken, `${key} ${broken}`);
      assert.equal(r.asks(), true);
    }
});

test("a store that stops answering costs neither the copy nor the finish", async () => {
  const r = open([question("A"), question("B")]);
  r.type("my work");
  r.s.serverDraftRef.current.A = "cpp\nmy work";
  const { getItem } = r.store;
  r.store.getItem = () => {
    throw new Error("SecurityError");
  };
  await r.finish();
  r.store.getItem = getItem;
  assert.equal(r.copy("A").files[0].content, "my work");
});

// The server's draft of a problem without files of its own is the active tab.
test("tabs the server never receives keep the copy", async () => {
  const r = open([question("A")]);
  const starter = r.copy("A").files[0];
  for (const [main, server] of [
    [starter, {}],
    [{ ...starter, content: "my work" }, { A: "cpp\nmy work" }],
  ]) {
    const files = [main, { id: "A:scratch", name: "notes.cpp", content: "my notes" }];
    buffer.write(r.store, "s1", "A", { ...r.copy("A"), files });
    const cleared = clearSettledDrafts(r.store, "s1", r.s.questions, server, new Set(), (q, copy) =>
      isStarterCopy(q, copy, (text) => text)
    );
    assert.deepEqual(cleared, []);
    assert.equal(r.copy("A").files[1].content, "my notes");
  }
});

test("multi-file: a file added, renamed, removed or edited, or another entrypoint, is work", () => {
  const starter_files = [
    { path: "main.cpp", content: "int main(){}" },
    { path: "b.cpp", content: "" },
  ];
  const q = question("A", { multi_file_enabled: true, starter_files });
  const copy = {
    language: "cpp",
    files: starter_files.map((f) => ({ id: f.path, name: f.path, content: f.content })),
    activeFileId: "b.cpp",
    entrypoint: "main.cpp",
    savedAtMs: 0,
    revision: 0,
  };
  const same = (value) => isStarterCopy(q, value, (text) => text);
  assert.equal(same(copy), true);
  const [a, b] = copy.files;
  for (const files of [
    [a],
    [a, b, { id: "c", name: "c.h", content: "" }],
    [a, { ...b, name: "c.cpp" }],
    [a, { ...b, content: "x" }],
    [b, a],
  ])
    assert.equal(same({ ...copy, files }), false);
  assert.equal(same({ ...copy, entrypoint: "b.cpp" }), false);
});

test("code of a Submit without an answer is kept findable", async () => {
  const pending = (source) =>
    JSON.stringify({ sessionId: "s1", problemLabel: "A", language: "cpp", source });
  for (const [record, asks] of [
    [pending("submitted, then reset"), true],
    ["{broken", true],
    ['{"acknowledged":true}', false],
  ]) {
    const r = open([question("A")]);
    r.store.setItem("ams_pending_submission:s1:A", record);
    await r.finish();
    assert.equal(r.asks(), asks, record);
  }
  // The same code the server holds as the draft: nothing is only here.
  const r = open([question("A")]);
  r.type("my work");
  r.s.serverDraftRef.current.A = "cpp\nmy work";
  r.store.setItem("ams_pending_submission:s1:A", pending("my work"));
  await r.finish();
  assert.equal(r.asks(), false);
});

test("the bell or a returning connection behind the receipt brings no copy back", async () => {
  const r = open([question("A"), question("B")]);
  r.type("newer than the server");
  r.show(1);
  await r.finish();
  r.call("handleContestExpiry");
  await r.call("handleSave");
  r.render();
  assert.equal(r.copy("B"), null);
  assert.equal(r.copy("A").files[0].content, "newer than the server");
});

test("a save that failed before the finish is still written when storage has room again", async () => {
  const r = open([question("A")]);
  const { setItem } = r.store;
  r.store.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  r.type("only in the editor");
  await r.finish();
  assert.ok(r.copy("A"), "the older copy is not taken for the work");
  r.store.setItem = setItem;
  await r.call("handleSave");
  assert.equal(r.copy("A").files[0].content, "only in the editor");
});
