import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// macOS 13 and later: System Settings, Privacy & Security. macOS 12, which the
// app supports: System Preferences, Security & Privacy, with a lock to open
// before the Accessibility list can be changed.
for (const file of [
  "../app/session/onboarding/components/stages/Stage3_KeyboardLockdown.tsx",
  "../app/home/components/SessionReadinessModal.tsx",
  "../app/home/components/ResolveModal.tsx",
])
  test(`${file.split("/").pop()} names the keyboard permission as every macOS shows it`, () => {
    const text = readFileSync(new URL(file, import.meta.url), "utf8")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
    assert.match(text, /Privacy & Security →/);
    assert.match(text, /On macOS 12[,:]? [^.]*Security & Privacy[^.]*lock/);
  });
