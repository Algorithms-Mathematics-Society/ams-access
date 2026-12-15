// B-10. One name for a problem on every surface: the organiser's label, which
// is what the Attempts tab, the Judge panel and every API call already use.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { positionLetters, problemLetter, titleWithoutLabel } from "./problem-letter.ts";
import { questionFileName } from "./language.ts";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");

test("a problem is named by the server's label, whatever its position", () => {
  // Labels are free text up to 8 characters and `position` is edited
  // separately (ams-api schemas/common.py ContestProblemAdd / Patch).
  const paper = [
    { label: "B", title: "Bridges" },
    { label: "A", title: "Arrays" },
    { label: "P3", title: "Paths" },
    { label: "AA", title: "Late addition" },
  ];
  assert.deepEqual(
    paper.map((q, i) => problemLetter(q, i)),
    ["B", "A", "P3", "AA"]
  );
});

test("without a server label the position is spelled A to Z, then AA, AB", () => {
  assert.deepEqual([0, 1, 25, 26, 27, 51, 52, 701, 702].map(positionLetters), [
    "A",
    "B",
    "Z",
    "AA",
    "AB",
    "AZ",
    "BA",
    "ZZ",
    "AAA",
  ]);
  for (let i = 0; i < 1000; i++) assert.match(positionLetters(i), /^[A-Z]+$/);
  assert.equal(problemLetter({}, 26), "AA");
  assert.equal(problemLetter({ label: "" }, 1), "B");
  assert.equal(problemLetter({ label: "  " }, 27), "AB");
  assert.equal(problemLetter(null, 2), "C");
  assert.equal(problemLetter(undefined, -1), "A");
  assert.equal(positionLetters(Number.NaN), "A");
});

test("the rail and the problem header both ask the helper", () => {
  const rail = read("./QuestionRail.tsx");
  const pane = read("./ProblemPane.tsx");
  assert.match(rail, /const letter = problemLetter\(q, i\);/);
  assert.match(pane, /Problem \{problemLetter\(question, question\?\.order_index \?\? activeQ\)\}/);
});

test("nothing in the contest room letters a problem by character code", () => {
  const roots = [new URL("./", import.meta.url), new URL("../", import.meta.url)];
  for (const root of roots) {
    for (const name of readdirSync(root)) {
      if (!/\.tsx?$/.test(name) || name === "problem-letter.ts") continue;
      assert.doesNotMatch(
        readFileSync(new URL(name, root), "utf8"),
        /fromCharCode\(\s*6[45]\s*\+/,
        `${name} letters by character code`
      );
    }
  }
});

test("the 27th untitled problem gets a file name made of letters", () => {
  const question = { id: "x", title: "???", order_index: 26 };
  assert.equal(questionFileName(question, "C++17"), "AA.cpp");
  assert.equal(questionFileName({ ...question, order_index: 0 }, "Python3"), "A.py");
});

test("a file name falls back to the server's label, not the position", () => {
  assert.equal(
    questionFileName({ id: "x", label: "B", title: "排序", order_index: 0 }, "C++17"),
    "B.cpp"
  );
  assert.equal(
    questionFileName({ id: "x", label: "P1", title: "", order_index: 3 }, "Python3"),
    "P1.py"
  );
  // Only file-name-safe characters survive; nothing left means the position.
  assert.equal(
    questionFileName({ id: "x", label: "Q/2 ", title: "", order_index: 0 }, "C++17"),
    "Q2.cpp"
  );
  assert.equal(
    questionFileName({ id: "x", label: "問", title: "", order_index: 2 }, "C++17"),
    "C.cpp"
  );
  // A title with its own letter or Latin words keeps naming the file.
  assert.equal(
    questionFileName({ id: "x", label: "B", title: "Bridges", order_index: 0 }, "C++17"),
    "bridges.cpp"
  );
});

test("a label that is not a string falls back to the position", () => {
  for (const label of [7, {}, [], true]) {
    assert.equal(problemLetter({ label }, 1), "B");
  }
});

test("the rail strips the label from the title it shows, whatever the label", () => {
  assert.equal(titleWithoutLabel("P1. Paths", "P1"), "Paths");
  assert.equal(titleWithoutLabel("B) Bridges", "B"), "Bridges");
  assert.equal(titleWithoutLabel("AA: Late", "AA"), "Late");
  assert.equal(titleWithoutLabel("Bridges", "B"), "Bridges");
  assert.equal(titleWithoutLabel("P10. Paths", "P1"), "P10. Paths");
  assert.equal(titleWithoutLabel("A+B. Sum", "A+B"), "Sum");
  assert.equal(titleWithoutLabel("Paths", "P1"), "Paths");
});

test("a title that only starts with the label's letter keeps it", () => {
  assert.equal(titleWithoutLabel("A.I. Ethics", "A"), "A.I. Ethics");
  assert.equal(titleWithoutLabel("B)x", "B"), "B)x");
  assert.equal(titleWithoutLabel("A. Sum", "A"), "Sum");
  assert.equal(titleWithoutLabel("A.", "A"), "");
  assert.equal(titleWithoutLabel("P1:\tPaths", "P1"), "Paths");
});
