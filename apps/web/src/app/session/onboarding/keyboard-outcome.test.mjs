import assert from "node:assert/strict";
import test from "node:test";

import { classifyKeyboardOutcome } from "./keyboard-outcome.ts";

test("passes only an active non-Linux control", () => {
  assert.deepEqual(
    classifyKeyboardOutcome({ active: true, method: "ll-keyboard-hook", platform: "windows" }),
    { kind: "control_active", shouldPass: true }
  );
});

test("Linux applied coverage stays advisory because the probe restores it", () => {
  assert.deepEqual(
    classifyKeyboardOutcome({
      active: true,
      method: "gsettings/wayland (12/18 applied)",
      platform: "linux",
    }),
    { kind: "linux_control_checked", shouldPass: false }
  );
});

test("separates detection-only and unsupported Linux outcomes", () => {
  assert.equal(
    classifyKeyboardOutcome({
      active: false,
      method: "x11-detection-only",
      platform: "linux",
    }).kind,
    "detection_only"
  );
  assert.equal(
    classifyKeyboardOutcome({
      active: false,
      method: "cinnamon/unsupported-unverified-adapter (0/0 applied)",
      platform: "linux",
    }).kind,
    "unsupported"
  );
});

test("keeps permission and unavailable outcomes distinct", () => {
  assert.deepEqual(
    classifyKeyboardOutcome({
      active: false,
      method: "input_monitoring_denied",
      platform: "macos",
    }),
    { kind: "permission", permission: "input_monitoring", shouldPass: false }
  );
  assert.deepEqual(classifyKeyboardOutcome(null), {
    kind: "unavailable",
    shouldPass: false,
  });
});

test("a working Linux control reaches the review with its own explanation, not the failure guidance (D-05)", async () => {
  const { keyboardWarningDetail } = await import("./keyboard-outcome.ts");
  const linux = classifyKeyboardOutcome({
    active: true,
    method: "gsettings/wayland (12/18 applied)",
    platform: "linux",
  });
  const detail = keyboardWarningDetail(linux);
  assert.equal(typeof detail, "string");
  assert.doesNotMatch(detail, /need attention|invigilator|permission/i);
  assert.match(detail, /applied and restored/);
  // Genuine failures on every OS keep the review's generic "needs attention" guidance.
  for (const result of [
    null,
    { active: false, method: "x11-detection-only", platform: "linux" },
    {
      active: false,
      method: "cinnamon/unsupported-unverified-adapter (0/0 applied)",
      platform: "linux",
    },
    { active: false, method: "evdev", platform: "linux" },
    { active: false, method: "input_monitoring_denied", platform: "macos" },
    { active: false, method: "accessibility_denied", platform: "macos" },
    { active: false, method: "ll-keyboard-hook", platform: "windows" },
  ])
    assert.equal(
      keyboardWarningDetail(classifyKeyboardOutcome(result)),
      undefined,
      JSON.stringify(result)
    );
});
