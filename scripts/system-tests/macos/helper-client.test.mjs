import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { askHelper } from "./helper-client.mjs";

const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "ams-helper-")), "helper.sock");

async function withHelper(onRequest, use) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (data) => onRequest(socket, JSON.parse(data)));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    await use();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("sends one line and reads one line, also in pieces", async () => {
  const answerInPieces = (socket, request) => {
    assert.deepEqual(request, { cmd: "ping" });
    socket.write('{"ok":');
    setTimeout(() => socket.write("true}\n"), 20);
  };
  await withHelper(answerInPieces, async () => {
    assert.deepEqual(await askHelper({ cmd: "ping" }, { socketPath }), { ok: true });
  });
});

test("a helper that hangs up or stays silent is an error", async () => {
  await withHelper(
    (socket) => socket.end(),
    () => assert.rejects(askHelper({}, { socketPath }), /closed the connection/)
  );
  await withHelper(
    () => {},
    () => assert.rejects(askHelper({}, { socketPath, timeoutMs: 50 }), /did not answer/)
  );
  await assert.rejects(askHelper({}, { socketPath }), /ENOENT/);
});

test("as a program it reports a refused connection instead of holding on", async () => {
  const client = path.join(import.meta.dirname, "helper-client.mjs");
  const child = spawn(process.execPath, [client, '{"cmd":"enable"}'], { stdio: "ignore" });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.notEqual(code, 0);
});
