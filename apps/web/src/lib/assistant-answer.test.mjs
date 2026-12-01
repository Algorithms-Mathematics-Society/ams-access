import { strict as assert } from "node:assert";
import test from "node:test";
import { splitAnswer, splitInline } from "./assistant-answer.ts";

test("a fenced block becomes code and the prose around it stays prose", () => {
  assert.deepEqual(
    splitAnswer(
      "Use std::span.\n\n```cpp\nvoid f(std::span<const int> xs);\n```\n\nIt does not own."
    ),
    [
      { kind: "text", value: "Use std::span." },
      { kind: "code", value: "void f(std::span<const int> xs);", language: "cpp" },
      { kind: "text", value: "It does not own." },
    ]
  );
});

test("the fence tag picks the language, and an unknown one falls back rather than reaching the highlighter", () => {
  const of = (tag) => splitAnswer("```" + tag + "\nx\n```")[0];
  assert.equal(of("c++").language, "cpp");
  assert.equal(of("CXX").language, "cpp");
  assert.equal(of("console").language, "bash");
  assert.equal(of("json").language, "json");
  assert.equal(of("").language, "cpp");
  assert.equal(of("rust").language, "cpp");
  // A tag that is not a plain word does not open a fence, so its text is never
  // read as a language.
  assert.equal(splitAnswer("```<script>\nx\n```")[0].kind, "text");
  // Whatever the tag said, the language is always one of the known set.
  for (const tag of ["cpp", "c", "bash", "json", "nonsense", ""])
    assert.ok(
      ["cpp", "c", "cmake", "bash", "sh", "text", "json", "yaml", "python"].includes(
        of(tag).language
      )
    );
});

test("an answer cut off mid-fence still shows the code it did send", () => {
  assert.deepEqual(splitAnswer("Try:\n```cpp\nint main() {"), [
    { kind: "text", value: "Try:" },
    { kind: "code", value: "int main() {", language: "cpp" },
  ]);
});

test("empty fences and blank prose produce no empty blocks", () => {
  assert.deepEqual(splitAnswer("```cpp\n\n```"), []);
  assert.deepEqual(splitAnswer("   \n\n  "), []);
  assert.deepEqual(splitAnswer("plain answer"), [{ kind: "text", value: "plain answer" }]);
});

test("a tilde fence is a fence, and indentation does not hide one", () => {
  assert.deepEqual(splitAnswer("  ~~~cpp\n  int x;\n  ~~~"), [
    { kind: "code", value: "  int x;", language: "cpp" },
  ]);
});

test("inline code is split on backtick pairs", () => {
  assert.deepEqual(splitInline("Call `std::sort` first."), [
    { code: false, value: "Call " },
    { code: true, value: "std::sort" },
    { code: false, value: " first." },
  ]);
});

test("a lone backtick never swallows the rest of a sentence", () => {
  assert.deepEqual(splitInline("a ` b"), [{ code: false, value: "a ` b" }]);
  assert.deepEqual(splitInline("a `b` c `d"), [
    { code: false, value: "a " },
    { code: true, value: "b" },
    { code: false, value: " c `d" },
  ]);
  assert.deepEqual(splitInline("no ticks"), [{ code: false, value: "no ticks" }]);
});

test("nothing in an answer is treated as markup beyond code", () => {
  assert.deepEqual(splitAnswer("**bold** and <b>html</b> and [a](b)"), [
    { kind: "text", value: "**bold** and <b>html</b> and [a](b)" },
  ]);
});
