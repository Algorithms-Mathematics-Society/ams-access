import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { countColours } from "./png.mjs";

/** An 8 bit RGB picture from rows of already filtered bytes. */
function png(width, rows, { kind = 2, interlace = 0 } = {}) {
  const chunk = (type, body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, Buffer.from(type), body, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(rows.length, 4);
  header.set([8, kind, 0, 0, interlace], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(rows.flat()))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("counts colours through every row filter", () => {
  const picture = png(2, [
    [0, 10, 10, 10, 20, 20, 20], // as is: 10, 20
    [1, 10, 10, 10, 10, 10, 10], // left: 10, 20
    [2, 0, 0, 0, 10, 10, 10], // up: 10, 30
    [3, 5, 5, 5, 0, 0, 0], // average: 10, 20
    [4, 0, 0, 0, 0, 0, 0], // paeth: 10, 20
  ]);
  assert.equal(countColours(picture, 1), 3);
});

test("a blank window has one colour", () => {
  assert.equal(countColours(png(2, [[0, 1, 2, 3, 1, 2, 3]]), 1), 1);
});

test("leaves out the edges, where a window has colours of its own", () => {
  const row = (...greys) => [0, ...greys.flatMap((grey) => [grey, grey, grey])];
  const picture = png(4, [row(9, 8, 7, 6), row(5, 1, 1, 4), row(3, 1, 1, 2), row(6, 7, 8, 9)]);
  assert.equal(countColours(picture, 1), 9);
  assert.equal(countColours(picture, 1, { top: 0.25, bottom: 0.25, sides: 0.25 }), 1);
});

test("refuses what it cannot read instead of guessing", () => {
  assert.throws(() => countColours(Buffer.from("GIF89a..")), /not a PNG/);
  assert.throws(() => countColours(png(1, [[0, 1, 2, 3]], { interlace: 1 })), /unsupported/);
  assert.throws(() => countColours(png(1, [[0, 1]], { kind: 3 })), /unsupported/);
});
