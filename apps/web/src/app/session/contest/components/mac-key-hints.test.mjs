import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");

test("the Format hint names the key that formats on this computer", () => {
  // CodeMirror's Mod is Command on a Mac, where Ctrl+S does nothing.
  assert.match(read("../editor-pane.tsx"), /key: "Mod-s"/);
  const hint = read("./EditorPanel.tsx").match(/formatHint = \(\) =>([^;]*);/);
  assert.ok(hint, "the Format button has a hint");
  const on = (platform) => new Function("navigator", `return (${hint[1]})`)({ platform });
  assert.equal(on("MacIntel"), "Format code (⌘S)");
  assert.equal(on("Win32"), "Format code (Ctrl+S)");
  assert.equal(on("Linux x86_64"), "Format code (Ctrl+S)");
});
