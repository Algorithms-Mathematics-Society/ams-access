import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(
  readFileSync(new URL("./object-watch-worker.ts", import.meta.url), "utf8").replace(
    /import \{[^}]*\} from "\.\/object-watch\.ts";/,
    ""
  ),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }
).outputText;

async function worker(more) {
  const sent = [];
  let loads = 0;
  const self = { postMessage: (message) => sent.push(message) };
  vm.runInNewContext(code, {
    self,
    exports: {},
    objectMonitorFailure: (error) => error.message,
    loadObjectDetector: async () => {
      loads++;
      return {
        detect: () => ({
          detections: [
            {
              categories: [{ categoryName: "cell phone", score: 0.6, index: 1 }],
              boundingBox: { originX: 1, height: 40 },
            },
          ],
        }),
      };
    },
    ...more,
  });
  await new Promise((done) => setImmediate(done));
  return { sent: () => JSON.parse(JSON.stringify(sent)), loads: () => loads, self };
}
const canvasWith = (context) =>
  class {
    getContext() {
      return context;
    }
  };

test("a worker that cannot draw says so before it loads anything", async () => {
  for (const more of [{}, { OffscreenCanvas: canvasWith(null) }]) {
    const w = await worker(more);
    assert.deepEqual(w.sent(), [{ type: "failed", message: "no WebGL in a worker" }]);
    assert.equal(w.loads(), 0);
  }
});

test("a worker that can draw answers each picture by its number", async () => {
  const w = await worker({ OffscreenCanvas: canvasWith({}) });
  await w.self.onmessage({ data: { id: 3, frame: {} } });
  assert.deepEqual(w.sent(), [
    { type: "ready" },
    {
      type: "result",
      id: 3,
      result: {
        detections: [
          {
            boundingBox: { height: 40 },
            categories: [{ categoryName: "cell phone", score: 0.6 }],
          },
        ],
      },
    },
  ]);
});
