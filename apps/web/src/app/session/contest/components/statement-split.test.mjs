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
