import { inflateSync } from "node:zlib";

const SIGNATURE = "89504e470d0a1a0a";
const CHANNELS = { 2: 3, 6: 4 };

/**
 * How many different colours a screenshot has, looking at every `step`th pixel.
 * A page that never painted is one flat colour. Reads the PNG kinds that
 * screenshots come in: 8 or 16 bits, with or without alpha, not interlaced.
 * `inset` leaves out that share of the height or width at each edge.
 */
export function countColours(png, step = 7, { top = 0, bottom = 0, sides = 0 } = {}) {
  if (png.subarray(0, 8).toString("hex") !== SIGNATURE) throw new Error("not a PNG file");
  let header;
  const data = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") header = body;
    if (type === "IDAT") data.push(body);
    at += length + 12;
  }
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [depth, kind, interlace] = [header[8], header[9], header[12]];
  const channels = CHANNELS[kind];
  if (!channels || ![8, 16].includes(depth) || interlace !== 0) {
    throw new Error(`unsupported PNG: depth ${depth}, kind ${kind}, interlace ${interlace}`);
  }
  const pixelBytes = channels * (depth / 8);
  const rowBytes = width * pixelBytes;
  const raw = inflateSync(Buffer.concat(data));
  const colours = new Set();
  let above = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const start = y * (rowBytes + 1);
    const row = unfilter(raw[start], raw.subarray(start + 1, start + 1 + rowBytes), above);
    above = row;
    if (y < height * top || y >= height * (1 - bottom)) continue;
    for (let x = y % step; x < width; x += step) {
      if (x < width * sides || x >= width * (1 - sides)) continue;
      colours.add(row.toString("hex", x * pixelBytes, (x + 1) * pixelBytes));
    }
  }
  return colours.size;

  function unfilter(filter, row, up) {
    for (let i = 0; i < row.length; i++) {
      const left = i >= pixelBytes ? row[i - pixelBytes] : 0;
      const corner = i >= pixelBytes ? up[i - pixelBytes] : 0;
      row[i] += [0, left, up[i], (left + up[i]) >> 1, paeth(left, up[i], corner)][filter];
    }
    return row;
  }
}

function paeth(left, up, corner) {
  const guess = left + up - corner;
  const [a, b, c] = [left, up, corner].map((value) => Math.abs(guess - value));
  if (a <= b && a <= c) return left;
  return b <= c ? up : corner;
}
