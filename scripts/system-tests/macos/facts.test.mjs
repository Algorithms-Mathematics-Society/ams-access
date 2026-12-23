import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { factBook } from "./facts.mjs";

test("a fact that cannot be found is written down and stops nothing", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "facts-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = path.join(folder, "facts.json");
  const record = factBook(file);
  await record("engine", () => "17613.1");
  await record("missing", async () => {
    throw new Error("no such thing");
  });
  await record("nothing", () => {});
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    engine: "17613.1",
    missing: { error: "no such thing" },
    nothing: null,
  });
});
