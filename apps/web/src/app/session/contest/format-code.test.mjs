import { test } from "node:test";
import assert from "node:assert/strict";
import { cpp } from "@codemirror/lang-cpp";
import { formatSource } from "./format-code.ts";

const CPP = [cpp()];

test("re-indents a mangled function body", () => {
  const ugly = ["int main() {", "int x = 1;", "if (x) {", "x = 2;", "}", "return x;", "}"].join(
    "\n"
  );
  const out = formatSource(ugly, CPP);
  assert.equal(
    out,
    [
      "int main() {",
      "    int x = 1;",
      "    if (x) {",
      "        x = 2;",
      "    }",
      "    return x;",
      "}",
    ].join("\n")
  );
});

test("formatting is idempotent", () => {
  const ugly = "int f() {\nreturn 0;\n}";
  const once = formatSource(ugly, CPP);
  assert.equal(formatSource(once, CPP), once);
});

test("only leading whitespace moves, so no character of the program is lost", () => {
  const ugly = 'int main(){\nstd::cout << "a  b" << "\\n";\nreturn 0;\n}';
  const out = formatSource(ugly, CPP);
  const strip = (s) => s.replace(/^[ \t]+/gm, "");
  assert.equal(strip(out), strip(ugly));
  // The string literal's own double space survives.
  assert.ok(out.includes('"a  b"'));
});

test("access specifiers stay at the class's own level", () => {
  const src = ["class Dog {", "public:", "Dog() {}", "private:", "int age_;", "};"].join("\n");
  const out = formatSource(src, CPP).split("\n");
  // The grammar indents these as statements inside the class body; C++ is not
  // written that way anywhere, so they are put back.
  assert.equal(out[1], "public:");
  assert.equal(out[3], "private:");
  // The members between them still get their level.
  assert.equal(out[2], "    Dog() {}");
  assert.equal(out[4], "    int age_;");
});

test("tab indentation is normalised to the contest's own unit", () => {
  const src = ["class Dog {", "\tpublic:", "\tint age_;", "};"].join("\n");
  const out = formatSource(src, CPP).split("\n");
  // indentRange rewrites leading whitespace with the configured unit, so a
  // file pasted in with tabs comes out matching everything around it.
  assert.equal(out[1], "public:");
  assert.equal(out[2], "    int age_;");
  assert.ok(!out.some((line) => line.includes("\t")));
});

test("empty and whitespace-only input come back untouched", () => {
  assert.equal(formatSource("", CPP), "");
  assert.equal(formatSource("   \n  ", CPP), "   \n  ");
});

test("formats a function beyond the initial parser viewport", () => {
  const prefix = "// padding to exceed the initial parser viewport\n".repeat(500);
  const input = prefix + "int main() {\nreturn 0;\n}";
  const output = formatSource(input, CPP);
  assert.equal(output.slice(0, prefix.length), prefix);
  assert.equal(output.slice(prefix.length), "int main() {\n    return 0;\n}");
});

// The flaky case above, made deterministic: on a loaded machine the wall clock
// runs ahead of the parser. The formatter gave the parser 100 ms of wall time,
// then silently returned the input unformatted, so its output depended on
// machine load. Here every clock read jumps a second, as a stalled machine does.
test("formatting does not depend on how fast the machine is", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => (now += 1_000));
  const prefix = "// padding to exceed the initial parser viewport\n".repeat(500);
  const input = prefix + "int main() {\nreturn 0;\n}";
  const output = formatSource(input, CPP);
  assert.equal(output.slice(prefix.length), "int main() {\n    return 0;\n}");
});

test("text with no grammar comes back untouched, without waiting on a parser", () => {
  assert.equal(formatSource("int main() {\nreturn 0;\n}", []), "int main() {\nreturn 0;\n}");
});

// Review item 3: the parse-to-the-end loop had no real bound. Large or
// pathological files are now bounded by a 1.5 s budget (parse and indentation
// together, measured with performance.now) and reported as too large; small
// files, starters among them, always format fully whatever the clock says.
import { tryFormatSource, FORMAT_TOO_LARGE } from "./format-code.ts";

const realistic = (size) => {
  const fn = (i) =>
    `int f${i}(vector<int>& a, int n) {\nint s = 0;\nfor (int j = 0; j < n; ++j) {\nif (a[j] % 2 == 0) {\ns += a[j];\n}\n}\nreturn s;\n}\n`;
  let s = "#include <bits/stdc++.h>\nusing namespace std;\n";
  for (let i = 0; s.length < size; i++) s += fn(i);
  return s;
};

test("a large file that cannot finish inside the budget is left unchanged and reported", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 400));
  const source = realistic(120_000);
  assert.equal(tryFormatSource(source, CPP), null);
  assert.equal(formatSource(source, CPP), source);
  assert.match(FORMAT_TOO_LARGE, /too large to format/);
});

test("small files format fully even when the clock says the budget is long gone", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 10_000));
  const starter = "#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\nreturn 0;\n}\n";
  assert.equal(
    tryFormatSource(starter, CPP),
    "#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    return 0;\n}\n"
  );
});

for (const [name, source] of [
  ["nested braces on one line", "int main() " + "{".repeat(127_000) + "}".repeat(127_000)],
  ["one brace per line", "int main()\n" + "{\n".repeat(63_000) + "}\n".repeat(63_000)],
  ["nested braces, small", "int main()\n" + "{\n".repeat(8_000) + "}\n".repeat(8_000)],
]) {
  test(`pathological input returns within the budget: ${name}`, () => {
    const started = performance.now();
    const result = tryFormatSource(source, CPP);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 3_000, `${name} took ${Math.round(elapsed)} ms`);
    assert.ok(result === null || typeof result === "string");
  });
}

// Review round 2, item 3. Format in the editor is budgeted above 8,000
// characters; starters (seed, Reset) keep the always-format path to 32,000.
import { FORMAT_NOT_PYTHON, formatView } from "./format-code.ts";
import { EditorState as FormatState } from "@codemirror/state";
import { indentUnit as formatIndentUnit } from "@codemirror/language";
import { CONTEST_INDENT_UNIT as UNIT } from "./format-code.ts";

const fakeView = (doc) => {
  const view = {
    state: FormatState.create({ doc, extensions: [formatIndentUnit.of(UNIT), CPP] }),
    dispatch(spec) {
      view.state = view.state.update(spec).state;
    },
  };
  return view;
};

test("the editor's Format is budgeted above 8,000 characters", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 1_000));
  const view = fakeView(realistic(10_000));
  const before = view.state.doc.toString();
  assert.equal(formatView(view), "too-large");
  assert.equal(view.state.doc.toString(), before, "left unchanged");
});

test("a starter of the same size still formats fully whatever the clock says", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 10_000));
  const result = tryFormatSource(realistic(10_000), CPP);
  assert.ok(result && result.includes("\n    int s = 0;\n"));
});

test("deep nesting in a small file is refused with a message that is true for it", () => {
  const source = "int main()\n" + "{\n".repeat(700) + "}\n".repeat(700); // 2.8 KB
  assert.ok(source.length < 3_000);
  assert.equal(formatView(fakeView(source)), "too-large");
  assert.equal(
    FORMAT_TOO_LARGE,
    "This code is too deeply nested or too large to format. Your code was not changed."
  );
});

// Round 3 nit 1: below 8,000 characters the editor path was still unbudgeted,
// and a candidate's own pathological code ("f(a<b," repeated) froze it for
// seconds. The editor's Format is budgeted at every size now.
const templateLike = (n) => "int main(){" + "f(a<b,".repeat(n) + "c>d);}";

test("the editor's Format is budgeted at every size, even a small file", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 1_000));
  const view = fakeView(templateLike(1_000)); // 6 KB
  assert.equal(formatView(view), "too-large");
});

test("pathological template-like code returns within the budget in real time", () => {
  for (const n of [800, 1_000, 1_250]) {
    const started = performance.now();
    formatView(fakeView(templateLike(n)));
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2_500, `${n}: ${Math.round(elapsed)} ms`);
  }
});

// Format may only ever move the indentation that means nothing. In Python it is
// the program itself, and inside a string of several lines it is the string.
import { python } from "@codemirror/lang-python";

const unfinished = [
  "def solve():",
  "    n = int(input()",
  "    a = list(map(int, input().split()))",
  "    best = 0",
  "    for i in range(n):",
  "        if a[i] > best:",
  "            best = a[i]",
  "    print(best)",
  "",
  "solve()",
  "",
].join("\n");

test("a Python program comes back exactly as it was written", () => {
  assert.equal(formatSource(unfinished, [python()]), unfinished);
  assert.equal(formatSource("if 1:\n  x = 1\n", [python()]), "if 1:\n  x = 1\n");
});

test("the editor's Format leaves a Python program and its undo history alone, and says why", () => {
  const extensions = [formatIndentUnit.of(UNIT), python()];
  const view = {
    state: FormatState.create({ doc: unfinished, extensions }),
    dispatch: () => assert.fail("nothing to change"),
  };
  assert.equal(formatView(view), "python");
  assert.equal(FORMAT_NOT_PYTHON, "Format is not available for Python.");
});

const inside = (open, body, close) => ({
  source: `int main() {\n${open}${body}${close}\nreturn 0;\n}\n`,
  wanted: `int main() {\n    ${open}${body}${close}\n    return 0;\n}\n`,
});

for (const [name, open, body, close] of [
  ["a raw string", 'puts(R"(', "a\n  b\n        public:\n\n   \n  c", ')");'],
  ["a raw string with its own end", 'puts(u8R"x(', 'a\n  )"\n b', ')x");'],
  ["a raw string after a digit separator", "f(1'000, '\"', R\"(", "a\n  b", ')");'],
  ["a string that goes on after a backslash", 'puts("', "a\\\n  b\\\n c", '");'],
  ["a word that goes on after a backslash", "int ", "ab\\\ncd", " = 1;"],
]) {
  test(`Format keeps the lines of ${name}`, () => {
    const { source, wanted } = inside(open, body, close);
    assert.equal(formatSource(source, CPP), wanted);
  });
}

test("Format keeps the lines of a Java text block", () => {
  const block = 'String s = """\n  hi\n    \\""" "there"\n   x\\\n y\n  """;';
  const out = formatSource(`class Main {\nvoid f() {\n${block}\n}\n}\n`, CPP);
  assert.ok(out.startsWith(`class Main {\n    void f() {\n        ${block}\n`), out);
});

test("what only looks like a string of several lines is formatted as before", () => {
  for (const line of ['// R"(', '/* """ */', 'puts("R\\"(");', 'FOOR"(";', 'puts("""a");'])
    assert.equal(
      formatSource(`int main() {\n${line}\nreturn 0;\n}\n`, CPP),
      `int main() {\n    ${line}\n    return 0;\n}\n`
    );
});

test("a string that is never closed keeps everything after it as it is", () => {
  const source = 'int main() {\nputs(R"(a\n  b\nreturn 0;\n}\n';
  assert.equal(formatSource(source, CPP), source.replace("puts", "    puts"));
});
