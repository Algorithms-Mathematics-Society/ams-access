import test from "node:test";
import assert from "node:assert/strict";
import { CONTEST_STYLES } from "./workspace-styles.ts";

// Every declaration that applies to a selector, in source order.
const rulesFor = (selector) =>
  [...CONTEST_STYLES.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(",").some((s) => s.trim() === selector))
    .map(([, , body]) => body);
const last = (selector, property) =>
  rulesFor(selector)
    .flatMap((body) => [
      ...body.matchAll(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, "g")),
    ])
    .map((m) => m[1].trim())
    .at(-1);

test("statement tables keep numbers and words whole and scroll sideways instead (D-03)", () => {
  // Paragraphs still break a long unbroken string so it cannot overflow the pane.
  assert.equal(last("[data-contest-page] .pb-body", "overflow-wrap"), "anywhere");
  // Cells must not inherit that: "anywhere" also shrinks their min-content width,
  // so the table never grows past the pane and its horizontal scroll never engages.
  for (const cell of ["[data-contest-page] .pb-body th", "[data-contest-page] .pb-body td"])
    assert.equal(last(cell, "overflow-wrap"), "normal", cell);
  // The scroll container the cells now overflow into.
  assert.equal(last("[data-contest-page] .pb-body table", "overflow-x"), "auto");
  assert.equal(last("[data-contest-page] .pb-body table", "max-width"), "100%");
});
