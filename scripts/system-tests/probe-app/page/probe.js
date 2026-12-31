/**
 * The page of the test build. Not every system web view can be driven from
 * outside, so this page asks the test for one command after the other over
 * loopback, runs it through the same bridge the real pages use, and sends back
 * the outcome.
 *
 * It is compiled in only by `tauri build --config tauri.probe.conf.json`. The
 * Rust code is the shipped code; no release build contains this file.
 */
"use strict";

const CHANNEL = "http://localhost:47615";
const PAGE_ID = crypto.randomUUID();

function show(text) {
  document.getElementById("state").textContent = text;
}

async function send(path, body) {
  const response = await fetch(`${CHANNEL}${path}`, {
    method: "POST",
    body: JSON.stringify({ page: PAGE_ID, ...body }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response;
}

let lastPress = null;
// Whoever cancels "pointerdown" keeps "mousedown" from coming. macOS sends only the latter
// for the buttons on the side of a mouse.
for (const name of ["pointerdown", "mousedown"])
  addEventListener(name, ({ button, target }) => (lastPress = { button, id: target.id }), true);

// A page may copy only when a person has just clicked or typed.
addEventListener("click", ({ target }) => {
  if (target.id === "copy") navigator.clipboard.writeText("copied in the exam").catch(show);
});

/** The middle of an element, in physical pixels of the screen. */
function place({ selector }) {
  const box = document.querySelector(selector).getBoundingClientRect();
  // A frame, if the window's size counts one, is as wide at the sides as below.
  const frame = (outerWidth - innerWidth) / 2;
  const left = screenX + frame;
  const top = screenY + outerHeight - innerHeight - frame;
  const pixels = (length) => Math.round(length * devicePixelRatio);
  return { x: pixels(left + box.x + box.width / 2), y: pixels(top + box.y + box.height / 2) };
}

const ACTIONS = {
  invoke: ({ command, args }) => window.__TAURI__.core.invoke(command, args),
  store: ({ key, value }) => localStorage.setItem(key, value),
  recall: ({ key }) => localStorage.getItem(key),
  place,
  lastPress: () => lastPress,
  valueOf: ({ selector }) => document.querySelector(selector).value,
  pointerTarget: ({ step }) => globalThis.pointerTarget[step](),
};

async function execute({ id, action, ...details }) {
  try {
    const value = await ACTIONS[action](details);
    return { id, ok: true, value: value ?? null };
  } catch (error) {
    return { id, ok: false, error: typeof error === "string" ? error : String(error) };
  }
}

/**
 * An answer that is lost would look like an app that gives none. The engine breaks
 * off requests when a network of the computer comes or goes, also on loopback.
 */
async function deliver(result) {
  for (;;) {
    try {
      return await send("/result", result);
    } catch (error) {
      show(`Sending the answer again: ${error}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function serve() {
  await send("/hello", {
    href: location.href,
    userAgent: navigator.userAgent,
    bridge: typeof window.__TAURI__?.core?.invoke,
  });
  show("Connected");
  for (;;) {
    const task = await (await send("/next", {})).json();
    if (!task) continue;
    show(task.command ?? task.action);
    await deliver(await execute(task));
  }
}

async function main() {
  for (;;) {
    try {
      await serve();
    } catch (error) {
      show(`Waiting for the test: ${error}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

void main();
