import assert from "node:assert/strict";
import test from "node:test";
import { alive, run, until } from "./process.mjs";

const node = (code, options) => run(process.execPath, ["-e", code], options);

test("a command's output, input and exit code", async () => {
  const { stdout } = await node("process.stdin.pipe(process.stdout)", { input: "hello" });
  assert.equal(stdout, "hello");
  await assert.rejects(node("console.error('broken'); process.exit(3)"), /exit 3: broken/);
  assert.equal((await node("process.exit(3)", { allowFailure: true })).code, 3);
});

test("a command that hangs is ended", async () => {
  const hang = node("setInterval(() => {}, 1000)", { timeoutMs: 200, allowFailure: true });
  await assert.rejects(hang, /no end within 200 ms/);
});

test("a command that hangs is given up even when its child keeps the output open", async () => {
  const child =
    "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' })";
  const code = `console.error("asking"); require("child_process").${child}; setInterval(() => {}, 1000)`;
  const began = Date.now();
  await assert.rejects(node(code, { timeoutMs: 1_000 }), /no end within 1000 ms: asking/);
  assert.ok(Date.now() - began < 2_500);
});

test("a missing command is an error even when failure is allowed", async () => {
  await assert.rejects(run("ams-no-such-command", [], { allowFailure: true }), /ENOENT/);
});

test("waiting ends with the value, or names the last error", async () => {
  let tries = 0;
  assert.equal(await until("three", () => ++tries === 3 && "done", { everyMs: 1 }), "done");
  const failing = until("a window", () => Promise.reject(new Error("no list")), { timeoutMs: 5 });
  await assert.rejects(failing, /a window: not within 5 ms: no list/);
});

test("knows a running process from an ended one", async () => {
  assert.equal(alive(process.pid), true);
  const { stdout } = await node("console.log(process.pid)");
  assert.equal(alive(Number(stdout)), false);
});
