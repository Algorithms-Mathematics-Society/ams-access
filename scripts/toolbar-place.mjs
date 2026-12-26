// Where the editor's toolbar stands while a notice comes and goes. For the exam
// room and the team round: Submit must not move just when it is pressed.
import assert from "node:assert/strict";

export const TOOLBAR_SIZES = [
  { width: 1366, height: 768 },
  { width: 1280, height: 720 },
  { width: 1024, height: 600 },
];

/** The notice, not the title of the dialog that is ready behind it for a long outage. */
export const reconnecting = (page) =>
  page.locator("div", { hasText: /^Reconnecting to the exam server$/ }).last();

/**
 * Looks at the toolbar now. `first` keeps the places of the first look at each window
 * size, and every later look must find the same, and the output panel as high as it was. `notice` is the open notice, if any.
 */
export async function toolbarStays(page, { first, when, notice }) {
  const { width, height } = page.viewportSize();
  const at = `${when}, ${width}x${height}`;
  const seen = await page.evaluate(() => {
    const box = (element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return [left, top, right, bottom].map(Math.round);
    };
    const name = (one) => one.getAttribute("aria-label") || one.innerText;
    const editor = document.querySelector("[role=region][aria-label='Code editor']");
    const bar = document.getElementById("contest-language").parentElement.parentElement;
    const controls = [...bar.querySelectorAll("button, select")];
    return {
      bar: {
        ...Object.fromEntries(controls.map((one) => [name(one), box(one)])),
        "the output panel": box(document.querySelector(".contest-terminal-panel")),
      },
      covered: controls
        .filter((one) => {
          const [left, top, right, bottom] = box(one);
          return !one.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        })
        .map(name),
      ends: box(bar)[3],
      code: box(editor.querySelector(".cm-editor")),
    };
  });
  assert.deepEqual(seen.covered, [], `${at}: something lies over the toolbar`);
  assert(/Submit/.test(Object.keys(seen.bar).join()), `${at}: ${Object.keys(seen.bar)}`);
  first[`${width}x${height}`] ??= seen.bar;
  assert.deepEqual(
    seen.bar,
    first[`${width}x${height}`],
    `${at}: the toolbar or the output has moved`
  );
  if (!notice) return seen;
  const { y, height: high } = await notice.boundingBox();
  assert(y >= seen.ends, `${at}: the notice lies over the toolbar`);
  assert(y + high <= seen.code[1], `${at}: the notice lies over the code`);
  return seen;
}
