import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const provider = readFileSync(
  new URL("../components/AccessThemeProvider.tsx", import.meta.url),
  "utf8"
);
const WEBKIT = "Apple Computer, Inc.";
let run = 0;

/** Load the page in a browser of this maker and give back what it holds. */
async function on(vendor, { popover }) {
  const listeners = {};
  class HTMLElement {
    style = {};
    children = [];
    attributes = {};
    parentElement = null;
    getAttribute(name) {
      return this.attributes[name] ?? null;
    }
    querySelectorAll() {
      return this.children.flatMap((c) => [c, ...c.querySelectorAll()]);
    }
    contains(el) {
      return el === this || this.querySelectorAll().includes(el);
    }
    append(...els) {
      for (const el of els) el.parentElement = this;
      this.children.push(...els);
    }
    dispatchEvent(event) {
      this.last = event;
    }
  }
  const native = [];
  if (popover) {
    HTMLElement.prototype.showPopover = () => native.push("show");
    HTMLElement.prototype.hidePopover = () => native.push("hide");
  }
  const page = {
    HTMLElement,
    window: { innerWidth: 1280, innerHeight: 800 },
    navigator: { vendor },
    document: { documentElement: { dataset: {} } },
    ResizeObserver: class {
      observe() {}
      unobserve() {}
    },
    getComputedStyle: () => ({ marginTop: "4px", marginBottom: "4px" }),
    addEventListener: (name, fn) => {
      listeners[name] = fn;
    },
  };
  for (const [name, value] of Object.entries(page))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const needed = provider.match(
    /if \(\s*(typeof window[^;]*?)\)\s*void import\(["']@\/lib\/mac-layers["']\)/
  );
  assert.ok(needed, "the theme provider loads the module");
  if (new Function(`return ${needed[1]}`)()) await import(`./mac-layers.ts?${++run}`);

  // A button at the right of the top bar with its layer beside it, as the library draws them.
  const [bar, button, layer] = [new HTMLElement(), new HTMLElement(), new HTMLElement()];
  bar.append(button, layer);
  button.style.anchorName = "--layer-r1, --layer-r12";
  button.getBoundingClientRect = () => ({
    left: 1000,
    top: 10,
    right: 1040,
    bottom: 42,
    width: 40,
  });
  Object.assign(layer, { offsetWidth: 100, offsetHeight: 24, attributes: { popover: "auto" } });
  // On macOS 12 and 13 a parent with a filter starts 200 px in and 8 px down.
  layer.getBoundingClientRect = () => ({ left: 200, top: 12 });
  Object.assign(layer.style, { positionAnchor: "--layer-r12", positionArea: "self-block-end" });
  return { native, layer, button, bar, listeners, root: page.document.documentElement };
}

test("WebKit: a layer opens under its button, not in the corner", async () => {
  const mac = await on(WEBKIT, { popover: true });
  mac.layer.showPopover();
  assert.deepEqual(mac.native, ["show"]);
  assert.equal(mac.layer.style.inset, "42px auto auto 970px");
  mac.layer.hidePopover();
  assert.deepEqual(mac.native, ["show", "hide"]);
  assert.equal(mac.root.dataset.layers, "placed");
});

test("macOS 12 and 13: closed layers are hidden, open ones show and close on a press outside", async () => {
  const mac = await on(WEBKIT, { popover: false });
  assert.equal(mac.root.dataset.layers, "own");
  assert.match(css, /\[data-layers="own"\] \[popover\] \{\s*display: none;\s*position: fixed;/);
  mac.layer.showPopover();
  assert.equal(mac.layer.style.display, "block");
  assert.equal(mac.layer.style.inset, "34px auto auto 770px");
  mac.listeners.pointerdown({ target: mac.button });
  mac.listeners.pointerdown({ target: mac.layer });
  assert.equal(mac.layer.style.display, "block");
  mac.listeners.pointerdown({ target: mac.bar });
  assert.equal(mac.layer.style.display, "none");
  assert.equal(mac.layer.last.newState, "closed");
});

// With these a hidden parent freezes the page: webkit.org/b/299742.
test("WebKit: the browser's own placement is off for every layer", () => {
  const rule = css.match(/\[data-layers\] \[popover\] \{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /position-area: none !important;/);
  assert.match(rule, /position-try-fallbacks: none !important;/);
});

test("Windows is left alone", async () => {
  const page = await on("Google Inc.", { popover: true });
  assert.deepEqual(page.listeners, {});
  assert.equal(page.root.dataset.layers, undefined);
});

test("a layer keeps the asked side and alignment, and stays inside the window", async () => {
  await on(WEBKIT, { popover: true });
  const { layerSpot } = await import("./mac-layers.ts");
  const at = { left: 100, top: 300, right: 200, bottom: 330 };
  const spot = (area, box = at, w = 60, h = 20) =>
    Object.values(layerSpot(area, box, w, h, 1280, 800));
  assert.deepEqual(spot("self-block-start"), [120, 280]);
  assert.deepEqual(spot("self-block-end span-self-inline-end"), [100, 330]);
  assert.deepEqual(spot("self-block-end span-self-inline-start"), [140, 330]);
  assert.deepEqual(spot("self-inline-start"), [40, 305]);
  assert.deepEqual(spot("self-inline-end span-self-block-end"), [200, 300]);
  assert.deepEqual(spot("span-self-block-end self-inline-end"), [200, 300]);
  // No room above, below, or to the right.
  assert.deepEqual(spot("self-block-start", { ...at, top: 5, bottom: 35 }), [120, 35]);
  assert.deepEqual(spot("self-block-end", { ...at, top: 760, bottom: 790 }), [120, 740]);
  assert.deepEqual(spot("self-block-end", { ...at, left: 1240, right: 1280 }), [1220, 330]);
  // No room on either side: over the button, never out of the window.
  assert.deepEqual(spot("self-block-end", at, 60, 480), [120, 320]);
  assert.deepEqual(spot("self-block-start", at, 60, 480), [120, 0]);
  assert.deepEqual(spot("self-block-end", at, 60, 900), [120, 0]);
  assert.deepEqual(spot("self-inline-end", { ...at, left: 600, right: 700 }, 700), [580, 305]);
  // A menu that the library pulls up over its button counts with that margin.
  assert.deepEqual(spot("self-block-end", { ...at, top: 760, bottom: 790 }, 60, -90), [120, 790]);
});
