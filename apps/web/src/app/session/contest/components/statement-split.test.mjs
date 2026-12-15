// How a statement is cut into the Statement, Examples and Constraints tabs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// markdown.ts needs a DOM for its sanitiser, so the splitter is lifted out of
// the real file and run on its own.
const markdown = readFileSync(new URL("./markdown.ts", import.meta.url), "utf8");
const from = markdown.indexOf("export function splitProblemDescription");
const to = markdown.indexOf("export function getAvailableProblemTabs");
assert.ok(from > 0 && to > from, "splitProblemDescription is where this test expects it");
const { splitProblemDescription } = new Function(
  `${ts.transpileModule(markdown.slice(from, to).replace("export function", "function"), {}).outputText}
   return { splitProblemDescription };`
)();

const lines = (...rows) => rows.join("\n");

test("B-11 sub-headings under Examples keep the samples in the Examples tab", () => {
  const sections = splitProblemDescription(
    lines(
      "Add two numbers.",
      "",
      "## Input",
      "Two integers.",
      "",
      "## Examples",
      "",
      "### Input",
      "```",
      "1 2",
      "```",
      "### Output",
      "```",
      "3",
      "```",
      "### Explanation",
      "1 + 2 = 3."
    )
  );
  assert.equal(
    sections.examples,
    lines(
      "## Examples",
      "",
      "### Input",
      "```",
      "1 2",
      "```",
      "### Output",
      "```",
      "3",
      "```",
      "### Explanation",
      "1 + 2 = 3."
    )
  );
  assert.equal(sections.statement, lines("Add two numbers.", "", "## Input", "Two integers."));
  assert.equal(sections.constraints, "");
});

test("a sub-heading under Constraints stays with the constraints", () => {
  const sections = splitProblemDescription(
    lines("Intro.", "## Constraints", "- n <= 10", "### Notes", "Large input.", "## Hints", "Sort.")
  );
  assert.equal(
    sections.constraints,
    lines("## Constraints", "- n <= 10", "### Notes", "Large input.")
  );
  assert.equal(sections.statement, lines("Intro.", "## Hints", "Sort."));
});

test("a heading at the same or a shallower level ends the section", () => {
  const sections = splitProblemDescription(
    lines(
      "# Sum",
      "Intro.",
      "### Example",
      "1 2",
      "### Notes",
      "Same level.",
      "### Sample 2",
      "3 4",
      "## Scoring",
      "Shallower.",
      "## Limits",
      "1 second.",
      "## Examples",
      "5 6"
    )
  );
  assert.equal(
    sections.examples,
    lines("### Example", "1 2", "### Sample 2", "3 4", "## Examples", "5 6")
  );
  assert.equal(sections.constraints, lines("## Limits", "1 second."));
  assert.equal(
    sections.statement,
    lines("# Sum", "Intro.", "### Notes", "Same level.", "## Scoring", "Shallower.")
  );
});

test("the statement never swallows a deeper Examples or Constraints heading", () => {
  const sections = splitProblemDescription(
    lines(
      "# Title",
      "Story.",
      "## Examples",
      "### Example 1",
      "1",
      "### Example 2",
      "2",
      "## Constraints",
      "n <= 5"
    )
  );
  assert.equal(sections.statement, lines("# Title", "Story."));
  assert.equal(sections.examples, lines("## Examples", "### Example 1", "1", "### Example 2", "2"));
  assert.equal(sections.constraints, lines("## Constraints", "n <= 5"));
});

test("a statement with no headings is all statement", () => {
  const sections = splitProblemDescription("Just text.\nMore text.");
  assert.deepEqual(sections, {
    statement: "Just text.\nMore text.",
    examples: "",
    constraints: "",
  });
});

// Review follow-up. The authoring template is an H1 title, then "##" sections
// (ams-api services/authoring.py STARTER_STATEMENT). A keyword heading of a
// different kind re-classifies at any depth; the H1 on the first line is the
// title and never opens a section.
const templateBody = [
  "Some story.",
  "",
  "## Input",
  "Two integers.",
  "## Output",
  "Their sum.",
  "## Examples",
  "```",
  "1 2",
  "```",
  "## Constraints",
  "- n <= 10",
];

test("a title that names a keyword does not open a section", () => {
  for (const title of ["# Speed Limits", "# Sample Sort"]) {
    const sections = splitProblemDescription(lines(title, ...templateBody));
    assert.equal(
      sections.statement,
      lines(title, "Some story.", "", "## Input", "Two integers.", "## Output", "Their sum."),
      title
    );
    assert.equal(sections.examples, lines("## Examples", "```", "1 2", "```"), title);
    assert.equal(sections.constraints, lines("## Constraints", "- n <= 10"), title);
  }
});

test("a deeper heading of a different kind re-classifies", () => {
  const sections = splitProblemDescription(
    lines("Intro.", "# Examples", "1 2", "## Constraints", "n <= 5", "# Notes", "Read fast.")
  );
  assert.equal(sections.examples, lines("# Examples", "1 2"));
  assert.equal(sections.constraints, lines("## Constraints", "n <= 5"));
  assert.equal(sections.statement, lines("Intro.", "# Notes", "Read fast."));

  const titled = splitProblemDescription(
    lines("# Examples", "Story.", "## Constraints", "n <= 5", "# Notes", "Read fast.")
  );
  assert.equal(titled.constraints, lines("## Constraints", "n <= 5"));
  assert.equal(titled.statement, lines("# Examples", "Story.", "# Notes", "Read fast."));

  const nested = splitProblemDescription(
    lines("Intro.", "## Constraints", "n <= 5", "### Sample 1", "1", "### Notes", "Fast.")
  );
  assert.equal(nested.constraints, lines("## Constraints", "n <= 5"));
  assert.equal(nested.examples, lines("### Sample 1", "1"));
  // "### Notes" is a sibling of "### Sample 1", so it ends that section.
  assert.equal(nested.statement, lines("Intro.", "### Notes", "Fast."));
});

test("keyword headings classify only when the heading is the keyword", () => {
  const examples = [
    "Examples",
    "Example",
    "Sample Input",
    "Sample Output",
    "Samples",
    "Sample 1",
    "Example 2",
    "Examples:",
    "Sample Input 1:",
    "Example:",
  ];
  const constraints = ["Constraints", "Limits", "Constraints:", "Limits:", "Time Limits"];
  for (const name of examples) {
    const s = splitProblemDescription(lines("Intro.", `## ${name}`, "x"));
    assert.equal(s.examples, lines(`## ${name}`, "x"), name);
  }
  for (const name of constraints) {
    const s = splitProblemDescription(lines("Intro.", `## ${name}`, "x"));
    assert.equal(s.constraints, lines(`## ${name}`, "x"), name);
  }
  for (const name of ["Counterexamples", "Delimiters", "Speed Limits", "Sample Sort", "Notes"]) {
    const s = splitProblemDescription(lines("Intro.", `## ${name}`, "x"));
    assert.deepEqual([s.examples, s.constraints], ["", ""], name);
  }
});

test("a heading-like line inside a code fence is not a heading", () => {
  const grid = splitProblemDescription(
    lines(
      "Walk the grid.",
      "## Examples",
      "### Input",
      "```",
      "# . #",
      "```",
      "### Output",
      "~~~",
      "## 2",
      "~~~"
    )
  );
  assert.equal(
    grid.examples,
    lines("## Examples", "### Input", "```", "# . #", "```", "### Output", "~~~", "## 2", "~~~")
  );
  assert.equal(grid.statement, "Walk the grid.");

  const python = splitProblemDescription(
    lines(
      "## Task",
      "Call it like this:",
      "   ```python",
      "# example usage",
      "solve()",
      "   ```",
      "## Input",
      "n",
      "## Constraints",
      "n <= 5",
      "## Examples",
      "1"
    )
  );
  assert.equal(python.constraints, lines("## Constraints", "n <= 5"));
  assert.equal(python.examples, lines("## Examples", "1"));
  assert.match(python.statement, /# example usage/);
});

test("an unclosed fence keeps the rest in its section without failing", () => {
  const sections = splitProblemDescription(
    lines("Intro.", "## Examples", "```", "1 2", "## Constraints", "n <= 5")
  );
  assert.equal(sections.examples, lines("## Examples", "```", "1 2", "## Constraints", "n <= 5"));
  assert.equal(sections.constraints, "");
});

// Review follow-up 2. A heading opens a tab when it names the kind and every
// other word is part of that kind's vocabulary ("Sample Test Cases", "Time
// and Memory Limits"), so real statements keep their tabs while titles such
// as "Speed Limits" or "Example of a Bad Idea" stay in the statement.
const headingTable = {
  examples: [
    "Examples",
    "Example",
    "Samples",
    "Sample Input",
    "Sample Output",
    "Sample 1",
    "Example 2",
    "Examples:",
    "Sample Input 1:",
    "Example #2",
    "Sample (3)",
    "**Sample Tests**",
    "Sample Tests",
    "Sample Test Cases",
    "Sample Cases",
    "Example Input",
    "Example Output",
    "Input/Output Example",
    "Sample Input and Output",
    "Sample I/O",
    "Examples and Explanation",
    "Sample Explanation",
    "Example ##",
  ],
  constraints: [
    "Constraints",
    "Limits",
    "Constraints:",
    "Limits:",
    "Time Limits",
    "Input Constraints",
    "Output Constraints",
    "Time Limit",
    "Memory Limit",
    "Time and Memory Limits",
    "Time & Memory Limits",
    "Constraints and Subtasks",
    "Limits and Constraints",
    "_Constraints_",
  ],
  none: [
    "Speed Limits",
    "Sample Sort",
    "Counterexamples",
    "Delimiters",
    "Limits of Computation",
    "Example of a Bad Idea",
    "Notes",
    "Input",
    "Input and Output",
    "Explanation",
  ],
};
// Review follow-up 3: more real headings, with numbering, parentheses and
// dash tails ("Sample 1 - explanation", also with an en or em dash).
headingTable.examples.push(
  "Sample Test(s)",
  "Examples (explained)",
  "Example 1 (explained)",
  "Sample 1 - explanation",
  "Sample 1 \u2013 explanation",
  "Sample 1 \u2014 explanation",
  "Worked Example",
  "Example Walkthrough",
  "Examples and Notes",
  "Explanation of Sample 1",
  "Example 1 of 3",
  "Example 2.1",
  "Sample 1a",
  "Example II",
  "Examples and Constraints"
);
headingTable.constraints.push(
  "Constraints (Subtask 1)",
  "Constraints for Subtask 2",
  "Additional Constraints",
  "Resource Limits",
  "Time limit per test",
  "Memory limit per test",
  "Input Format and Constraints",
  "Constraints on Input",
  "Input Data Constraints",
  "Constraints & Notes",
  "Limits (per test)",
  "Execution limits",
  "Constraints and Examples"
);

test("heading vocabulary: which headings open which tab", () => {
  for (const [kind, names] of Object.entries(headingTable)) {
    for (const name of names) {
      const s = splitProblemDescription(lines("Intro.", `## ${name}`, "x"));
      const got = s.examples !== "" ? "examples" : s.constraints !== "" ? "constraints" : "none";
      assert.equal(got, kind, `"${name}"`);
    }
  }
});

test("an explanation heading beside the samples stays with them", () => {
  const sections = splitProblemDescription(
    lines(
      "Intro.",
      "## Sample Input",
      "1 2",
      "## Sample Output",
      "3",
      "## Explanation",
      "1 + 2 = 3.",
      "## Notes",
      "Fast input."
    )
  );
  assert.equal(
    sections.examples,
    lines("## Sample Input", "1 2", "## Sample Output", "3", "## Explanation", "1 + 2 = 3.")
  );
  assert.equal(sections.statement, lines("Intro.", "## Notes", "Fast input."));
});

test("a statement with CRLF line ends still sees its fences", () => {
  const sections = splitProblemDescription(
    "# T\r\nIntro.\r\n## Examples\r\n```\r\n# . #\r\n## 2\r\n```\r\n## Constraints\r\nn\r\n"
  );
  assert.equal(sections.examples, "## Examples\r\n```\r\n# . #\r\n## 2\r\n```");
  assert.equal(sections.constraints, "## Constraints\r\nn");
  assert.equal(sections.statement, "# T\r\nIntro.");
});

test("a line indented four spaces is code, not a heading", () => {
  const sections = splitProblemDescription(lines("Intro.", "    # Examples", "x"));
  assert.deepEqual([sections.examples, sections.constraints], ["", ""]);
  // An indented code block after a blank line, by 4 spaces or by a tab.
  for (const indent of ["    ", "\t"]) {
    const code = splitProblemDescription(
      lines("Intro.", "", `${indent}## Examples`, `${indent}## Constraints`, "", "More.")
    );
    assert.deepEqual([code.examples, code.constraints], ["", ""], JSON.stringify(indent));
  }
  const shallow = splitProblemDescription(lines("Intro.", "   ## Examples", "x"));
  assert.equal(shallow.examples, lines("## Examples", "x"), "3 spaces is still a heading");
});

test("a long run of spaces in a heading line is read in linear time", () => {
  const long = " ".repeat(32000);
  // Review round 4: a heading with a tail or separator after a long run of
  // spaces, dashes or " - " (the reviewer's two inputs first).
  const wide = " ".repeat(50_000);
  for (const md of [
    `# ${long}x\ry`,
    `Intro.\n## ${long}x\ry`,
    `Intro.\n## Examples${long}\r`,
    `Intro.\n## Foo${wide}: bar\nx`,
    `Intro.\n## Sample${wide}for x\ny`,
    `Intro.\n## Foo${"-".repeat(50_000)}: bar\nx`,
    `Intro.\n## Foo${" - ".repeat(50_000)}bar\nx`,
    `Intro.\n## Sample${wide}for${wide}the first test\ny`,
  ]) {
    const started = performance.now();
    splitProblemDescription(md);
    assert.ok(performance.now() - started < 500, "took too long");
  }
});

// V17 (pass 2): headings with a descriptive tail opened a tab before #533
// and fell into the statement after it. A heading whose head (before its
// first colon or spaced dash) qualifies opens that section whatever the tail
// says, and a qualifying heading may end "for the first test".
const describedHeadings = {
  examples: [
    // Review round 4: interactive problems name their samples "interaction".
    "Sample interaction",
    "Example interaction",
    "Sample Interactions",
    "Example Interaction 1",
    "Sample Input for the first test",
    "Sample Output for the first test",
    "Sample 1 - small case",
    "Sample 2 - large case",
    "Sample 1 \u2013 tiny",
    "Example 3 \u2014 worst case",
    "Sample Input for the 2nd test",
  ],
  constraints: [
    // Review round 4: a comma separates head and tail like a colon.
    "Constraints, Easy Version",
    "Constraints, Hard Version",
    "Time Limit, per test",
    "Time Limit: 2 seconds",
    "Memory Limit: 256 MB",
    "Constraints - Easy Version",
    "Constraints - Hard Version",
    "Limits: a short story",
  ],
  none: [
    "Sorting - Sample Sort",
    "Sorting, Sample Sort",
    "Speed Limits, Part 2",
    "Interaction",
    "Speed Limits: Part 2",
    "Speed Limits",
    "Sample Sort",
    "Counterexamples",
    "Delimiters",
    "Limits of Computation",
    "Example of a Bad Idea",
    "Notes",
    "Input",
    "Input and Output",
    "Explanation",
    "Notes: Sample 1 is tricky",
    "Sample Sort for the first test",
  ],
};

test("a heading with a descriptive tail opens the section its head names (V17)", () => {
  for (const [kind, names] of Object.entries(describedHeadings)) {
    for (const name of names) {
      const s = splitProblemDescription(lines("Intro.", `## ${name}`, "x"));
      const got = s.examples !== "" ? "examples" : s.constraints !== "" ? "constraints" : "none";
      assert.equal(got, kind, `"${name}"`);
    }
  }
  // The first line is the title and never opens a section, tail or not.
  const titled = splitProblemDescription(
    lines("# Time Limit: 2 seconds", "Story.", "## Examples", "1")
  );
  assert.match(titled.statement, /Time Limit: 2 seconds/);
});

// The tester's 76-statement corpus (codex pass 2): every sentinel lands in
// the tab its fixture expects, and in no other.
const corpus = JSON.parse(
  readFileSync(new URL("./statement-corpus.fixture.json", import.meta.url), "utf8")
);
test("the 76-statement corpus puts every sentinel in its tab (V17)", () => {
  assert.equal(corpus.length, 76);
  for (const fixture of corpus) {
    const s = splitProblemDescription(fixture.markdown);
    for (const [token, tab] of Object.entries(fixture.expect)) {
      const found = Object.entries(s)
        .filter(([, text]) => text.includes(token))
        .map(([key]) => key);
      assert.deepEqual(found, [tab], `${fixture.id} ${fixture.name}: ${token}`);
    }
  }
});
