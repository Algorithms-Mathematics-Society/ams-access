import test from "node:test";
import assert from "node:assert/strict";
import { memoryLabel } from "./memory-label.ts";

test("no measurement shows nothing", () => {
  for (const kb of [null, undefined, 0, -1, Number.NaN])
    assert.equal(memoryLabel(kb), null, String(kb));
});

test("a real value under 1 MB reads < 1 MB, never 0 MB", () => {
  for (const kb of [1, 300, 512, 1023]) assert.equal(memoryLabel(kb), "< 1 MB", String(kb));
});

test("larger values round to whole megabytes", () => {
  assert.equal(memoryLabel(1024), "1 MB");
  assert.equal(memoryLabel(256 * 1024), "256 MB");
  assert.equal(memoryLabel(1536), "2 MB");
});

test("no contest component formats memory on its own", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of [
    "components/TerminalPanel.tsx",
    "components/ResultsPanel.tsx",
    "client.tsx",
  ]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(src, /(memory_kb|memoryKb)\s*\/\s*1024/, file);
  }
});
