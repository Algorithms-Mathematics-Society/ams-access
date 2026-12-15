// format-code.ts copies @codemirror/language's indentRange line by line so the
// pass can stop on a budget (review round 2, item 2). This pins the copy to
// the library: any upgrade that changes indentRange fails here until the copy
// follows it. Compared on the same parsed state, byte for byte.
import test from "node:test";
import assert from "node:assert/strict";
import { cpp } from "@codemirror/lang-cpp";
import { python } from "@codemirror/lang-python";
import { ensureSyntaxTree, indentRange, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { CONTEST_INDENT_UNIT, indentWithin } from "./format-code.ts";

const CPP = [cpp()];
const PY = [python()];
const long = "x".repeat(20_000);
const corpus = [
  ["cpp basic", "int main() {\nint x = 1;\nif (x) {\nx = 2;\n}\nreturn x;\n}", CPP],
  [
    "cpp class",
    "class A {\npublic:\nint x;\nprivate:\nvoid f() {\nfor(;;){\nbreak;}\n}\n};\n",
    CPP,
  ],
  [
    "c",
    '#include <stdio.h>\nint main(void){\nprintf("hi\\n");\nswitch(1){\ncase 1:\nbreak;\ndefault:\n;}\nreturn 0;}\n',
    CPP,
  ],
  [
    "java",
    "import java.util.*;\npublic class Main {\npublic static void main(String[] a) {\nScanner s = new Scanner(System.in);\nif (true) {\nSystem.out.println(1);\n}\n}\n}\n",
    CPP,
  ],
  [
    "python",
    "def f(x):\nif x:\nreturn 1\nelse:\n  return 2\nclass A:\n    def g(self):\n            pass\n",
    PY,
  ],
  ["mixed tabs", "int main() {\n\tint a;\n  \t int b;\n\t\t\tif (a) {\n \t b++;\n\t}\n}\n", CPP],
  ["crlf", "int main() {\r\nint a;\r\nif (a) {\r\na++;\r\n}\r\n}\r\n", CPP],
  ["empty lines", "int main() {\n\n   \n\t\nint a;\n\n\n}\n\n", CPP],
  [
    "long lines",
    `int main() {\nstring s = "${long}";\nif (1) { int y = ${"1+".repeat(5000)}1; }\n}\n`,
    CPP,
  ],
  [
    "unicode",
    'int main() {\n// héllo 世界 🎉\nstring s = "ünïcödé 𝔘";\nif (1) {\n  auto λ = 1;\n}\n}\n',
    CPP,
  ],
  ["macros", "#define F(x) \\\n  do { \\\nx; \\\n} while(0)\nint main(){\nF(1);\n}\n", CPP],
  [
    "templates",
    "template<typename T>\nstruct S {\nT v;\nS(T v): v(v) {}\n};\nint main(){\nvector<vector<int>> g(3, vector<int>(4));\nauto l = [&](int a) {\nreturn a;\n};\n}\n",
    CPP,
  ],
  ["broken syntax", "int main( {\nif (\n{\n}}}\n", CPP],
  ["python mixed", "def f():\n\tif 1:\n        return 2\n\treturn 3\n", PY],
  // getIndentation returns null inside these: the line must be left alone.
  ["cpp block comment", "int main() {\n/*\n   keep\n      this\n*/\nreturn 0;\n}\n", CPP],
  ["python docstring", 'def f():\n    """\n  keep\n        this\n    """\n    return 1\n', PY],
  ["nested 300 deep", "int main()\n" + "{\n".repeat(300) + "}\n".repeat(300), CPP],
];

function parsed(source, language) {
  let state = EditorState.create({
    doc: source,
    extensions: [indentUnit.of(CONTEST_INDENT_UNIT), language],
  });
  while (!ensureSyntaxTree(state, state.doc.length, 1_000));
  return state.update({}).state;
}

for (const [name, source, language] of corpus) {
  test(`the budgeted indentation pass matches indentRange exactly: ${name}`, () => {
    const state = parsed(source, language);
    const expected = state.update({ changes: indentRange(state, 0, state.doc.length) }).state;
    const ours = indentWithin(state, () => Number.POSITIVE_INFINITY);
    assert.ok(ours, "never gives up without a budget");
    assert.equal(state.update({ changes: ours }).state.doc.toString(), expected.doc.toString());
  });
}
