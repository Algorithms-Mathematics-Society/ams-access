import http from "node:http";
import { until } from "./process.mjs";

/** Fixed, because the content security policy of the test build names it. */
export const PROBE_PORT = 47615;
const POLL_MS = 10_000;

/** What the page sent, or null when the app ended in the middle of it. */
async function wholeBody(request) {
  const chunks = [];
  try {
    for await (const chunk of request) chunks.push(chunk);
  } catch (error) {
    if (error.code === "ECONNRESET") return null;
    throw error;
  }
  return Buffer.concat(chunks).toString();
}

/**
 * The test's end of the probe page. The page polls for commands, so a command
 * waits here until the page fetches it, and its result comes back the same way.
 *
 * On Windows the page is http://tauri.localhost and this server is on loopback.
 * Chrome asks a person before it lets a page do that (Local Network Access).
 * WebView2 has the same check, off by default up to and including Runtime 159.
 * If no page connects on a newer one, look there first:
 * https://github.com/MicrosoftEdge/WebView2Announcements/issues/126
 */
export async function openProbeChannel({ port = PROBE_PORT, pollMs = POLL_MS } = {}) {
  const pages = [];
  const queue = [];
  /** Handed to a page and not answered yet: [page, task]. */
  let given = [];
  const waiting = new Map();
  let wake = () => {};
  let lastId = 0;
  /** What came and went, with times: the page itself says nothing when it stops. */
  const notes = [];
  const note = (what, more) => {
    const one = { at: Date.now(), what, ...more };
    notes.push(one);
    if (notes.length > 2_000) notes.shift();
    return one;
  };

  const nextTask = async (page, request) => {
    if (queue.length === 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    // A page that was closed while it waited must not swallow a command.
    if (request.socket.destroyed) return null;
    const task = queue.shift() ?? null;
    if (task) given.push([page, task]);
    return task;
  };

  /**
   * A page says hello again when a request of its own broke off. It keeps an answer
   * until it is delivered, so what it has not answered by then never reached it.
   */
  const hello = (body) => {
    if (!pages.some(({ page }) => page === body.page)) return void pages.push(body);
    console.error(`the page ${body.page} lost a request and is back`);
    const lost = given.filter(([page, task]) => page === body.page && waiting.has(task.id));
    given = given.filter(([page]) => page !== body.page);
    queue.unshift(...lost.map(([, task]) => task));
  };

  const routes = {
    "/hello": async (body) => hello(body),
    "/next": async ({ page }, request) => nextTask(page, request),
    "/result": async ({ id, ok, value, error }) => {
      const settle = waiting.get(id);
      waiting.delete(id);
      given = given.filter(([, task]) => task.id !== id);
      if (ok) settle?.resolve(value);
      else settle?.reject(new Error(error));
    },
  };

  const server = http.createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    // Each request on a connection of its own: the network lockdown of macOS cuts
    // connections that were open before it, and with one the answer would be lost.
    response.setHeader("connection", "close");
    const route = routes[request.url];
    const noted = note(request.url);
    response.on("close", () => {
      noted.closed = Date.now();
      noted.answered = response.writableFinished;
    });
    if (request.method !== "POST" || !route) return response.writeHead(404).end();
    const body = await wholeBody(request);
    if (body === null) return;
    const answer = await route(JSON.parse(body), request);
    if (answer) noted.task = `${answer.id} ${answer.action}`;
    response.end(JSON.stringify(answer ?? null));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // The page says "localhost", which macOS may try as ::1 first.
    server.listen(port, "localhost", resolve);
  });

  const ask = (action, details = {}, timeoutMs = 45_000) => {
    const id = ++lastId;
    note("asked", { task: `${id} ${action}` });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        const unsent = queue.findIndex((task) => task.id === id);
        if (unsent >= 0) queue.splice(unsent, 1);
        const state = unsent >= 0 ? "never fetched by the page" : "fetched, but no result came";
        reject(
          new Error(
            `${details.command ?? action}: no answer within ${timeoutMs} ms (${state}, ${pages.length} pages)`
          )
        );
      }, timeoutMs);
      const settle = (finish) => (outcome) => {
        clearTimeout(timer);
        finish(outcome);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      queue.push({ id, action, ...details });
      wake();
    });
  };

  return {
    port: server.address().port,
    /** The next page to connect that was not there before; its first words. */
    nextPage: (seen = pages.length, timeoutMs = 60_000) =>
      until("the app's page connects", () => pages[seen], { timeoutMs }),
    pageCount: () => pages.length,
    notes: () => notes,
    /** Run one app command from the page and return what it returned. */
    invoke: (command, args = {}, timeoutMs) => ask("invoke", { command, args }, timeoutMs),
    /** Keep a value in the page's storage, where the app's real page keeps its own. */
    store: (key, value) => ask("store", { key, value }),
    recall: (key) => ask("recall", { key }),
    /** The middle of an element, in physical pixels of the screen. */
    place: (selector) => ask("place", { selector }),
    /** The mouse button the page saw go down last, and the id of what was under it. */
    lastPress: (timeoutMs) => ask("lastPress", {}, timeoutMs),
    /** What stands in a text field. */
    valueOf: (selector) => ask("valueOf", { selector }),
    /** "show", "seen" or "hide" of the page's pointer-target.js. */
    pointerTarget: (step) => ask("pointerTarget", { step }),
    close: () =>
      new Promise((resolve) => {
        wake();
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
