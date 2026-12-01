import assert from "node:assert/strict";
import test from "node:test";
import {
  clampAssistantPanelLayout,
  defaultAssistantPanelLayout,
  readAssistantPanelLayout,
  resizeAssistantPanelLayout,
} from "./assistant-panel-layout.ts";

test("assistant panel layout stays inside the workspace and remains usable", () => {
  assert.deepEqual(
    clampAssistantPanelLayout(
      { left: 900, top: -4, width: 700, height: 900 },
      { width: 800, height: 600 }
    ),
    { left: 100, top: 0, width: 700, height: 600 }
  );
  assert.deepEqual(defaultAssistantPanelLayout({ width: 1200, height: 900 }), {
    left: 680,
    top: 16,
    width: 504,
    height: 720,
  });
});

test("invalid or stale saved layouts fall back safely", () => {
  assert.deepEqual(readAssistantPanelLayout("not json", { width: 900, height: 700 }), {
    left: 506,
    top: 16,
    width: 378,
    height: 616,
  });
  assert.deepEqual(readAssistantPanelLayout('{"left":null}', { width: 900, height: 700 }), {
    left: 506,
    top: 16,
    width: 378,
    height: 616,
  });
});

test("a reset uses the default geometry so Reset layout includes the assistant", () => {
  const current = { left: 32, top: 45, width: 400, height: 420 };
  const reset = defaultAssistantPanelLayout({ width: 1200, height: 900 });
  assert.notDeepEqual(reset, current);
  assert.deepEqual(reset, { left: 680, top: 16, width: 504, height: 720 });
});

test("temporary workspace shrink clamps presentation without replacing preference", () => {
  const preferred = { left: 680, top: 16, width: 504, height: 720 };
  const restored = readAssistantPanelLayout(JSON.stringify(preferred), {
    width: 300,
    height: 200,
  });
  assert.deepEqual(restored, preferred);
  assert.deepEqual(clampAssistantPanelLayout(restored, { width: 300, height: 200 }), {
    left: 0,
    top: 0,
    width: 300,
    height: 200,
  });
  assert.deepEqual(clampAssistantPanelLayout(restored, { width: 1200, height: 900 }), preferred);
});

test("width-only resize preserves preferred height while the viewport clamps it", () => {
  const preferred = { left: 680, top: 16, width: 504, height: 720 };
  const bounds = { width: 300, height: 200 };
  const displayed = clampAssistantPanelLayout(preferred, bounds);
  const resized = resizeAssistantPanelLayout(preferred, displayed, { x: 24, y: 0 }, bounds);
  assert.equal(resized.width, 300);
  assert.equal(resized.height, preferred.height);
  assert.equal(clampAssistantPanelLayout(resized, { width: 1200, height: 900 }).height, 720);
});
