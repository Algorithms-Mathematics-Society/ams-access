import { roomSource } from "./room-source.mjs";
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
import { finishReceiptView, requestFinish } from "./contest-confidence.ts";
import { formatSource } from "./format-code.ts";
import { DRAFT_BACKUP_MS, createLastSave } from "./draft-workspace.ts";
import * as draftWorkspace from "./draft-workspace.ts";
import * as settled from "./settled-drafts.ts";
import { isCompilationUnit } from "./source-workspace.ts";
import * as language from "./components/language.ts";
import { hasOwnUnsentWork } from "../../../lib/participant-exit.ts";
import { DraftSync } from "./draft-sync.ts";

const { clearSettledDrafts, isStarterCopy, finalDraftText } = settled;
const source = roomSource();
const ast = ts.createSourceFile("client.tsx", source, ts.ScriptTarget.Latest, true, 4);
const lifted = {};
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name) lifted[node.name.text] ??= node.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const room = ts.transpileModule(
  [
    "loadQuestionWithAnswers",
    "loadQuestion",
    "switchQuestion",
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
    "editorDraft",
    "indentStarter",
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
const SUBMITTED = { ok: true, json: async () => ({ status: "submitted", resume_count: 0 }) };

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
    ...settled,
    createLastSave,
    lastDraftSaveRef: { current: async () => {} },
    screenDraftRef: { current: () => null },
    draftSync: Object.assign(new DraftSync(), { listRead: true }),
    resumeCountRef: { current: 0 },
    sessionStartedAtRef: { current: null },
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
    storedByKeyRef: { current: null },
    forgetCases: () => (s.casesForgotten = true),
    heldDraftsRef: { current: new Set() },
    settledDraftsRef: { current: new Set() },
    exitInFlightRef: { current: false },
    leavingWorkspaceRef: { current: false },
    submitInFlightRef: { current: false },
  };
  for (const match of room.matchAll(/\b(set[A-Z]\w+)\(/g)) s[match[1]] ??= () => {};
  s.setFinalDraftNote = (note) => (s.note = note);
  s.setSubmitWarning = (warning) => (s.warning = warning);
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
  r.s.draftSync.server.A = "cpp\nint main() { return 1; }";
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

test("a finish that is settled closes the question whether to leave, another one does not", async () => {
  for (const [status, settled] of [
    ["submitted", true],
    ["abandoned", true],
    ["terminated", true],
    ["active", false],
  ]) {
    const r = open([question("A")], {
      answer: async () => ({ ok: settled, json: async () => ({ status, resume_count: 0 }) }),
    });
    let asked = true;
    r.s.setLeaveConfirm = (next) => (asked = next);
    await r.finish();
    assert.equal(asked, !settled, status);
    assert.equal(Boolean(r.s.casesForgotten), settled, "the own cases go with it");
  }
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

test("closed by the server or an invigilator: the same rule as a confirmed finish", async () => {
  for (const body of [{ status: "abandoned", phase: "ended" }, { status: "terminated" }]) {
    const r = open([question("A"), question("B")], {
      answer: async () => ({ ok: true, json: async () => ({ resume_count: 0, ...body }) }),
    });
    r.type("my work");
    r.s.draftSync.server.A = "cpp\nmy work";
    r.show(1);
    await r.finish();
    assert.equal(r.copy("A"), null, "the server holds it");
    assert.equal(r.copy("B"), null);
    assert.equal(r.asks(), false);
    // One character the server does not hold, and it stays.
    const s = open([question("A")], {
      answer: async () => ({ ok: true, json: async () => ({ resume_count: 0, ...body }) }),
    });
    s.type("my work!");
    s.s.draftSync.server.A = "cpp\nmy work";
    await s.finish();
    assert.equal(s.copy("A").files[0].content, "my work!");
    assert.equal(s.asks(), true);
  }
});

test("a session that went on elsewhere since the last reply keeps the copy", async () => {
  for (const status of ["submitted", "terminated"]) {
    const r = open([question("A")], {
      answer: async () => ({ ok: true, json: async () => ({ status, resume_count: 1 }) }),
    });
    r.type("my work");
    r.s.draftSync.server.A = "cpp\nmy work";
    await r.finish();
    assert.equal(r.asks(), true, status);
  }
});

test("a later save without an answer keeps the copy, even when its record could not be stored", async () => {
  const r = open([question("A")]);
  r.type("my work");
  r.s.draftSync.server.A = "cpp\nmy work";
  r.s.draftSync.serverRevisions.A = 3;
  r.s.draftSync.revisions.A = 4;
  await r.finish();
  assert.equal(r.asks(), true);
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
  r.s.draftSync.server.A = "cpp\nmy work";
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
    const { cleared } = clearSettledDrafts(
      r.store,
      "s1",
      r.s.questions,
      server,
      new Set(),
      (q, copy) => isStarterCopy(q, copy, (text) => text)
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
  r.s.draftSync.server.A = "cpp\nmy work";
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

// Two tabs of a single-file problem that became a multi-file one: the device
// copy has no entrypoint, so the server was only ever sent the active tab.
test("a multi-file problem whose copy has no entrypoint keeps its other tabs", () => {
  const store = makeStore();
  buffer.write(store, "s1", "A", {
    language: "cpp",
    files: [
      { id: "A:main", name: "A.cpp", content: "sent" },
      { id: "A:scratch", name: "notes.cpp", content: "never sent" },
    ],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 1,
  });
  const paper = [{ id: "A", multi_file_enabled: true }];
  const held = { A: draftWorkspace.bufferFingerprint(buffer.read(store, "s1", "A"), true) };
  assert.equal(held.A, "cpp\nsent");
  assert.deepEqual(clearSettledDrafts(store, "s1", paper, held, new Set()).cleared, []);
  assert.equal(buffer.read(store, "s1", "A").files[1].content, "never sent");
});

/** The room's backup effect, sharing the room's state. */
function withBackup(r, saveDraft) {
  const from = source.indexOf(
    "  useEffect(() => {",
    source.indexOf("// Background backup of the device buffer")
  );
  const code = ts.transpileModule(
    source.slice(from, source.indexOf("  // Flush the moment", from)),
    {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }
  ).outputText;
  class ProctorApiError extends Error {
    constructor(status) {
      super();
      this.status = status;
    }
  }
  Object.assign(r.s, {
    ...draftWorkspace,
    DRAFT_BACKUP_MS,
    ProctorApiError,
    saveDraft,
    draftBackupFlightRef: { current: false },
    MISSED_LIST_MS: 10_000,
    clearTimeout: () => {},
    mainFileName: () => "main.cpp",
    offerKeptDraft: () => {},
    draftBackupPassRef: { current: Promise.resolve() },
    readAnswerBuffer: buffer.read,
    useEffect: (effect) => void effect(),
    repeatInSlot: (_session, _period, tick) => {
      r.tick = tick;
      return () => {};
    },
  });
  r.s.editorDraft = (id) => r.call("editorDraft", id);
  new Function("s", `with (s) { ${code} }`)(r.s);
  return ProctorApiError;
}

test("the last edits reach the server before the finish, and only then leave the device", async () => {
  const log = [];
  const r = open([question("A"), question("B")], {
    answer: async () => (log.push("finish"), SUBMITTED),
  });
  withBackup(r, async (_session, label, draft) => {
    log.push(`${label} ${draft.source}`);
    return {
      source: draft.source,
      language: draft.language,
      client_revision: draft.clientRevision,
    };
  });
  r.type("a, just typed");
  r.show(1);
  r.type("b, just typed");
  await r.finish();
  assert.deepEqual(log, ["A a, just typed", "B b, just typed", "finish"]);
  assert.equal(r.asks(), false);
  assert.match(r.s.note, /problems A, B is saved on the server/);
});

test("a last save that fails or never answers neither stops the finish nor loses the copy", async () => {
  const failing = (status) => (ApiError) => Promise.reject(new (ApiError())(status));
  for (const [name, save] of [
    ...[0, 401, 409, 413, 429, 500, 503].map((status) => [status, failing(status)]),
    ["no answer", () => new Promise(() => {})],
  ]) {
    let finishes = 0;
    const r = open([question("A")], { answer: async () => (finishes++, SUBMITTED) });
    const ApiError = withBackup(r, () => save(() => ApiError));
    r.s.createLastSave = (work) => createLastSave(work, 30);
    r.type("my work");
    await r.finish();
    assert.equal(finishes, 1, String(name));
    assert.equal(r.copy("A").files[0].content, "my work", String(name));
    assert.equal(r.asks(), true);
    assert.match(r.s.note, /problem A is kept on this device/);
  }
});

test("the last save waits for the one already running, so two never cross", async () => {
  const puts = [];
  const r = open([question("A")]);
  withBackup(
    r,
    (_session, _label, draft) =>
      new Promise((resolve) =>
        puts.push({
          draft,
          answer: () =>
            resolve({
              source: draft.source,
              language: draft.language,
              client_revision: draft.clientRevision,
            }),
        })
      )
  );
  r.type("first");
  r.tick();
  await new Promise(setImmediate);
  r.type("second");
  const finishing = r.finish();
  await new Promise(setImmediate);
  assert.deepEqual(
    puts.map((put) => put.draft.source),
    ["first"]
  );
  puts[0].answer();
  await new Promise(setImmediate);
  assert.deepEqual(
    puts.map((put) => put.draft.source),
    ["first", "second"]
  );
  assert.ok(puts[1].draft.clientRevision > puts[0].draft.clientRevision);
  puts[1].answer();
  await finishing;
  assert.equal(r.asks(), false);
});

test("the time for the last save is one limit for all attempts of a finish", async () => {
  let clock = 0;
  let saves = 0;
  const last = createLastSave(
    async () => {
      saves++;
      clock += 3_000;
    },
    4_000,
    () => clock
  );
  await last();
  await last();
  await last();
  assert.equal(saves, 2);
  // A save that throws at once is no reason to stop either.
  await createLastSave(() => {
    throw new Error("storage");
  })();
});

test("the receipt says where the code is", async () => {
  const text = (drafts) => finalDraftText({ onServer: [], onDevice: [], unsaved: [], ...drafts });
  assert.match(text({}), /No unsent draft .* is left on this device/);
  assert.equal(text({ unsaved: ["A"] }), null, "the warning says it");
  const both = text({ onServer: ["A"], onDevice: ["B"] });
  assert.match(both, /problem A is saved on the server/);
  assert.match(both, /problem B is kept on this device/);
  // Storage full: the server has the editor's code, so there is no warning.
  for (const [server, warned] of [
    ["cpp\nonly in the editor", false],
    ["cpp\nolder", true],
  ]) {
    const r = open([question("A")]);
    r.store.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    r.type("only in the editor");
    r.s.screenDraftRef.current = () => ({
      workspace: {
        language: "cpp",
        files: [{ id: "A:main", name: "A.cpp", content: "only in the editor" }],
        activeFileId: "A:main",
      },
    });
    r.s.draftSync.server.A = server;
    r.s.warning = null;
    await r.finish();
    assert.equal(Boolean(r.s.warning), warned);
    if (!warned) assert.match(r.s.note, /problem A is saved on the server/);
  }
});

test("an answer that does not say who last held the session keeps the copy", async () => {
  const r = open([question("A")], {
    answer: async () => ({ ok: true, json: async () => ({ status: "submitted" }) }),
  });
  r.type("my work");
  r.s.draftSync.server.A = "cpp\nmy work";
  await r.finish();
  assert.equal(r.copy("A").files[0].content, "my work");
  assert.equal(r.asks(), true);
});

test("the language on the screen, in the draft and in the submission is one", () => {
  const languages = ["cpp17", "cpp20", "python3"].map((id) => ({ id, name: id }));
  const cp = { starter_code: null, judge_engine: "cp", cp: { languages } };
  for (const extra of [cp, {}]) {
    const r = open([question("A", extra), question("B", extra)]);
    // A handler sees the answers of the last drawing, not what it has just set.
    r.s.savedAnswers = {};
    let drawn = r.s.savedAnswers;
    r.s.setSavedAnswers = (next) => (drawn = next(drawn));
    r.s.setActiveQ = (index) => (r.s.activeQ = index);
    const press = (index) => {
      r.call("switchQuestion", index);
      r.s.savedAnswers = drawn;
      r.render();
    };
    const all = (label, id) => {
      assert.equal(r.s.selectedLanguage, label, "on the screen");
      assert.equal(r.copy("A").language, id, "on this device");
      const { language, source } = r.call("activeDraftSnapshot");
      assert.deepEqual([language, source], [id, "print(1)"], "what Submit and Run send");
    };
    r.type("print(1)");
    r.language("C++17");
    press(1);
    press(0);
    all("C++17", "cpp17");
    r.language("Python3");
    const files = r.s.questionFiles;
    // A press on the problem that is open already, as from the list or the Finish review.
    press(0);
    all("Python3", "python3");
    assert.equal(r.s.questionFiles, files, "the editor keeps its text and its undo");
    // Another problem in another language, and back, with no key in between.
    press(1);
    r.language("C++20");
    press(0);
    all("Python3", "python3");
    // The app starts again: what is on the device decides.
    const again = draftWorkspace.restoreDraftWorkspace("A", "main.py", r.copy("A"), null);
    r.s.savedAnswers = {};
    r.s.selectedLanguage = "C++23";
    const answers = { A: { language: again.language, content: again.files[0].content } };
    r.call("loadQuestionWithAnswers", r.s.questions[0], answers, "C++23");
    r.render();
    all("Python3", "python3");
  }
});
