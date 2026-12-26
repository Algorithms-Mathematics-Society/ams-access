import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { withoutTranslatorNotes } from "./astryx-messages-loader.mjs";

const read = (path) =>
  readFileSync(new URL(`../node_modules/@astryxdesign/core/${path}`, import.meta.url), "utf8");

test("the catalogue keeps every text and loses the notes", () => {
  const before = JSON.parse(read("locales/en.json"));
  const text = withoutTranslatorNotes(read("locales/en.json"));
  const after = JSON.parse(text);
  assert.deepEqual(Object.keys(after), Object.keys(before));
  for (const key of Object.keys(before)) {
    assert.deepEqual(after[key], { defaultMessage: before[key].defaultMessage });
  }
  assert.ok(text.length < 16_000, `${text.length} characters`);
});

test("a catalogue of another shape stops the build", () => {
  assert.throws(() => withoutTranslatorNotes('{"a":"text"}'), /astryx-messages-loader/);
  assert.throws(() => withoutTranslatorNotes("{}"), /astryx-messages-loader/);
});

test("only the text of an entry is read by the library", () => {
  const source = read("dist/i18n/resolve.js");
  assert.equal(source.match(/EN_CATALOG/g).length, 2);
  assert.match(source, /return enEntry\.defaultMessage;/);
});
