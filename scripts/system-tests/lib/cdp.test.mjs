import assert from "node:assert/strict";
import test from "node:test";
import { pageOver } from "./cdp.mjs";

/** A debugger that answers with what `reply` returns. */
function debuggerSocket(reply) {
  const socket = new EventTarget();
  socket.sent = [];
  socket.send = (text) => {
    const request = JSON.parse(text);
    socket.sent.push(request);
    const answer = reply(request);
    if (!answer) return;
    const message = new Event("message");
    message.data = JSON.stringify({ id: request.id, ...answer });
    queueMicrotask(() => socket.dispatchEvent(message));
  };
  socket.close = () => socket.dispatchEvent(new Event("close"));
  return socket;
}

test("runs an app command through the page's bridge", async () => {
  const socket = debuggerSocket(() => ({ result: { result: { value: true } } }));
  assert.equal(await pageOver(socket).invoke("lock_desktop", { a: 'x"y' }), true);
  const [{ method, params }] = socket.sent;
  assert.equal(method, "Runtime.evaluate");
  assert.equal(params.awaitPromise, true);
  assert.equal(params.expression, 'window.__TAURI__.core.invoke("lock_desktop", {"a":"x\\"y"})');
});

test("a refused command is an error with the app's own words", async () => {
  const thrown = { exceptionDetails: { text: "Uncaught", exception: { value: "not now" } } };
  const socket = debuggerSocket(() => ({ result: { result: {}, ...thrown } }));
  await assert.rejects(pageOver(socket).invoke("quit"), /not now/);
});

test("a protocol error and a page that goes away both end the wait", async () => {
  const failing = debuggerSocket(() => ({ error: { message: "no such method" } }));
  await assert.rejects(pageOver(failing).screenshot(), /no such method/);
  const silent = debuggerSocket(() => null);
  const page = pageOver(silent);
  const waiting = page.evaluate("1");
  page.close();
  await assert.rejects(waiting, /the page is gone/);
});
