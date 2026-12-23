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

const ACTIONS = {
  invoke: ({ command, args }) => window.__TAURI__.core.invoke(command, args),
  store: ({ key, value }) => localStorage.setItem(key, value),
  recall: ({ key }) => localStorage.getItem(key),
};

async function execute({ id, action, ...details }) {
  try {
    const value = await ACTIONS[action](details);
    return { id, ok: true, value: value ?? null };
  } catch (error) {
    return { id, ok: false, error: typeof error === "string" ? error : String(error) };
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
    await send("/result", await execute(task));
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
