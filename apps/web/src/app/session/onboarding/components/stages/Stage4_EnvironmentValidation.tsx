import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { useEffect, useState } from "react";
import { CheckLine, StageHeader } from "../ui";
import { invoke, tauriWindow, withNullableTimeout } from "../../support";
import { fillsTheScreen } from "./fullscreen-lifecycle";
import { isMacos } from "./Stage1_Fullscreen";

interface WindowsCaptureStatus {
  status: "exclusion" | "monitor_fallback" | "failed";
  reason: string;
}

/**
 * Reads again what the first steps set, and warns when it no longer holds. A
 * step that already ended with a warning is not reported a second time.
 */
export function Stage4_EnvironmentValidation({
  onPass,
  onWarn,
  fullscreenPassed,
  keyboardPassed,
}: {
  onPass(): void;
  onWarn(detail?: string): void;
  fullscreenPassed: boolean;
  keyboardPassed: boolean;
}) {
  interface Check {
    label: string;
    status: "checking" | "pass" | "warn";
  }
  const [checks, setChecks] = useState<Check[]>([]);
  const [captureMessage, setCaptureMessage] = useState<string | null>(null);
  // On Linux the keyboard step tries the controls and puts them back, so there
  // is nothing to read again, and a second try changes 90 settings twice.
  const readsKeyboard = !navigator.platform.startsWith("Linux");

  useEffect(() => {
    let cancelled = false;

    function pushCheck(label: string) {
      if (!cancelled) setChecks((prev) => [...prev, { label, status: "checking" }]);
    }
    function resolveCheck(label: string, status: "pass" | "warn") {
      if (!cancelled)
        setChecks((prev) => prev.map((c) => (c.label === label ? { ...c, status } : c)));
    }

    async function runChecks() {
      const lost: string[] = [];

      pushCheck("Full-screen mode");
      // A window that does not answer must not hold the student here: then the
      // size of the page decides alone.
      const asked = await withNullableTimeout(
        Promise.all([tauriWindow(), isMacos()]).then(([win, macos]) => fillsTheScreen(win, macos)),
        2500
      );
      const full = asked ?? (await fillsTheScreen(null, false));
      if (cancelled) return;
      resolveCheck("Full-screen mode", full ? "pass" : "warn");
      if (!full && fullscreenPassed)
        lost.push("The exam window no longer fills the screen. Keep AMS Access in front.");

      if (readsKeyboard) {
        pushCheck("Keyboard controls");
        const kbr = await withNullableTimeout(
          invoke<{ active: boolean }>("enable_keyboard_intercept"),
          2500
        );
        if (cancelled) return;
        resolveCheck("Keyboard controls", kbr?.active ? "pass" : "warn");
        // No answer in time is not an answer that the controls are off.
        if (kbr && !kbr.active && keyboardPassed)
          lost.push(
            "The keyboard controls are no longer active. They are checked again before entry."
          );
      }

      // Only Windows can keep the exam out of a recording. Elsewhere nothing is
      // done, so the list does not name it.
      if (navigator.platform.toLowerCase().startsWith("win")) {
        pushCheck("Screen capture guard");
        const capture = await withNullableTimeout(
          invoke<WindowsCaptureStatus>("get_windows_capture_protection_status"),
          2500
        );
        if (!cancelled) {
          setCaptureMessage(
            capture?.status === "exclusion"
              ? `Exclusion requested. ${capture.reason}`
              : capture?.status === "monitor_fallback"
                ? `Limited monitor fallback. ${capture.reason}`
                : `Capture protection failed. ${capture?.reason ?? "Status unavailable or timed out"}`
          );
        }
        resolveCheck("Screen capture guard", capture?.status === "exclusion" ? "pass" : "warn");
      }

      // "Session baseline" is gone. It slept 300 ms and passed; there was no
      // baseline, and nothing anywhere else in the codebase referred to one.

      await new Promise((r) => setTimeout(r, 500));
      if (cancelled) return;
      if (lost.length) onWarn(lost.join(" "));
      else onPass();
    }

    void runChecks();
    return () => {
      cancelled = true;
    };
  }, [onPass, onWarn, fullscreenPassed, keyboardPassed, readsKeyboard]);

  return (
    <VStack gap={6} width="100%">
      <StageHeader label="Setup verification">
        <Text color="secondary">
          We’re confirming your window {readsKeyboard && "and keyboard "}settings before continuing.
        </Text>
      </StageHeader>
      <VStack gap={2}>
        {checks.map((c) => (
          <CheckLine key={c.label} label={c.label} status={c.status} />
        ))}
      </VStack>
      {captureMessage && (
        <Text type="supporting" color="secondary">
          {captureMessage}
        </Text>
      )}
    </VStack>
  );
}
