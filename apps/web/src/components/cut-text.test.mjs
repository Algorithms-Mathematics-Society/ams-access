import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("..", import.meta.url));
const screens = readdirSync(src, { recursive: true })
  .filter((file) => file.endsWith(".tsx"))
  .map((file) => [
    relative(src, join(src, file)).split("\\").join("/"),
    readFileSync(join(src, file), "utf8"),
  ]);
/** Opening tags of a component. An arrow function in a prop would end one early: none has any. */
const tags = (source, name) => source.match(new RegExp(`<${name}\\b[^>]*>`, "g")) ?? [];

test("a text that can be cut off is a CutText or CutHeading", () => {
  const plain = screens
    .filter(([, source]) =>
      [...tags(source, "Text"), ...tags(source, "Heading")].some((tag) => tag.includes("maxLines"))
    )
    .map(([file]) => file);
  // Their children are elements or their style is new at each draw. Both are drawn seldom.
  assert.deepEqual(plain.sort(), [
    "app/home/components/ContestCalendar.tsx",
    "app/home/components/SettingsPanel.tsx",
  ]);
});

test("what a CutText gets stays equal from draw to draw", () => {
  let seen = 0;
  for (const [file, source] of screens)
    for (const name of ["CutText", "CutHeading"]) {
      for (const tag of tags(source, name)) {
        seen += 1;
        assert.match(tag, /maxLines=\{\d\}/, `${file}: ${tag}`);
        assert.doesNotMatch(tag, /=\{\{|=\{\(|=>/, `${file}: ${tag}`);
      }
      // One expression as the only child, never an element.
      for (const [, child] of source.matchAll(
        new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "g")
      ))
        assert.match(child, /^\s*\{[^<]*\}\s*$/, `${file}: ${child}`);
    }
  assert.equal(seen, 9);
});
