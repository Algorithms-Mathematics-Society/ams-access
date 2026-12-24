import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, until } from "./process.mjs";

/** The page's half, to be put into a page that does not have it built in. */
export const POINTER_TARGET = readFileSync(
  path.join(import.meta.dirname, "../probe-app/page/pointer-target.js"),
  "utf8"
);

/**
 * Use the page as a hand on a touchpad does: move, click, right click, select
 * text by dragging, scroll in small steps. The system makes the input and the
 * page says what arrived, so anything between the two that keeps the pointer
 * from the candidate fails here.
 *
 * @param target `(action) => result` calls "show", "seen" or "hide" of the page's half
 * @param pointer `(action, from, to?) => evidence` makes real input at screen positions
 * @param inside a screen position that is certainly over the page
 * @param screenPixels how many screen units a CSS pixel has, from the page's pixel ratio
 */
export async function usePointer(options) {
  const { target, pointer, inside, screenPixels = (ratio) => ratio, timeoutMs = 8_000 } = options;
  const seen = async (what, holds) => {
    let last;
    try {
      return await until(
        what,
        async () => {
          last = await target("seen");
          return holds(last) && last;
        },
        { timeoutMs }
      );
    } catch (error) {
      throw new Error(`${error.message}; the page saw ${JSON.stringify(last)}`);
    }
  };

  const layout = await target("show");
  try {
    // A pointer that already stands at `inside`, as on a fresh machine with the
    // exam over the whole screen, would not move at all: go there from beside it.
    const from = await pointer("move", { x: inside.x - 40, y: inside.y - 30 });
    const aside = await seen(`the page sees the pointer move (${JSON.stringify(from)})`, (now) => {
      return now.last;
    });
    await pointer("move", inside);
    let before = aside;
    const { last, pixelRatio } = await seen("the page sees where the pointer ends", (now) => {
      const arrived = now.moves > aside.moves && now.moves === before.moves;
      before = now;
      return arrived;
    });
    // Where the page is on the screen follows from one position known on both sides.
    const unit = screenPixels(pixelRatio);
    const onScreen = ({ x, y }) => ({
      x: Math.round(inside.x + (x - last.x) * unit),
      y: Math.round(inside.y + (y - last.y) * unit),
    });

    await pointer("click", onScreen(layout.button));
    await seen("one click arrives", ({ left }) => left === 1);
    await pointer("right-click", onScreen(layout.button));
    await seen("one right click arrives", ({ right }) => right === 1);
    await pointer("drag", onScreen(layout.textStart), onScreen(layout.textEnd));
    await seen("dragging selects text", ({ selected, dragMoves }) => {
      return selected.length > 20 && dragMoves > 1;
    });
    await pointer("scroll", onScreen(layout.scroller));
    const end = await seen("small wheel turns scroll", ({ scrolled, wheels }) => {
      return scrolled > 0 && wheels.length > 1;
    });
    expect(end.left === 1 && end.right === 1, `more clicks than made: ${JSON.stringify(end)}`);
    expect(end.enlarged === 1, `the page was enlarged: ${end.enlarged}`);
    return { ...end, wheels: end.wheels.length };
  } finally {
    await target("hide");
  }
}
