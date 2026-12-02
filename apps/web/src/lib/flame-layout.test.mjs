import { strict as assert } from "node:assert";
import { cardLeft, fitLabel, frameBox, showTick, tickStep } from "./flame-layout.ts";

const root = { start: 100, value: 50 };
// A zoomed frame fills the width; a child of it keeps its share.
assert.deepEqual(frameBox(root, root, 800), { x: 0, width: 800 });
assert.deepEqual(frameBox({ start: 125, value: 25 }, root, 800), { x: 400, width: 400 });
// Truncation follows pixels, not frame counts.
assert.equal(fitLabel("solve", 200, 7), "solve");
assert.equal(fitLabel("solve_everything", 56, 7), "solve_…");
assert.equal(fitLabel("solve", 20, 7), "");
// The card stays inside a container narrower than itself and at both edges.
assert.equal(cardLeft(10, 200, 150), 0);
assert.equal(cardLeft(10, 100, 400), 0);
assert.equal(cardLeft(395, 100, 400), 300);
assert.equal(cardLeft(200, 100, 400), 150);
// Thinned ticks never crowd, and the newest is kept.
assert.equal(tickStep(30, 540, 28), 2);
assert.equal(tickStep(5, 540, 28), 1);
const shown = [...Array(30).keys()].filter((i) => showTick(i, 30, 2));
assert.equal(shown.at(-1), 29);
assert.equal(shown.length, 15);
