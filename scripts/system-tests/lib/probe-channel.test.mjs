import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { openProbeChannel, PROBE_PORT } from "./probe-channel.mjs";

const PAGE = readFileSync(path.join(import.meta.dirname, "../probe-app/page/probe.js"), "utf8");

/** Run the real page script against a stand-in for the app's command bridge. */
function openPage(port, commands, stored = new Map(), { request = fetch, ...more } = {}) {
  const state = {};
  let open = true;
  const invoke = async (command, args) => {
    if (!(command in commands)) throw `unknown command ${command}`;
    return commands[command](args);
  };
  vm.runInNewContext(PAGE.replace(String(PROBE_PORT), String(port)), {
    crypto,
    location: { href: "tauri://localhost" },
    navigator: { userAgent: "test" },
    localStorage: {
      setItem: (key, value) => void stored.set(key, value),
      getItem: (key) => stored.get(key) ?? null,
    },
    document: { getElementById: () => state },
    window: { __TAURI__: { core: { invoke } } },
    addEventListener: () => {},
    // A closed page makes no more requests and never wakes up again.
    fetch: (...args) => (open ? request(...args) : new Promise(() => {})),
    setTimeout,
    ...more,
  });
  return { state, close: () => (open = false) };
}

test("carries commands to the page and results back", async () => {
  const channel = await openProbeChannel({ port: 0, pollMs: 100 });
  const page = openPage(channel.port, {
    get_platform: () => ({ os: "macos" }),
    double: ({ value }) => value * 2,
    nothing: () => undefined,
  });
  try {
    const hello = await channel.nextPage(0);
    assert.equal(hello.href, "tauri://localhost");
    assert.equal(hello.bridge, "function");
    assert.deepEqual(await channel.invoke("get_platform"), { os: "macos" });
    assert.equal(await channel.invoke("double", { value: 21 }), 42);
    assert.equal(await channel.invoke("nothing"), null);
    await assert.rejects(channel.invoke("missing"), /unknown command missing/);
  } finally {
    page.close();
    await channel.close();
  }
});

test("a value kept by one page can be read by the next one", async () => {
  const channel = await openProbeChannel({ port: 0, pollMs: 50 });
  const stored = new Map();
  try {
    const first = openPage(channel.port, {}, stored);
    await channel.nextPage(0);
    assert.equal(await channel.recall("draft"), null);
    await channel.store("draft", "kept");
    first.close();
    const second = openPage(channel.port, {}, stored);
    await channel.nextPage(1);
    assert.equal(await channel.recall("draft"), "kept");
    second.close();
  } finally {
    await channel.close();
  }
});

test("the page says where an element is on the screen, and what was pressed", async () => {
  const channel = await openProbeChannel({ port: 0, pollMs: 50 });
  let press;
  const box = { x: 10, y: 20, width: 100, height: 40 };
  const page = openPage(channel.port, {}, new Map(), {
    // A window with a frame of 8 and a title bar of 30, at 150 percent.
    ...{ screenX: 200, screenY: 100, innerWidth: 800, innerHeight: 600 },
    ...{ outerWidth: 816, outerHeight: 638, devicePixelRatio: 1.5 },
    addEventListener: (name, listener) => name === "mousedown" && (press = listener),
    pointerTarget: { seen: () => ({ left: 1 }) },
    document: {
      getElementById: () => ({}),
      querySelector: () => ({ getBoundingClientRect: () => box, value: "Some text" }),
    },
  });
  try {
    await channel.nextPage(0);
    assert.deepEqual(await channel.place("#answer"), { x: 402, y: 255 });
    assert.equal(await channel.lastPress(), null);
    press({ button: 2, target: { id: "answer" } });
    assert.deepEqual(await channel.lastPress(), { button: 2, id: "answer" });
    assert.deepEqual(await channel.pointerTarget("seen"), { left: 1 });
    assert.equal(await channel.valueOf("#answer"), "Some text");
  } finally {
    page.close();
    await channel.close();
  }
});

test("no connection to the page outlives its answer", async () => {
  const channel = await openProbeChannel({ port: 0 });
  try {
    const url = `http://localhost:${channel.port}/hello`;
    const answer = await fetch(url, { method: "POST", body: "{}" });
    assert.equal(answer.headers.get("connection"), "close");
  } finally {
    await channel.close();
  }
});

test("a restarted app is a new page, and a lost command does not reach it", async () => {
  const channel = await openProbeChannel({ port: 0, pollMs: 50 });
  const seen = [];
  const commands = { note: ({ text }) => seen.push(text) };
  try {
    await assert.rejects(channel.invoke("note", { text: "lost" }, 100), /no answer within 100 ms/);
    const first = openPage(channel.port, commands);
    await channel.nextPage(0);
    await channel.invoke("note", { text: "one" });
    first.close();
    const pages = channel.pageCount();
    const second = openPage(channel.port, commands);
    await channel.nextPage(pages);
    second.close();
    assert.deepEqual(seen, ["one"]);
  } finally {
    await channel.close();
  }
});

/** A `fetch` that breaks off once: before the request arrives, or before its answer does. */
function breaksOnce(path, when) {
  let whole = false;
  return async (url, options) => {
    if (whole || !url.endsWith(path)) return fetch(url, options);
    whole = true;
    if (when === "after") await fetch(url, options);
    throw new TypeError("Failed to fetch");
  };
}

for (const [what, path, when] of [
  ["an answer that is lost on the way", "/result", "before"],
  ["an answer that arrived, but not its receipt", "/result", "after"],
  ["a command that is lost on the way", "/next", "after"],
])
  test(`${what} is sent again, by the same page`, async () => {
    const channel = await openProbeChannel({ port: 0, pollMs: 2_000 });
    const ran = [];
    const asked = channel.invoke("note", { text: "once" }, 5_000);
    const page = openPage(channel.port, { note: ({ text }) => ran.push(text) }, new Map(), {
      request: breaksOnce(path, when),
    });
    try {
      assert.equal(await asked, 1);
      assert.equal(await channel.invoke("note", { text: "twice" }, 5_000), 2);
      assert.deepEqual(ran, ["once", "twice"], "each command runs once");
      assert.equal(channel.pageCount(), 1);
    } finally {
      page.close();
      await channel.close();
    }
  });

test("an app that ends in the middle of a request does not end the test", async () => {
  const channel = await openProbeChannel({ port: 0, pollMs: 100 });
  try {
    const socket = net.connect(channel.port, "localhost");
    socket.on("error", () => {});
    const head = "POST /hello HTTP/1.1\r\nhost: localhost\r\ncontent-length: 100\r\n\r\n";
    await new Promise((resolve) => socket.write(`${head}{"half`, resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(channel.pageCount(), 0);
  } finally {
    await channel.close();
  }
});

test("an action without details names itself when no answer comes", async () => {
  const channel = await openProbeChannel({ port: 0 });
  try {
    await assert.rejects(channel.lastPress(50), /^Error: lastPress: no answer.*never fetched/);
  } finally {
    await channel.close();
  }
});
