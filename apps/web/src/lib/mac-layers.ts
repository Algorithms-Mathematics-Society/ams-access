/**
 * Tooltips, menus and the voice panel on WebKit: macOS and Linux.
 *
 * The component library shows them with the Popover API (WebKit 17, macOS 14)
 * and places them with CSS anchor positioning (WebKit 26, macOS 26, WebKitGTK
 * 2.50). WebKit comes with the system, so an older one has only the first, or
 * neither: without anchor positioning every layer opens in the top left corner,
 * and without the Popover API the closed ones are never hidden. The first
 * versions with both never finish a style update once an element that holds a
 * layer with `position-try-fallbacks` gets `display: none`, even if the layer
 * is closed (webkit.org/b/299742): finishing an exam or closing a dialog froze
 * the page. So this places every layer on every WebKit, and globals.css takes
 * the library's own placement away for `data-layers`. AccessThemeProvider
 * loads it there, and loading it is what turns it on.
 */

type Box = { left: number; top: number; right: number; bottom: number };

/** One axis of the button: where it starts and ends. */
type Edges = { from: number; to: number };

/** Next to the button, on the wanted side unless only the other one has room. */
function beside({ from, to }: Edges, before: boolean, size: number, room: number) {
  const fitsBefore = from >= size;
  const fitsAfter = to + size <= room;
  const goesBefore = before ? fitsBefore || !fitsAfter : fitsBefore && !fitsAfter;
  const start = goesBefore ? from - size : to;
  if (fitsBefore || fitsAfter) return start;
  // Too big for either side: over the button rather than out of the window,
  // where nobody could reach the rest of it. The start of it wins.
  return Math.max(0, Math.min(start, room - size));
}

/** Along the button: centred, or lined up with one of its ends, inside the window. */
function along({ from, to }: Edges, span: string, size: number, room: number) {
  let start = (from + to - size) / 2;
  if (span.endsWith("end")) start = from;
  else if (span) start = to - size;
  return Math.floor(Math.max(0, Math.min(start, room - size)));
}

/** Top left corner for a layer of this outer size, for the library's `position-area`. */
export function layerSpot(
  area: string,
  button: Box,
  width: number,
  height: number,
  windowWidth: number,
  windowHeight: number
) {
  // An engine that knows the property may put the span first.
  const words = area.replace(/self-/g, "").split(" ");
  const span = words.find((word) => word.startsWith("span-")) ?? "";
  const side = words.find((word) => word !== span) ?? "";
  const before = side.endsWith("start");
  const across = { from: button.left, to: button.right };
  const down = { from: button.top, to: button.bottom };
  return side.startsWith("block")
    ? {
        left: along(across, span, width, windowWidth),
        top: beside(down, before, height, windowHeight),
      }
    : {
        left: beside(across, before, width, windowWidth),
        top: along(down, span, height, windowHeight),
      };
}

// The library writes these on `style`. An engine that does not know the
// properties keeps them as plain values.
type AnchorStyle = CSSStyleDeclaration &
  Partial<Record<"positionAnchor" | "positionArea" | "anchorName", string>>;

/** The button of a layer. The library draws the two next to each other. */
function anchorOf(layer: HTMLElement) {
  const name = (layer.style as AnchorStyle).positionAnchor;
  if (!name) return null;
  const isAnchor = (element: HTMLElement) =>
    (element.style as AnchorStyle | undefined)?.anchorName?.split(", ").includes(name);
  for (let near = layer.parentElement; near; near = near.parentElement) {
    const found = [near, ...near.querySelectorAll<HTMLElement>("*")].find(isAnchor);
    if (found) return found;
  }
  return null;
}

const pixels = (length: string) => Number.parseFloat(length) || 0;

function place(layer: HTMLElement) {
  const area = (layer.style as AnchorStyle).positionArea;
  const anchor = area && anchorOf(layer);
  if (!anchor) return;

  // Measure without the old place, which could squeeze the layer.
  layer.style.inset = "0px auto auto 0px";
  const margin = getComputedStyle(layer);
  const spot = layerSpot(
    area,
    anchor.getBoundingClientRect(),
    layer.offsetWidth + pixels(margin.marginLeft) + pixels(margin.marginRight),
    layer.offsetHeight + pixels(margin.marginTop) + pixels(margin.marginBottom),
    window.innerWidth,
    window.innerHeight
  );

  // Outside the browser's top layer, "fixed" counts from the nearest parent
  // with a filter or a transform, so find out where 0, 0 lies.
  let origin = { left: 0, top: 0 };
  if (!hasPopovers) {
    const box = layer.getBoundingClientRect();
    origin = {
      left: box.left - pixels(margin.marginLeft),
      top: box.top - pixels(margin.marginTop),
    };
  }
  layer.style.inset = `${spot.top - origin.top}px auto auto ${spot.left - origin.left}px`;
}

const { showPopover, hidePopover } = HTMLElement.prototype;
const hasPopovers = typeof showPopover === "function";
const openLayers = new Set<HTMLElement>();

function placeAll() {
  for (const layer of openLayers) {
    // A layer that the browser closed, or that left the page, has no size.
    if (layer.offsetWidth) place(layer);
    else openLayers.delete(layer);
  }
}

// Also runs once before the first paint, after the library's own margins.
const sizes = new ResizeObserver(placeAll);

HTMLElement.prototype.showPopover = function (...args) {
  if (hasPopovers) showPopover.apply(this, args);
  else this.style.display = "block";
  openLayers.add(this);
  sizes.observe(this);
  place(this);
};

HTMLElement.prototype.hidePopover = function () {
  openLayers.delete(this);
  sizes.unobserve(this);
  if (hasPopovers) hidePopover.call(this);
  else this.style.display = "none";
};

/** What the browser does for popover="auto": a press outside closes it. */
function closeOnPressOutside(event: PointerEvent) {
  const target = event.target as Node;
  for (const layer of [...openLayers]) {
    if (layer.getAttribute("popover") !== "auto") continue;
    if (layer.contains(target) || anchorOf(layer)?.contains(target)) continue;
    layer.hidePopover();
    layer.dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
  }
}

addEventListener("resize", placeAll);
addEventListener("scroll", placeAll, true);
document.documentElement.dataset.layers = hasPopovers ? "placed" : "own";
if (!hasPopovers) {
  addEventListener("pointerdown", closeOnPressOutside, true);
}
