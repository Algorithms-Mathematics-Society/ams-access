/**
 * What a person would see or miss on the screen that is open now: something that is cut,
 * covered, out of reach, too small, or not readable. Shared by the browser scripts, so
 * that every screen is held to the same rules. No rules of taste.
 */

/** Runs inside the page. Returns `[{ rule, what, detail }]`. */
export function layoutProbe() {
  const found = [];
  const nameOf = (element) =>
    (
      element.getAttribute("aria-label") ||
      element.innerText ||
      element.title ||
      element.labels?.[0]?.textContent ||
      element.placeholder ||
      ""
    )
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 50);
  const add = (rule, element, detail) =>
    found.push({ rule, what: `${element.tagName.toLowerCase()} "${nameOf(element)}"`, detail });

  // An open window owns the screen: what lies behind it is covered on purpose.
  const WINDOWS = "dialog[open],[role=dialog][aria-modal=true],[role=alertdialog]";
  const modal = [...document.querySelectorAll(WINDOWS)]
    .filter((one) => one.getClientRects().length)
    .at(-1);
  const root = modal ?? document.body;
  const all = (selector) => [...root.querySelectorAll(selector)];
  const visible = (element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    !element.closest("[inert],[aria-hidden=true]:not([data-room-notices]),nextjs-portal");

  const width = (box) => box.right - box.left;
  const height = (box) => box.bottom - box.top;
  const meet = (a, b) => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });
  const screen = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const AXES = [
    ["overflowX", "left", "right"],
    ["overflowY", "top", "bottom"],
  ];
  /** The part of a box that shows now, and the part that shows after scrolling. */
  const shown = (element, { left, top, right, bottom }) => {
    let now = { left, top, right, bottom };
    const ever = { ...now };
    const scrolls = {};
    let dots = false;
    for (let at = element; at && at !== document.documentElement; at = at.parentElement) {
      const style = getComputedStyle(at);
      const clamp = style.webkitLineClamp;
      if (style.textOverflow === "ellipsis" || (clamp && clamp !== "none")) dots = true;
      const outer = at.getBoundingClientRect();
      const box = { left: outer.left + at.clientLeft, top: outer.top + at.clientTop };
      box.right = box.left + at.clientWidth;
      box.bottom = box.top + at.clientHeight;
      for (const [overflow, low, high] of AXES) {
        if (!at.clientWidth || style.display === "inline" || style[overflow] === "visible")
          continue;
        now[low] = Math.max(now[low], box[low]);
        now[high] = Math.min(now[high], box[high]);
        if (/auto|scroll/.test(style[overflow])) {
          scrolls[overflow] = true;
          [ever[low], ever[high]] = [box[low], box[high]];
        } else if (!scrolls[overflow]) {
          ever[low] = Math.max(ever[low], box[low]);
          ever[high] = Math.min(ever[high], box[high]);
        }
      }
      if (style.position === "fixed" || at === modal) break;
    }
    now = meet(now, screen);
    const limits = meet(ever, screen);
    // The page itself may be scrolled down, and is never scrolled to the side.
    if (!scrolls.overflowX) [ever.left, ever.right] = [limits.left, limits.right];
    if (modal && !scrolls.overflowY) [ever.top, ever.bottom] = [limits.top, limits.bottom];
    return { now, ever, scrolls, dots };
  };

  const page = document.documentElement;
  if (page.scrollWidth > innerWidth + 1)
    found.push({ rule: "page-overflow", what: "page", detail: `${page.scrollWidth} px wide` });

  // A part that got no height: it still scrolls, but shows no line of what is in it.
  for (const part of all("*")) {
    const lost = part.scrollHeight - part.clientHeight;
    if (part.clientHeight > 20 || lost < 20 || part.offsetWidth < 100 || !visible(part)) continue;
    if (/auto|scroll/.test(getComputedStyle(part).overflowY))
      add("no-height", part, `${part.clientHeight} of ${part.scrollHeight} px`);
  }

  // A list that is set in shows marks, or its items bring their own.
  for (const list of all("ul,ol")) {
    const style = getComputedStyle(list);
    const side = (name) => parseFloat(style[`padding${name}`]) + parseFloat(style[`margin${name}`]);
    const item = [...list.children].find((one) => one.tagName === "LI" && visible(one));
    if (!item || side("Left") - side("Right") < 16) continue;
    const { display, listStyleType, listStyleImage } = getComputedStyle(item);
    const marks =
      display === "list-item" && (listStyleType !== "none" || listStyleImage !== "none");
    const drawn = !/^(none|normal)$/.test(getComputedStyle(item, "::before").content);
    if (!marks && !drawn && !item.querySelector("svg,img"))
      add("no-marks", list, `${list.children.length} items`);
  }

  const CONTROLS =
    "button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=switch],[role=tab],[role=combobox]";
  const big = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };
  const controls = all(CONTROLS).filter((one) => visible(one) && big(one));
  const related = (a, b) => a.contains(b) || b.contains(a);
  /** Open for a moment, by the student: a menu, a list, a hint. */
  const PASSING = "[popover],[role=tooltip],[role=menu],[role=listbox]";
  for (const control of controls) {
    const box = control.getBoundingClientRect();
    const { now, ever } = shown(control, box);
    if (!nameOf(control)) add("no-name", control, control.outerHTML.slice(0, 120));
    if (width(ever) < box.width - 3 || height(ever) < box.height - 3)
      add("control-cut", control, `${Math.round(width(ever))}x${Math.round(height(ever))} left`);
    if (width(now) > 4 && height(now) > 4 && !control.disabled) {
      const [x, y] = [(now.left + now.right) / 2, (now.top + now.bottom) / 2];
      const hit = document.elementFromPoint(x, y);
      const label = [...(control.labels ?? [])].some((one) => one.contains(hit));
      const passes = getComputedStyle(control).pointerEvents === "none";
      if (hit && !related(control, hit) && !label && !passes && !hit.closest(PASSING))
        add("covered", control, `by ${hit.tagName.toLowerCase()} "${nameOf(hit)}"`);
    }
    // A small target is fine with free space around it. A mark in a chart is as large
    // as its value.
    if (control.closest("svg")) continue;
    const [x, y] = [Math.max(0, 24 - box.width) / 2, Math.max(0, 24 - box.height) / 2];
    if (!x && !y) continue;
    const around = { left: box.left - x, right: box.right + x };
    Object.assign(around, { top: box.top - y, bottom: box.bottom + y });
    const near = controls.find((other) => {
      const both = meet(other.getBoundingClientRect(), around);
      return other !== control && !related(other, control) && width(both) > 0 && height(both) > 0;
    });
    if (near) add("small-target", control, `beside "${nameOf(near)}"`);
  }

  const pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const colours = new Map();
  const rgba = (colour) => {
    if (!colours.has(colour)) {
      pen.clearRect(0, 0, 1, 1);
      pen.fillStyle = colour;
      pen.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
      colours.set(colour, [r, g, b, a / 255]);
    }
    return colours.get(colour);
  };
  const over = ([r, g, b, a], under) =>
    [r, g, b].map((value, i) => value * a + under[i] * (1 - a)).concat(1);
  const light = (colour) =>
    colour
      .slice(0, 3)
      .map((value) => value / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  /** What lies behind the text, and how solid it is. Null: a picture. */
  const ground = (element) => {
    const layers = [];
    let opacity = 1;
    for (let at = element; at; at = at === modal ? null : at.parentElement) {
      const style = getComputedStyle(at);
      opacity *= Number(style.opacity);
      if (style.backgroundImage !== "none") {
        // A gradient counts with its first colour: enough to find text nobody can read.
        const first = /^[a-z]+-gradient\(.*?((rgb|oklch|color)a?\([^)]*\))/.exec(
          style.backgroundImage
        );
        if (!first) return null;
        layers.push(rgba(first[1]));
      }
      layers.push(rgba(style.backgroundColor));
    }
    if (modal) layers.push(rgba(getComputedStyle(document.body).backgroundColor));
    return {
      opacity,
      colour: layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255, 1]),
    };
  };

  const texts = [];
  for (const element of all("*")) {
    if (element.closest("svg,.katex,script,style,noscript,.cm-content") || !visible(element))
      continue;
    const own = [...element.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own.length || !big(element)) continue;
    const range = document.createRange();
    range.setStartBefore(own[0]);
    range.setEndAfter(own.at(-1));
    const box = range.getBoundingClientRect();
    const { now, ever, scrolls, dots } = shown(element, box);
    const style = getComputedStyle(element);
    const size = parseFloat(style.fontSize);
    if (size < 12) add("small-text", element, `${size}px`);
    // A line is higher than its letters: a few pixels of it are nothing.
    const cutX = !scrolls.overflowX && box.width - width(ever) > 2;
    const cutY = !scrolls.overflowY && box.height - height(ever) > Math.max(3, size * 0.3);
    if ((cutX || cutY) && !(dots && element.closest("[title],[aria-label]")))
      add("text-cut", element, `${Math.round(width(ever))} of ${Math.round(box.width)} px`);
    if (width(now) > 3 && height(now) > 3)
      texts.push({ element, now, lines: [...range.getClientRects()] });

    const behind = element.closest(":disabled,[aria-disabled=true]") ? null : ground(element);
    if (!behind) continue;
    const [r, g, b, a] = rgba(style.color);
    const [front, back] = [over([r, g, b, a * behind.opacity], behind.colour), behind.colour];
    const [low, high] = [light(front), light(back)].sort((one, two) => one - two);
    const ratio = (high + 0.05) / (low + 0.05);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) add("contrast", element, ratio.toFixed(2));
  }
  texts.forEach((one, i) => {
    for (const two of texts.slice(i + 1)) {
      const both = meet(one.now, two.now);
      if (width(both) <= 3 || height(both) <= 4 || related(one.element, two.element)) continue;
      if ([one, two].some(({ element }) => element.closest(PASSING))) continue;
      const touch = one.lines.some((a) =>
        two.lines.some((b) => {
          const part = meet(meet(a, b), both);
          return width(part) > 3 && height(part) > 4;
        })
      );
      if (touch) add("text-overlap", one.element, `with "${nameOf(two.element)}"`);
    }
  });

  // A notice that lets the pointer through is not what lies there: look for it by its place.
  const MESSAGES = "[role=status],[role=alert],[data-room-notices]";
  for (const notice of document.querySelectorAll(MESSAGES)) {
    const box = notice.getBoundingClientRect();
    if (getComputedStyle(notice).position !== "fixed" || width(box) < 40 || height(box) < 20)
      continue;
    const under = [...document.querySelectorAll(`${CONTROLS},${MESSAGES}`)].filter((other) => {
      if (
        related(notice, other) ||
        !big(other) ||
        !other.checkVisibility({ visibilityProperty: true })
      )
        return false;
      const part = meet(shown(other, other.getBoundingClientRect()).now, box);
      return width(part) > 4 && height(part) > 4;
    });
    if (under.length) add("notice-hides", notice, under.map(nameOf).join(" | ").slice(0, 200));
  }
  return found;
}

/** The findings as lines of text, each one once. */
export async function audit(page) {
  // A list or a window that is still fading in has no colours of its own yet.
  await page.evaluate(() => {
    const moves = document
      .getAnimations()
      .filter((one) => one.effect?.getComputedTiming().endTime < 2000);
    const ends = Promise.allSettled(moves.map((one) => one.finished));
    return Promise.race([ends, new Promise((done) => setTimeout(done, 2000))]).then(() => {});
  });
  const found = await page.evaluate(layoutProbe);
  return [...new Set(found.map(({ rule, what, detail }) => `${rule}: ${what} (${detail})`))];
}
