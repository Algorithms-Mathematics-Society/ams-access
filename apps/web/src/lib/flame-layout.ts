/** Pixel layout for the flamegraph. The SVG is drawn 1 unit = 1 CSS pixel, so
 *  text is never scaled and every width below is a real width. */
export const MIN_FRAME_PX = 1;
/** Narrower than this a frame is too thin to aim at, so it is not a tab stop. */
export const MIN_TARGET_PX = 10;
const LABEL_PAD = 6;

/** Where a frame sits inside the zoomed root, in pixels of the container. */
export function frameBox(
  frame: { start: number; value: number },
  root: { start: number; value: number },
  width: number
) {
  return {
    x: ((frame.start - root.start) / root.value) * width,
    width: (frame.value / root.value) * width,
  };
}

/** The symbol identifies a frame and C++ symbols are long, so the tail is
 *  dropped. Empty when not even three characters fit. */
export function fitLabel(name: string, widthPx: number, charPx: number) {
  const room = Math.floor((widthPx - LABEL_PAD) / charPx);
  if (room < 3) return "";
  return name.length <= room ? name : `${name.slice(0, room - 1)}…`;
}

/** Left edge for a card centred on `center`, kept inside the container. */
export function cardLeft(center: number, cardWidth: number, boxWidth: number) {
  return Math.max(0, Math.min(center - cardWidth / 2, boxWidth - cardWidth));
}

/** Label every n-th tick so labels of `labelPx` never touch. The last tick is
 *  always labelled. */
export function tickStep(count: number, spanPx: number, labelPx: number) {
  const gap = count > 1 ? spanPx / (count - 1) : spanPx;
  return Math.max(1, Math.ceil(labelPx / Math.max(gap, 1)));
}
export const showTick = (index: number, count: number, step: number) =>
  (count - 1 - index) % step === 0;
