import test from "node:test";
import assert from "node:assert/strict";
import { mayContinue, readEntryScan, stillOpenNote } from "./program-check.ts";

const chrome = { key: "chrome", program: "Google Chrome", category: "browser", place: "behind" };

test("a desktop version without the list behaves as before: what is found has to be closed", () => {
  for (const open of [undefined, null, []]) {
    const scan = readEntryScan({ found: ["teamviewer", "Foo"], clean: false, open });
    assert.deepEqual(scan, {
      must: [
        { key: "teamviewer", label: "TeamViewer" },
        { key: "Foo", label: "Foo" },
      ],
      please: [],
    });
    for (const tries of [0, 1, 2, 50]) assert.equal(mayContinue(scan, tries, false), false);
    assert.equal(mayContinue(scan, 0, true), true, "staff permitted it");
  }
});

test("other programs are asked for, and after two honest tries the person goes on", () => {
  const scan = readEntryScan({ found: [], clean: true, open: [chrome, { ...chrome }] });
  assert.deepEqual(
    scan.please,
    [{ key: "chrome", label: "Google Chrome", place: "behind" }],
    "one line for each"
  );
  assert.deepEqual(
    [0, 1, 2].map((tries) => mayContinue(scan, tries, false)),
    [false, false, true]
  );
});

test("in the background there is nothing to close, and what blocks is named once", () => {
  const scan = readEntryScan({
    found: ["teamviewer"],
    clean: false,
    open: [
      { key: "ollama", program: "Ollama", category: "ai_tool", place: "background" },
      { key: "teamviewer", program: "TeamViewer", category: "remote", place: "behind" },
      chrome,
    ],
  });
  assert.deepEqual(
    [scan.must, scan.please].map((list) => list.map((it) => it.key)),
    [["teamviewer"], ["chrome"]]
  );
  assert.equal(mayContinue(scan, 2, false), false, "the tries never open the way past staff");
});

test("the note says for each program what the person was asked", () => {
  const { please } = readEntryScan({
    found: [],
    clean: true,
    open: [chrome, { key: "notion", program: "Notion", category: "notes", place: "minimized" }],
  });
  assert.deepEqual(stillOpenNote(please, new Map([["notion", "close_requested"]]), 2), [
    { key: "chrome", place: "behind", asked: "asked_to_close", tries: 2 },
    { key: "notion", place: "minimized", asked: "close_requested", tries: 2 },
  ]);
});
