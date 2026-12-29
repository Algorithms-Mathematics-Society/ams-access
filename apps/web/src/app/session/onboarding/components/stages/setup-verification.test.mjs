// "Setup Verification" showed amber rows and still counted as ready.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const compile = (name) =>
  ts.transpileModule(readFileSync(new URL(name, import.meta.url), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "element",
    },
  }).outputText;

async function run({
  platform,
  height,
  native = false,
  silent = false,
  keyboard = { active: true },
  props = {},
}) {
  const calls = [];
  const rows = {};
  const end = [];
  const globals = {
    window: { innerHeight: height, screen: { height: 1000, width: 1600, availWidth: 1600 } },
    document: { fullscreenElement: null },
    navigator: { platform },
    setTimeout: (callback) => void queueMicrotask(callback),
  };
  const load = (name) => {
    const exports = {};
    new Function("require", "exports", "element", ...Object.keys(globals), compile(name))(
      (id) => {
        if (id === "react")
          return {
            useState: (value) => [
              value,
              (next) => {
                if (typeof next !== "function") return;
                const list = next(
                  Object.entries(rows).map(([label, status]) => ({ label, status }))
                );
                for (const row of list) rows[row.label] = row.status;
              },
            ],
            useEffect: (effect) => void effect(),
          };
        if (id === "./fullscreen-lifecycle") return load("./fullscreen-lifecycle.ts");
        if (id === "./Stage1_Fullscreen")
          return { isMacos: async () => platform.startsWith("Mac") };
        if (id === "../../support")
          return {
            tauriWindow: async () => ({
              isFullscreen: () => (silent ? new Promise(() => {}) : Promise.resolve(native)),
            }),
            // Without an answer the real one gives null after its time.
            withNullableTimeout: (promise) =>
              Promise.race([promise, new Promise((resolve) => setImmediate(resolve, null))]),
            invoke: async (command) => {
              calls.push(command);
              if (command === "enable_keyboard_intercept") return keyboard;
              return { status: "exclusion", reason: "" };
            },
          };
        return {};
      },
      exports,
      (_type, _props, ...children) => children.flat(),
      ...Object.values(globals)
    );
    return exports;
  };
  const shown = load("./Stage4_EnvironmentValidation.tsx").Stage4_EnvironmentValidation({
    onPass: () => end.push("pass"),
    onWarn: (detail) => end.push(detail),
    fullscreenPassed: true,
    keyboardPassed: true,
    ...props,
  });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return {
    calls,
    rows,
    end,
    words: shown
      .flat()
      .filter((part) => typeof part === "string")
      .join(""),
  };
}

test("a window that lost full screen is a warning, not a pass", async () => {
  const { rows, end } = await run({ platform: "MacIntel", height: 700 });
  assert.equal(rows["Full-screen mode"], "warn");
  assert.deepEqual(end, ["The exam window no longer fills the screen. Keep AMS Access in front."]);
});

test("a step that already warned is not reported a second time", async () => {
  const { end } = await run({
    platform: "Win32",
    height: 700,
    keyboard: { active: false },
    props: { fullscreenPassed: false, keyboardPassed: false },
  });
  assert.deepEqual(end, ["pass"]);
});

test("keyboard controls that went off are a warning, a late answer is not", async () => {
  const off = await run({ platform: "Win32", height: 1000, keyboard: { active: false } });
  assert.deepEqual(off.end, [
    "The keyboard controls are no longer active. They are checked again before entry.",
  ]);
  const late = await run({ platform: "Win32", height: 1000, keyboard: null });
  assert.equal(late.rows["Keyboard controls"], "warn");
  assert.deepEqual(late.end, ["pass"]);
});

test("native full screen counts, as in the first step, though the viewport is smaller", async () => {
  const { rows, end } = await run({ platform: "Win32", height: 700, native: true });
  assert.equal(rows["Full-screen mode"], "pass");
  assert.deepEqual(end, ["pass"]);
});

test("Linux does not try the desktop's shortcuts a second time", async () => {
  const { calls, rows, end } = await run({ platform: "Linux x86_64", height: 1000 });
  assert.deepEqual(calls, []);
  assert.deepEqual(Object.keys(rows), ["Full-screen mode"]);
  assert.deepEqual(end, ["pass"]);
});

test("a window that does not answer is measured by the page, and setup goes on", async () => {
  const wide = await run({ platform: "Win32", height: 1000, silent: true });
  assert.equal(wide.rows["Full-screen mode"], "pass");
  assert.deepEqual(wide.end, ["pass"]);
  const small = await run({ platform: "Win32", height: 700, silent: true });
  assert.equal(small.rows["Full-screen mode"], "warn");
  assert.equal(small.end.length, 1);
});

test("the sentence names what is checked on this system, and nothing else", async () => {
  for (const platform of ["Win32", "MacIntel", "Linux x86_64"]) {
    const { rows, words } = await run({ platform, height: 1000 });
    assert.match(words, /We’re confirming your window (and keyboard )?settings before continuing/);
    assert.equal(/keyboard/.test(words), "Keyboard controls" in rows, platform);
  }
});

test("the page tells the step what the first steps found, and hears its warning", () => {
  const page = readFileSync(new URL("../../page.tsx", import.meta.url), "utf8");
  const used = /<Stage4_EnvironmentValidation([^>]*)\/>/.exec(page)[1];
  assert.match(used, /onPass=\{advancePass\}/);
  assert.match(used, /onWarn=\{advanceWarn\}/);
  assert.match(used, /fullscreenPassed=\{results\[1\] === "pass"\}/);
  assert.match(used, /keyboardPassed=\{results\[3\] === "pass"\}/);
  // Those are the steps with these numbers.
  assert.match(page, /currentStage === 1 && \(\s*<Stage1_Fullscreen/);
  assert.match(page, /currentStage === 3 && \(\s*<Stage3_KeyboardLockdown/);
});
