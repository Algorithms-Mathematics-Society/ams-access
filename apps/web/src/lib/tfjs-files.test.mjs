import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, readdirSync } from "node:fs";
import test, { mock } from "node:test";
import { createPresenceDetectorLoader } from "./presence-monitor.ts";

const web = new URL("../../", import.meta.url);

test("the face detector never asks for the TF.js file with threads", async () => {
  const tf = await import("@tensorflow/tfjs-core");
  const wasm = await import("@tensorflow/tfjs-backend-wasm");
  const asked = [];
  // In Node the engine reads its file here; a web view fetches the same path.
  const read = fs.readFileSync;
  mock.method(fs, "readFileSync", (path, ...rest) => {
    if (!String(path).endsWith(".wasm")) return read(path, ...rest);
    asked.push(path);
    throw new Error("no files here");
  });
  // Node has SharedArrayBuffer, so this is the worst case: a web view with threads.
  tf.env().set("IS_NODE", false);
  assert.equal(await tf.env().getAsync("WASM_HAS_MULTITHREAD_SUPPORT"), true);
  const load = createPresenceDetectorLoader({
    timeoutMs: 20_000,
    importCore: async () => tf,
    importWasm: async () => wasm,
    importCpu: () => import("@tensorflow/tfjs-backend-cpu"),
    importModel: async () => ({ load: async () => ({ estimateFaces: async () => [] }) }),
  });
  await load();
  // Asked for twice: the engine tries once more before it gives up.
  assert.deepEqual([...new Set(asked)], ["/tfjs-wasm/tfjs-backend-wasm-simd.wasm"]);
  assert.equal(tf.getBackend(), "cpu", "and where no file loads, the slow way still works");
});

test("the app ships the two files that can be asked for, and no other", () => {
  execFileSync(process.execPath, ["scripts/setup-tfjs-wasm.mjs"], { cwd: web, stdio: "ignore" });
  const folder = new URL("public/tfjs-wasm/", web);
  assert.ok(existsSync(folder));
  assert.deepEqual(readdirSync(folder).sort(), [
    "tfjs-backend-wasm-simd.wasm",
    "tfjs-backend-wasm.wasm",
  ]);
});
