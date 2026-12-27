// Where the editor's toolbar stands while a notice comes and goes. For the exam
// room and the team round: Submit must not move just when it is pressed.
import assert from "node:assert/strict";

export const TOOLBAR_SIZES = [
  { width: 1366, height: 768 },
  { width: 1280, height: 720 },
  { width: 1024, height: 600 },
];
/**
 * So narrow that the parts of the room stand below each other, and the room scrolls. A scene
 * of its own: when the window grows from here, the editor is a small strip for a moment, and
 * the output panel gives way to it and stays smaller. The window of an exam does not grow.
 */
export const TOOLBAR_NARROW = [{ width: 800, height: 500 }];

/** The notice, not the title of the dialog that is ready behind it for a long outage. */
export const reconnecting = (page) =>
  page.locator("div", { hasText: /^Reconnecting to the exam server$/ }).last();

/**
 * Looks at the toolbar now. `first` keeps the places of the first look at each window
 * size, and every later look must find the same, and the output panel as high as it was. `notice` is the open notice, if any.
 * Heights are counted from the start of the room, also where it is scrolled.
 */
export async function toolbarStays(page, { first, when, notice }) {
  const { width, height } = page.viewportSize();
  const at = `${when}, ${width}x${height}`;
  // The parts of the room take their new width within a fifth of a second.
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((one) => one instanceof CSSTransition)
        .map((one) => one.finished)
    )
  );
  const seen = await page.evaluate(() => {
    const room = document.querySelector(".contest-body");
    const place = (element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return [left, top, right, bottom].map(Math.round);
    };
    const box = (element) => {
      const [left, top, right, bottom] = place(element);
      const scrolled = Math.round(room.scrollTop);
      return [left, top + scrolled, right, bottom + scrolled];
    };
    const name = (one) => one.getAttribute("aria-label") || one.innerText;
    const editor = document.querySelector("[role=region][aria-label='Code editor']");
    const bar = document.getElementById("contest-language").parentElement.parentElement;
    const notices = editor.querySelector("[data-room-notices]");
    const controls = [...bar.querySelectorAll("button, select")];
    bar.scrollIntoView({ block: "nearest", behavior: "instant" });
    return {
      bar: {
        ...Object.fromEntries(controls.map((one) => [name(one), box(one)])),
        "the output panel": box(document.querySelector(".contest-terminal-panel")),
      },
      covered: controls
        .filter((one) => {
          const [left, top, right, bottom] = place(one);
          return !one.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        })
        .map(name),
      ends: box(bar)[3],
      scrolled: Math.round(room.scrollTop),
      code: box(editor.querySelector(".cm-editor")),
      noticesEnd: box(notices)[3],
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
  const { y: shown, height: high } = await notice.boundingBox();
  const y = shown + seen.scrolled;
  // What the notices' own scrolling cuts off does not lie over anything.
  const end = Math.min(y + high, seen.noticesEnd);
  assert(y >= seen.ends, `${at}: the notice lies over the toolbar`);
  assert(end <= seen.code[1], `${at}: the notice lies over the code`);
  return seen;
}
