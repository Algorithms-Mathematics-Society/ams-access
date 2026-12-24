/**
 * Something to point at, and a record of what the page got from the pointer.
 *
 * Lies over whatever page is open: the system tests put it into the real pages
 * (Windows, Linux) and the test page of macOS has it built in. Positions are CSS
 * pixels of the page. `lib/pointer-checks.mjs` turns them into screen positions.
 */
"use strict";

globalThis.pointerTarget = (() => {
  const WORDS = "Pointer pointer pointer pointer";
  let cover;
  let record;
  let parts;
  const typed = () => (record.keys += 1);

  const box = (parent, style, text = "") => {
    const element = document.createElement("div");
    Object.assign(element.style, { position: "absolute", ...style });
    element.textContent = text;
    parent.append(element);
    return element;
  };
  const centre = (element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  };

  function show() {
    hide();
    record = { moves: 0, left: 0, right: 0, dragMoves: 0, wheels: [], keys: 0, last: null };
    cover = box(document.documentElement, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483647",
      background: "#fff",
      color: "#000",
      font: "24px monospace",
      pointerEvents: "auto",
    });
    const button = box(cover, {
      left: "25%",
      top: "25%",
      width: "120px",
      height: "60px",
      background: "#8cf",
    });
    const text = box(cover, { left: "25%", top: "45%", whiteSpace: "nowrap" });
    const line = document.createElement("span");
    line.textContent = WORDS;
    Object.assign(line.style, { userSelect: "text", webkitUserSelect: "text" });
    text.append(line);
    const scroller = box(cover, {
      left: "25%",
      top: "60%",
      width: "300px",
      height: "120px",
      overflow: "auto",
      background: "#eee",
    });
    box(scroller, { position: "static", height: "4000px" }, "Scroll");
    parts = { button, line, scroller };

    const listen = (target, name, heard, options) => target.addEventListener(name, heard, options);
    listen(cover, "mousemove", ({ clientX, clientY, buttons }) => {
      record.moves += 1;
      record.last = { x: clientX, y: clientY };
      if (buttons === 1) record.dragMoves += 1;
    });
    listen(globalThis, "keydown", typed);
    listen(button, "click", ({ isTrusted }) => (record.left += isTrusted ? 1 : 0));
    listen(button, "contextmenu", (event) => {
      event.preventDefault(); // An open menu would take the next click.
      record.right += event.isTrusted ? 1 : 0;
    });
    // Passive: this must not be what makes the page scroll or not.
    listen(scroller, "wheel", ({ deltaY }) => record.wheels.push(deltaY), { passive: true });

    const { left, right, top, bottom } = line.getBoundingClientRect();
    const middle = (top + bottom) / 2;
    return {
      button: centre(button),
      textStart: { x: left + 1, y: middle },
      textEnd: { x: right - 1, y: middle },
      scroller: centre(scroller),
    };
  }

  function seen() {
    return {
      ...record,
      selected: String(getSelection()),
      scrolled: parts.scroller.scrollTop,
      // Other than 1 means that the page itself was enlarged by a pinch.
      enlarged: globalThis.visualViewport?.scale ?? 1,
      pixelRatio: devicePixelRatio,
      // An inactive page gets no movement unless a button is pressed.
      active: document.hasFocus(),
    };
  }

  function hide() {
    getSelection()?.removeAllRanges();
    globalThis.removeEventListener("keydown", typed);
    cover?.remove();
    cover = undefined;
    return null;
  }

  return { show, seen, hide, words: () => WORDS };
})();
