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

test("the keyboard step names the keys of this system", () => {
  const step = read("../../onboarding/components/stages/Stage3_KeyboardLockdown.tsx");
  const body = step.match(/const controlledKeys = (\(\) => \{[\s\S]*?\n\});/);
  assert.ok(body);
  const on = (platform) => new Function("navigator", `return (${body[1]})()`)({ platform }).join();
  assert.match(on("MacIntel"), /Cmd\+Tab.*Cmd\+Q/);
  assert.doesNotMatch(on("MacIntel"), /Alt|Win|Super|PrintScreen/);
  assert.match(on("Win32"), /Alt\+Tab,Windows key,Alt\+F4/);
  assert.match(on("Linux x86_64"), /Alt\+Tab,Super key,Alt\+F4/);
  assert.doesNotMatch(on("Win32") + on("Linux x86_64"), /Cmd/);
});
