// Access checks a camera and a face. It does not say who somebody is, so
// Settings must not say that it does.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8").replace(/\s+/g, " ");

test("Settings describes what Access checks, without claiming identity", () => {
  const details = read("./SettingsDetails.tsx");
  assert.ok(
    details.includes(
      "AMS Access checks your device and camera, and keeps the contest environment ready before and during your contests."
    )
  );
  assert.ok(details.includes('"Used for the camera checks during a proctored contest."'));
  assert.doesNotMatch(details, /identity/i);
});

test("unnamed cameras are explained in plain words", () => {
  const panel = read("./SettingsPanel.tsx");
  assert.ok(panel.includes('"Camera names appear after you allow access."'));
  assert.doesNotMatch(panel, /identities/i);
});

test("the macOS camera prompt does not claim identity either", () => {
  const plist = read("../../../../../desktop/src-tauri/Info.plist");
  assert.ok(
    plist.includes(
      "<key>NSCameraUsageDescription</key> <string>AMS Access requires camera access for camera checks and proctoring during exam sessions.</string>"
    )
  );
  assert.doesNotMatch(plist, /identity/i);
});

test("the first page of Settings is the one with the notice about changed settings", () => {
  const panel = read("./SettingsPanel.tsx");
  assert.ok(panel.includes('() => (opensOnRestoreNotice() ? "permissions" : "hardware")'));
  // The notice is on that page.
  const details = read("./SettingsDetails.tsx");
  const permissions = details.slice(details.indexOf("export function SettingsPermissions"));
  assert.ok(permissions.includes("<RestoreLockdownCard"));
});
