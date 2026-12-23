import assert from "node:assert/strict";
import test from "node:test";
import { POINTER_TARGET, usePointer } from "./pointer-checks.mjs";

const ORIGIN = { x: 100, y: 40 };
const RATIO = 1.5;
const LAYOUT = {
  button: { x: 60, y: 30 },
  textStart: { x: 10, y: 80 },
  textEnd: { x: 210, y: 80 },
  scroller: { x: 90, y: 160 },
};

/** A page at `ORIGIN` on a scaled display, whose pointer loses what `broken` names. */
function screen(broken, start = { x: 0, y: 0 }) {
  const calls = [];
  let at = start;
  const state = { moves: 0, left: 0, right: 0, dragMoves: 0, wheels: [], last: null, selected: "" };
  Object.assign(state, { scrolled: 0, enlarged: 1, pixelRatio: RATIO });
  const inPage = ({ x, y }) => ({ x: (x - ORIGIN.x) / RATIO, y: (y - ORIGIN.y) / RATIO });
  const over = (place, spot) => {
    const { x, y } = inPage(place);
    return Math.abs(x - spot.x) < 1 && Math.abs(y - spot.y) < 1;
  };
  return {
    calls,
    async target(action) {
      calls.push(action);
      return { show: LAYOUT, seen: { ...state }, hide: null }[action];
    },
    async pointer(action, place, to) {
      if (action === broken) return;
      // A system reports no movement to where the pointer already is.
      if (place.x !== at.x || place.y !== at.y) {
        Object.assign(state, { last: inPage(place), moves: state.moves + 10 });
        at = place;
      }
      if (action === "click" && over(place, LAYOUT.button)) state.left += 1;
      if (action === "right-click" && over(place, LAYOUT.button)) state.right += 1;
      if (action === "drag" && over(place, LAYOUT.textStart) && over(to, LAYOUT.textEnd)) {
        Object.assign(state, { dragMoves: 9, selected: "x".repeat(30) });
      }
      if (action === "scroll" && over(place, LAYOUT.scroller)) {
        Object.assign(state, { scrolled: 180, wheels: Array(12).fill(15) });
      }
    },
  };
}
const INSIDE = { x: 400, y: 300 };
const use = ({ target, pointer }) =>
  usePointer({ target, pointer, inside: INSIDE, timeoutMs: 600 });

test("a working pointer passes, wherever the page is and however it is scaled", async () => {
  const seen = await use(screen());
  assert.equal(seen.left, 1);
  assert.equal(seen.wheels, 12);
});

test("a pointer that already stands in the middle passes too", async () => {
  assert.equal((await use(screen(undefined, INSIDE))).left, 1);
});

test("each thing a touchpad does is missed when it does not arrive, and the page is tidied up", async () => {
  for (const broken of ["move", "click", "right-click", "drag", "scroll"]) {
    const page = screen(broken);
    await assert.rejects(use(page), /the page saw/, broken);
    assert.equal(page.calls.at(-1), "hide", broken);
  }
});

test("the page's half is a script that can be put into any page", () => {
  assert.doesNotThrow(() => new Function(POINTER_TARGET));
});
