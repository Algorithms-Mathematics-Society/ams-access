// The language templates, checked against the real formatter: the room
// indents every starter on its way into the editor (client.tsx,
// loadQuestionWithAnswers), so a template the formatter rewrites stops being
// recognised as untouched the moment it is on screen.
import test from "node:test";
import assert from "node:assert/strict";
import { cpp } from "@codemirror/lang-cpp";
import { python } from "@codemirror/lang-python";
import { formatSource } from "../format-code.ts";
import {
  WORKER_SUPPORTED_LANGUAGES,
  defaultCppStarter,
  defaultStarterFor,
  attemptLanguageLabel,
  isPristineStarter,
} from "./language.ts";

// The grammar half of editor-pane.tsx resolveLanguageBundle.
const grammar = (language) =>
  language === "Python3" || language === "PyPy3" ? [python()] : [cpp()];

const seeded = (language) => formatSource(defaultStarterFor(language), grammar(language));

test("every language template survives the formatter unchanged", () => {
  for (const language of WORKER_SUPPORTED_LANGUAGES) {
    assert.equal(seeded(language), defaultStarterFor(language), language);
  }
});

test("B-07 an untouched editor swaps its template when the language changes", () => {
  for (const from of WORKER_SUPPORTED_LANGUAGES) {
    const onScreen = seeded(from);
    assert.equal(isPristineStarter(onScreen), true, `${from} template reads as edited`);
    for (const to of WORKER_SUPPORTED_LANGUAGES) {
      // client.tsx handleLanguageChange
      const after = isPristineStarter(onScreen) ? defaultStarterFor(to) : onScreen;
      assert.equal(after, defaultStarterFor(to), `${from} to ${to}`);
    }
  }
});

test("a draft seeded by an earlier build still reads as untouched", () => {
  const twoSpaces = defaultCppStarter().replace(/^ {4}/gm, "  ");
  assert.notEqual(twoSpaces, defaultCppStarter());
  assert.equal(isPristineStarter(formatSource(twoSpaces, [cpp()])), true);
});

test("a touched editor is never overwritten by a language change", () => {
  for (const language of WORKER_SUPPORTED_LANGUAGES) {
    const template = seeded(language);
    for (const edited of [
      `${template}\n// mine`,
      template
        .replace("return 0;", "return 1;")
        .replace("pass", "print(1)")
        .replace("out.flush", "out.close"),
      " ",
      "x",
    ]) {
      assert.notEqual(edited, template);
      assert.equal(isPristineStarter(edited), false, JSON.stringify(edited));
    }
  }
});

test("an attempt's language id gets the picker's label, unknown ids stay as they are", () => {
  assert.equal(attemptLanguageLabel("cpp17"), "C++17");
  assert.equal(attemptLanguageLabel("cpp23"), "C++23");
  assert.equal(attemptLanguageLabel("pypy3"), "PyPy3");
  assert.equal(attemptLanguageLabel("c"), "C");
  assert.equal(attemptLanguageLabel("cpp"), "C++17");
  assert.equal(attemptLanguageLabel("zig"), "zig");
});
