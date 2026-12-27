import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { livePage } from "../../../../lib/live-component.mjs";
import { roomSource } from "../room-source.mjs";

// A question of the room is a native dialog: the browser puts it above everything, and
// the rest of the page takes no key and no click. An announcement, the end of the exam
// or a broken lock came up underneath, and closing the question then put the focus back
// into the room, behind the screen that has to be read.
const ROOM = "app/session/contest";
const code = (id, name) => ({ id, name, content: `// ${name}` });
const COPY = {
  language: "cpp17",
  files: [code("A:main", "main.cpp")],
  activeFileId: "A:main",
  savedAtMs: 5,
  revision: 3,
};
const FILES = [code("A:main", "main.cpp"), code("A:helper", "helper.cpp")];
const CASES = [
  { id: "c1", input: "3\n1 2 3", expected: null },
  { id: "c2", input: "7", expected: null },
];
const nothing = { result: null, error: null, timedOut: false, tests: null, status: null };

const SELECTION = { source: "run" };
const editor = (did) => ({
  sessionId: "s1",
  currentQId: "A",
  activeQ: 0,
  selectedLanguage: "C++23",
  editorFiles: FILES,
  activeFileId: "A:main",
  activeFile: FILES[0],
  multiFile: true,
  entrypoint: "main.cpp",
  submitButton: {},
  handleResetCode: () => did.push("reset"),
  onRemoveFile: (id) => did.push(id),
  onAddFile: (path) => void did.push(path),
});

/** Each question: how it comes up, and what a yes does. */
const QUESTIONS = [
  {
    title: "Discard this copy?",
    file: "KeptDraftNotice.tsx",
    lockedBy: "locked",
    ask: "Discard this copy",
    yes: "Discard copy",
    props: (did) => ({ copy: COPY, onRestore() {}, onDismiss: () => did.push("discarded") }),
  },
  {
    title: "Remove case 1?",
    file: "TerminalPanel.tsx",
    lockedBy: "readOnly",
    ask: "Remove case 1",
    yes: "Remove case",
    props: (did) => ({
      // The tab with the candidate's own cases.
      resultSelection: SELECTION,
      runMode: "custom",
      customCases: CASES,
      onCustomCasesChange: (next) => did.push(next(CASES).map(({ id }) => id)),
      runViews: { all: nothing, custom: nothing },
      submissionsList: [],
      testResults: {},
      runProgressSteps: [],
    }),
  },
  {
    title: "Delete main.cpp?",
    file: "EditorPanel.tsx",
    lockedBy: "readOnly",
    ask: "Delete main.cpp",
    yes: "Delete file",
    props: editor,
  },
  {
    title: "Reset code to template?",
    file: "EditorPanel.tsx",
    lockedBy: "readOnly",
    ask: "Reset code",
    yes: "Reset code",
    props: editor,
  },
  {
    title: "Add source file",
    file: "EditorPanel.tsx",
    lockedBy: "readOnly",
    ask: "Add source file",
    yes: "Add file",
    props: editor,
  },
];

/** The question's own part of the room, with the screen that comes over it. */
function room({ file, props }) {
  // CodeMirror needs a real page, and none of the questions is about it.
  const page = livePage({ "../editor-pane": { CONTEST_EDITOR_THEMES: [] } });
  const component = page.load(`${ROOM}/components/${file}`);
  const Part = component[file.replace(".tsx", "")];
  // As the room's screens do (`useFocusTrap`): the focus is taken when the screen comes.
  const Screen = () => {
    page.react.useEffect(() => page.place("the screen").focus(), []);
    return page.jsx("section", { place: "the screen" });
  };
  const did = [];
  let given = props(did);
  return {
    page,
    did,
    async draw(next = {}) {
      given = { ...given, ...next };
      // First, so that a question that gives its focus back at once would take it away.
      page.draw([given.suspended ? page.jsx(Screen, {}) : null, page.jsx(Part, given)]);
      await page.settle();
    },
  };
}

for (const question of QUESTIONS) {
  const { title, ask, yes, lockedBy } = question;
  const asked = async () => {
    const it = room(question);
    await it.draw({ [lockedBy]: false, suspended: false });
    await it.page.press(ask);
    assert.equal(it.page.asks, title);
    return it;
  };

  test(`${title} is answered with yes or no, and the focus goes back`, async () => {
    const { page, did } = await asked();
    await page.press("Cancel");
    assert.equal(page.asks, undefined);
    assert.equal(page.focus, ask);
    assert.deepEqual(did, []);
    await page.press(ask);
    await page.press(yes);
    assert.equal(page.asks, undefined);
    assert.equal(did.length, 1);
  });

  test(`${title} gives way to a screen that has to be seen`, async () => {
    const { page, did, draw } = await asked();
    await draw({ suspended: true });
    assert.equal(page.asks, undefined, "it lies over the screen");
    assert.equal(page.focus, "the screen", "the focus is behind the screen");
    await draw({ suspended: false });
    assert.equal(page.asks, undefined, "it comes back by itself");
    assert.deepEqual(did, []);
    await page.press(ask);
    assert.equal(page.asks, title, "it can be asked again");
  });

  test(`${title} is over when the time runs out, also if the contest is extended`, async () => {
    const { page, did, draw } = await asked();
    await draw({ [lockedBy]: true });
    assert.equal(page.asks, undefined, "it is still open after the end");
    await draw({ [lockedBy]: false });
    assert.equal(page.asks, undefined, "it comes back by itself");
    assert.deepEqual(did, []);
  });

  test(`${title} is not there when the page is loaded again`, async () => {
    const { did } = await asked();
    const again = room(question);
    await again.draw({ [lockedBy]: false, suspended: false });
    assert.equal(again.page.asks, undefined);
    assert.deepEqual([did, again.did], [[], []]);
  });
}

// The room reads a kept copy from the device again and hands over another object with
// the same code. The question compared objects.
test("Discard works when the notice is drawn again with an equal copy", async () => {
  const { page, did, draw } = room(QUESTIONS[0]);
  await draw({ copy: structuredClone(COPY) });
  await page.press("Discard this copy");
  await draw({ copy: structuredClone(COPY) });
  assert.ok(page.asks, "the question has gone");
  await page.press("Discard copy");
  assert.deepEqual(did, ["discarded"]);
});

test("the question about a copy does not come back with that copy", async () => {
  const { page, did, draw } = room(QUESTIONS[0]);
  await draw();
  await page.press("Discard this copy");
  await draw({ copy: { ...COPY, files: [code("A:main", "newer.cpp")] } });
  assert.equal(page.asks, undefined, "it asks about another copy");
  await draw({ copy: COPY });
  assert.equal(page.asks, undefined);
  assert.deepEqual(did, []);
});

// What the room tells its parts, worked out from the room's own lines.
const ast = ts.createSourceFile(
  "client.tsx",
  roomSource(),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const find = (wanted, node = ast) =>
  wanted(node) ? node : ts.forEachChild(node, (child) => find(wanted, child));
const value = (name) =>
  find((node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === name).initializer;
const RESTING = {
  leaveConfirm: false,
  submitConfirm: false,
  lockGraceActive: false,
  lockGraceCountdown: 3,
  pendingAnnouncement: null,
  unsavedOnDevice: [],
  connectionInterrupted: false,
  disconnectGraceExpired: false,
  bellRung: false,
  sessionEnded: null,
  timeUpState: "idle",
  showSupportModal: false,
  showSupportChat: false,
  showMediaToggleWarning: false,
};
const LINES = [
  "announcementActive",
  "criticalOverlayActive",
  "networkOverlayActive",
  "roomCovered",
  "panelsSuspended",
].map((name) => `const ${name} = ${value(name).getText(ast)};`);
const inRoom = (expression, state) =>
  new Function(...Object.keys(RESTING), `${LINES.join("\n")} return ${expression};`)(
    ...Object.values({ ...RESTING, ...state })
  );

for (const tag of ["KeptDraftNotice", "TerminalPanel", "EditorPanel"])
  test(`the room tells ${tag} about every screen that has to be seen`, () => {
    const element = find(
      (node) =>
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(ast) === tag
    );
    const said = element.attributes.properties.find((one) => one.name?.getText(ast) === "suspended")
      ?.initializer.expression;
    assert.ok(said, "it is not told");
    const suspended = (state) => inRoom(said.getText(ast), state);
    assert.equal(suspended({}), false, "nothing lies over the room");
    // Two seconds are left to close the program: that note is no screen.
    assert.equal(suspended({ lockGraceActive: true, lockGraceCountdown: 2 }), false);
    for (const [screen, state] of Object.entries({
      "an announcement": { pendingAnnouncement: { uid: "a1" } },
      "the finish": { timeUpState: "submitting", bellRung: true },
      "the end": { timeUpState: "submitted", bellRung: true },
      "a broken lock": { lockGraceActive: true, lockGraceCountdown: 0 },
      "a lost connection": {
        unsavedOnDevice: ["A"],
        connectionInterrupted: true,
        disconnectGraceExpired: true,
      },
      "the question about leaving": { leaveConfirm: true },
    }))
      assert.equal(suspended(state), true, screen);
  });
