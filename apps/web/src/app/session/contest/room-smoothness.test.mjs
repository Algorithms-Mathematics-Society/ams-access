// What keeps the contest room quick and the editor true, read from its source and run in pieces.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { history, undo, undoDepth } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { roomSource } from "./room-source.mjs";
import { defaultStarterFor } from "./components/language.ts";
import { starterTexts } from "./settled-drafts.ts";

const parse = (name, text) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const read = (name) =>
  parse(name, readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n"));
const all = (root, match, found = []) => {
  if (match(root)) found.push(root);
  ts.forEachChild(root, (node) => void all(node, match, found));
  return found;
};
const js = (text) =>
  ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const named = (file, name) => {
  const [found] = all(
    file,
    (n) =>
      (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name?.getText(file) === name
  );
  assert.ok(found, `${name} must exist`);
  return found;
};
/** Runs `code` with `scope`; any other name it uses is a harmless stand-in. */
const run = (code, scope) => {
  const nothing = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : nothing),
    apply: () => nothing,
  });
  const names = new Proxy(scope, {
    has: (t, k) => k !== "__scope" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : nothing),
  });
  return new Function("__scope", `with (__scope) { ${code} }`)(names);
};
const client = parse("room.tsx", roomSource());
const problem = read("./components/ProblemPane.tsx");

test("the statement's html object is the same until the statement changes", () => {
  const [html] = all(
    problem,
    (n) => ts.isJsxAttribute(n) && n.name.getText(problem) === "dangerouslySetInnerHTML"
  );
  const value = html.initializer.expression;
  assert.ok(ts.isIdentifier(value), "not an object literal: React sets innerHTML again for one");
  assert.match(
    named(problem, value.text).getText(problem),
    /useMemo\(\(\) => \(\{ __html: problemBodyHtml \}\), \[problemBodyHtml\]\)/
  );
});

test("Copy says so on the button itself, and the sample may be pasted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class HTMLElement {}
  const button = Object.assign(new HTMLElement(), {
    textContent: "Copy",
    nextElementSibling: { textContent: "3\n1 2 3\n" },
    closest: () => button,
  });
  const allowed = [];
  const written = [];
  let refuses = false;
  const writeText = async (text) => {
    if (refuses) throw new DOMException("not allowed", "NotAllowedError");
    written.push(text);
  };
  const click = run(
    `${js(`const click = ${named(client, "handleProblemBodyClick").initializer.arguments[0].getText(client)}`)}; return click;`,
    {
      HTMLElement,
      navigator: { clipboard: { writeText } },
      registerAllowedClipboard: (text) => allowed.push(text),
      window: { setTimeout: (...args) => setTimeout(...args) },
    }
  );
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  click({ target: button });
  await settled();
  assert.equal(button.textContent, "Copied");
  assert.deepEqual([allowed, written], [["3\n1 2 3"], ["3\n1 2 3"]]);
  t.mock.timers.tick(1400);
  assert.equal(button.textContent, "Copy");
  refuses = true;
  click({ target: button });
  await settled();
  assert.equal(button.textContent, "Copy", "nothing was copied");
});

test("a problem whose images are on their way says so, and draws them when they come", () => {
  const [pane] = all(
    client,
    (n) => ts.isJsxSelfClosingElement(n) && n.tagName.getText(client) === "ProblemPane"
  );
  assert.match(pane.getText(client), /imagesPending=\{imagesPending\.includes\(currentQId\)\}/);
  assert.match(problem.text, /\{imagesPending && \(\s*<Text type="supporting" role="status">/);
  const html = named(client, "problemBodyHtml").getText(client);
  assert.match(html, /assets: problemImages \?\? \[\]/);
  assert.match(html, /problemImages,?\s*\]\s*\)$/, "a new image draws the statement again");
});

test("finished statements are remembered for one paper only", () => {
  const memory = named(client, "statementHtml");
  assert.match(memory.getText(client), /useMemo\(\s*\(\) => createStatementMemory\(\)/);
  const [, deps] = memory.initializer.arguments;
  assert.equal(deps.getText(client), "[questions]", "a new paper or none starts empty");
  // Nothing goes to the page past the memory, which only holds sanitised text.
  const body = named(client, "problemBodyHtml").getText(client);
  assert.match(body, /=>\s*statementHtml\(/);
  assert.doesNotMatch(client.text, /\b(parseDescription|enhanceSampleBlocks)\(/);
});

const room = named(client, "ContestPageClient");
const declaredInRoom = (name) =>
  room.body.statements
    .flatMap((statement) =>
      ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [statement]
    )
    .find((one) => one.name && ts.isIdentifier(one.name) && one.name.text === name);
/** Whether an expression gives a new function or object at each render. */
const isNew = (value) => {
  if (!value) return false;
  if (ts.isParenthesizedExpression(value)) return isNew(value.expression);
  if (ts.isConditionalExpression(value)) return isNew(value.whenTrue) || isNew(value.whenFalse);
  if (ts.isBinaryExpression(value) && value.operatorToken.getText(client) === "??")
    return isNew(value.left) || isNew(value.right);
  if (ts.isIdentifier(value)) {
    const from = declaredInRoom(value.text);
    return Boolean(from) && (ts.isFunctionDeclaration(from) || isNew(from.initializer));
  }
  return (
    ts.isArrowFunction(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    ts.isJsxFragment(value) ||
    ts.isJsxElement(value) ||
    (ts.isCallExpression(value) &&
      /\.map$|^deriveSaveIndicator$/.test(value.expression.getText(client)))
  );
};
/** Names of the properties that are a new function or object at each render. */
const madeDuringRender = (name) => {
  const [tag] = all(
    client,
    (n) => ts.isJsxSelfClosingElement(n) && n.tagName.getText(client) === name
  );
  assert.ok(tag, `${name} must be on screen`);
  return tag.attributes.properties
    .filter(ts.isJsxAttribute)
    .filter((prop) => isNew(prop.initializer?.expression))
    .map((prop) => prop.name.getText(client));
};

test("a key does not draw the problem list: it is handed nothing new", () => {
  assert.deepEqual(madeDuringRender("QuestionRail"), []);
  // In a team round this is an object too, so it must be kept between renders.
  assert.match(named(client, "teamPartLabels").getText(client), /= useMemo\(/);
});

for (const name of ["TopBar", "TerminalPanel", "CameraTile", "FooterTrustStrip"])
  test(`a key does not draw ${name}: it is handed nothing new`, () => {
    assert.equal(named(client, name).initializer?.getText(client), `memo(${name}View)`);
    assert.deepEqual(madeDuringRender(name), []);
  });

test("a panel that is not drawn again still runs the newest function", () => {
  const refs = [];
  let at = 0;
  const kept = () => (refs[at++] ??= {});
  const scope = {
    useRef: (value) => ((slot) => (slot.ref ??= { current: value }))(kept()),
    useCallback: (made) => ((slot) => (slot.made ??= made))(kept()),
  };
  const use = run(
    `${js(named(client, "useStableCallback").getText(client))}; return useStableCallback;`,
    scope
  );
  const draw = (handler) => ((at = 0), use(handler));
  const first = draw((x) => `old ${x}`);
  const second = draw((x) => `new ${x}`);
  assert.equal(first, second);
  assert.equal(first(1), "new 1");
});

test("the run views follow each value they show", () => {
  // Read as text: a value that is missing here would be shown as it was before.
  const [, deps] = named(client, "runViews").initializer.arguments;
  assert.equal(
    deps.getText(client).replace(/\s+/g, " ").replace("[ ", "[").replace(", ]", "]"),
    "[runSlices, testResults, sampleSourceChanged, customSourceChanged, runSources, runQuestionKey]"
  );
  const reads = (name) =>
    [
      ...js(`const ${named(client, name).getText(client)}`).matchAll(/\b(\w+)\[|\bslice\.(\w+)/g),
    ].map(([, map, field]) => map ?? `slice.${field}`);
  assert.deepEqual([...new Set(reads("testsFor"))].sort(), [
    "slice.attemptId",
    "slice.result",
    "testResults",
  ]);
  assert.deepEqual([...new Set(reads("runStatusFor"))].sort(), [
    "VERDICT_BG",
    "VERDICT_BORDER",
    "VERDICT_COLORS",
    "runStatusLabelMap",
    "slice.error",
    "slice.errorLabel",
    "slice.result",
    "slice.timedOut",
  ]);
});

const pane = read("./editor-pane.tsx");

test("a blocked paste names the problem on screen, not the one the room opened on", () => {
  const told = [];
  let onScreen = "A";
  let handlers;
  const make = run(
    `${js(named(pane, "createEditorExtensions").getText(pane))}; return createEditorExtensions;`,
    {
      EditorView: new Proxy(
        {},
        {
          get: (_t, k) =>
            k === "domEventHandlers" ? (given) => (handlers = given) : { of: () => [] },
        }
      ),
      isAllowedClipboard: () => false,
      reportBlockedPaste: (facts) => told.push(facts),
    }
  );
  make(
    () => {},
    "ams-terminal",
    "C++23",
    () => {},
    { problemId: () => onScreen }
  );
  const paste = () =>
    handlers.paste({ clipboardData: { getData: () => "x" }, preventDefault() {} }, {});
  paste();
  onScreen = "B";
  paste();
  assert.deepEqual(
    told.map((facts) => facts.problem_id),
    ["A", "B"]
  );
  assert.match(pane.text, /\{ problemId: \(\) => problemIdRef\.current \}/);
});

/** The effect that makes the editor, with a view that draws nothing. */
function editor() {
  const [effect] = all(
    pane,
    (n) =>
      ts.isCallExpression(n) &&
      n.expression.getText(pane) === "useEffect" &&
      n.arguments[1]?.getText(pane) === "[activeQ, activeTab, extensions]"
  );
  assert.ok(effect);
  const body = js(`make = ${effect.arguments[0].getText(pane)}`).replace(/;\s*$/, "");
  const closed = [];
  class View {
    constructor({ state, scrollTo }) {
      Object.assign(this, { state, scrollTo });
      room.view = this;
    }
    dispatch = (...specs) => {
      this.state = (specs[0].state ? specs[0] : this.state.update(...specs)).state;
    };
    scrollSnapshot() {
      return `place in ${this.state.doc.toString()}`;
    }
    destroy() {
      closed.push(this);
    }
  }
  const scope = {
    containerRef: { current: {} },
    EditorView: View,
    EditorState,
    extensions: [history()],
    viewRef: {},
    documentTextRef: {},
    keptStatesRef: { current: new Map() },
    selectedLanguageRef: { current: "C++23" },
    languageCompartment: { reconfigure: () => [] },
    showPasteNoticeRef: { current() {} },
    closeCompletion: (view) => (room.closedLists.push(view), false),
    setEditorEscapeFocused() {},
    make: null,
    activeTab: "main.cpp",
  };
  const room = {
    view: null,
    closedLists: [],
    leave: () => {},
    show(problemId, activeQ, currentCode) {
      room.leave();
      Object.assign(scope, { problemId, activeQ, currentCode, fileId: `${problemId}:main` });
      run(body, scope);
      room.leave = scope.make();
    },
    type(text) {
      const at = room.view.state.doc.length;
      room.view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at + text.length },
        userEvent: "input.type",
      });
    },
    text: () => room.view.state.doc.toString(),
    undo: () => undo(room.view),
  };
  return room;
}

test("coming back to a problem brings its undo history, cursor and place", () => {
  const room = editor();
  room.show("A", 0, "int x;");
  room.type("y");
  room.show("B", 1, "other");
  assert.equal(undoDepth(room.view.state), 0, "undo never reaches into another problem");
  room.show("A", 0, "int x;y");
  assert.equal(room.view.state.selection.main.head, 7);
  assert.equal(room.view.scrollTo, "place in int x;y");
  assert.equal(room.undo(), true);
  assert.equal(room.text(), "int x;");
  assert.equal(room.closedLists.length, 2, "an open list of suggestions stays behind");
});

test("code that changed elsewhere opens fresh: no old text, and no undo behind it", () => {
  const room = editor();
  room.show("A", 0, "first");
  room.type(" second");
  // A restored draft, a corrected paper, code from another computer.
  for (const now of ["restored", "first", ""]) {
    room.show("B", 1, "other");
    room.show("A", 0, now);
    assert.equal(room.text(), now);
    assert.equal(undoDepth(room.view.state), 0);
    assert.equal(room.view.scrollTo, undefined);
    assert.equal(room.undo(), false);
    assert.equal(room.text(), now);
  }
});

test("an editor state that is used again gets the present theme, font, lock and language", () => {
  const deps = all(
    pane,
    (n) => ts.isCallExpression(n) && n.expression.getText(pane) === "useEffect"
  ).filter((n) => /Compartment\.reconfigure/.test(n.arguments[0].getText(pane)));
  const of = (compartment) =>
    deps
      .filter((n) => n.arguments[0].getText(pane).includes(`${compartment}.reconfigure`))
      .map((n) => n.arguments[1].getText(pane));
  for (const compartment of [
    "editorThemeCompartment",
    "preferencesCompartment",
    "editableCompartment",
  ])
    assert.match(of(compartment)[0], /activeQ, activeTab\]$/, compartment);
  assert.ok(of("languageCompartment").includes("[activeQ, activeTab, extensions]"));
});

/** The room's own reader of the server's drafts, on the real limits. */
const draftReader = async (listDrafts) => {
  const { answerWithin } = await import("./draft-sync.ts");
  return run(`${js(named(client, "readServerDrafts").getText(client))}; return readServerDrafts;`, {
    listDrafts,
    answerWithin,
    isFirstEntry: () => true,
    patiently: (read) => read(),
    readAnswerBuffer: () => null,
    localStorage: {},
    setEarlierCodeUnread() {},
    DRAFT_LIST_WAIT_MS: 30,
    DRAFT_LIST_WAIT_SPARE_MS: 30,
  });
};

test("a drafts list read beside the paper is used, and read again only when it failed", async () => {
  let asked = 0;
  const read = await draftReader(async () => (asked++, ["again"]));
  const from = (early) => read({ uid: "s" }, [], () => true, early);
  assert.deepEqual(await from(Promise.resolve(["early"])), ["early"]);
  assert.deepEqual(await from(Promise.resolve([])), [], "an empty list is an answer");
  assert.equal(asked, 0);
  assert.deepEqual(await from(Promise.resolve(null)), ["again"]);
  assert.equal(asked, 1);
  assert.deepEqual(await from(undefined), ["again"], "a correction has no early read");
});

test("a drafts list that does not come in time is no answer, never an empty list", async () => {
  const read = await draftReader(() => new Promise(() => {}));
  const never = new Promise(() => {});
  assert.equal(await read({ uid: "s" }, [], () => true, never), null);
  assert.equal(await read({ uid: "s" }, [], () => true, Promise.resolve(null)), null);
});

test("the drafts list is asked for before the paper is awaited, and cannot fail the load", () => {
  const early = client.text.indexOf("const earlyDrafts =");
  const paper = client.text.indexOf("await loadWholePaper(");
  assert.ok(early > 0 && early < paper);
  assert.match(
    client.text.slice(early, paper),
    /!paperShown && live\.phase === "running" \? listDrafts\(live\.uid\)\.catch\(\(\) => null\) : null;/
  );
  assert.match(client.text, /if \(serverDrafts\) draftSync\.listRead = true;/);
});

const isUntouched = run(
  js(`${named(client, "isUntouched").getText(client)}; return isUntouched;`),
  { opensWith: new WeakMap(), starterTexts, indentStarter: (text) => text.replace(/^ +/gm, "    ") }
);
/** The words of the problem list, as the room makes them from its states. */
const statusOf = (states) => {
  const text = (name) => named(client, name).getText(client);
  const make = named(client, "questionStatusMap").initializer.arguments[0].getText(client);
  const code = `const ${text("isWritten")}; const ${text("openEdited")}; return (${make})();`;
  const currentQuestion = states.questions.find(({ id }) => id === states.currentQId);
  return run(js(code), { isUntouched, currentQuestion, ...states });
};

test("the list says Not saved for code this device does not hold, and only for that", () => {
  const words = (over) => {
    const map = statusOf({
      questions: [{ id: "A" }, { id: "B" }],
      currentQId: "A",
      submissionsByQuestion: {},
      savedAnswers: {},
      unsavedOnDevice: [],
      hasUnsavedChanges: false,
      ...over,
    });
    return [map.A.label, map.B.label];
  };
  assert.deepEqual(words({}), ["Not started", "Not started"]);
  assert.deepEqual(words({ hasUnsavedChanges: true }), ["Saved", "Not started"]);
  assert.deepEqual(words({ hasUnsavedChanges: true, unsavedOnDevice: ["A"] }), [
    "Not saved",
    "Not started",
  ]);
  assert.deepEqual(words({ savedAnswers: { A: {}, B: {} }, unsavedOnDevice: ["B"] }), [
    "Saved",
    "Not saved",
  ]);
  // Also over a verdict: the newest code is not in that submission.
  const submissionsByQuestion = { A: [{ status: "AC" }], B: [{ status: "QUEUED" }] };
  assert.deepEqual(words({ submissionsByQuestion }), ["Accepted submission", "Attempted"]);
  assert.deepEqual(words({ submissionsByQuestion, unsavedOnDevice: ["A", "B"] }), [
    "Not saved",
    "Not saved",
  ]);
});

test("a problem that was only opened is not Saved: not while it is open, nor after leaving it", () => {
  // What the room shows of S: the organiser's own starter, indented on the way in.
  const tidy = "int solve() {\n    return 0;\n}";
  const visit = js(named(client, "switchQuestion").getText(client));
  const room = {
    questions: [
      { id: "A" },
      { id: "B" },
      { id: "M", multi_file_enabled: true },
      { id: "S", starter_code: "int solve() {\n  return 0;\n}" },
    ],
    activeQ: 0,
    sessionId: "s1",
    editorLocked: false,
    submissionsByQuestion: {},
    unsavedOnDevice: [],
    hasUnsavedChanges: false,
    savedAnswers: {},
    // What the editor shows, which leaving a problem writes down as it is.
    code: { A: defaultStarterFor("C++23"), B: defaultStarterFor("C++23"), M: "", S: tidy },
    setActiveQ: (index) => (room.activeQ = index),
    setHasUnsavedChanges: (value) => (room.hasUnsavedChanges = value),
    handleSave: () => {
      const { id } = room.questions[room.activeQ];
      room.savedAnswers = { ...room.savedAnswers, [id]: { content: room.code[id] } };
      room.hasUnsavedChanges = false;
    },
    loadQuestion: () => {},
  };
  const words = () => {
    const currentQId = room.questions[room.activeQ].id;
    const status = statusOf({ ...room, currentQId });
    return room.questions.map((question) => status[question.id].label).join(", ");
  };
  const open = (index) => run(`${visit}; switchQuestion(${index});`, room);
  const type = (id, text) => {
    room.code[id] = text;
    room.hasUnsavedChanges = true;
  };
  open(1);
  assert.equal(words(), "Not started, Not started, Not started, Not started");
  type("B", "int main() {}");
  assert.equal(words(), "Not started, Saved, Not started, Not started");
  open(0);
  assert.equal(words(), "Not started, Saved, Not started, Not started");
  // A device that stores nothing: the warning is A's, and says nothing of B.
  const keep = room.handleSave;
  room.handleSave = () => {};
  type("A", "int a;");
  room.unsavedOnDevice = ["A"];
  open(1);
  room.savedAnswers = {};
  assert.equal(words(), "Not saved, Not started, Not started, Not started");
  // Several files: only the open one is known here, so nothing is claimed about the others.
  room.savedAnswers = { M: { content: "" } };
  assert.equal(words(), "Not saved, Not started, Saved, Not started");
  room.savedAnswers = {};
  room.unsavedOnDevice = [];
  room.handleSave = keep;
  room.code.A = room.code.B = defaultStarterFor("C++23");
  open(3);
  open(0);
  assert.equal(words(), "Not started, Not started, Not started, Not started");
  open(3);
  type("S", tidy.replace("0", "1"));
  open(0);
  assert.equal(words(), "Not started, Not started, Not started, Saved");
});

test("the first key draws the problem list only when it changes the word", () => {
  const inputs = named(client, "questionStatusMap").initializer.arguments[1].getText(client);
  const openEdited = named(client, "openEdited").getText(client);
  const isWritten = named(client, "isWritten").getText(client);
  const given = (content, hasUnsavedChanges) => {
    const scope = {
      ...{ questions, savedAnswers: saved(content), submissionsByQuestion, unsavedOnDevice },
      ...{ currentQId: "A", currentQuestion: questions[0], hasUnsavedChanges, isUntouched },
    };
    return run(js(`const ${isWritten}; const ${openEdited}; return ${inputs};`), scope);
  };
  const questions = [{ id: "A" }];
  const [submissionsByQuestion, unsavedOnDevice] = [{}, []];
  const answers = new Map();
  const saved = (content) =>
    answers.get(content) ?? answers.set(content, { A: { content } }).get(content);
  const same = (one, two) =>
    one.length === two.length && one.every((value, i) => Object.is(value, two[i]));
  const mine = "int main() { return 42; }";
  assert.ok(same(given(mine, false), given(mine, true)), "it says Saved before and after the key");
  const opening = defaultStarterFor("C++23");
  assert.ok(!same(given(opening, false), given(opening, true)), "from Not started to Saved");
});
