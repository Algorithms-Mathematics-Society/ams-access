import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { useEffect, useState } from "react";
import { CheckLine, StageHeader } from "../ui";
import { invoke, tauriWindow } from "../../support";
import { createFullscreenLifecycle } from "./fullscreen-lifecycle";

const startFullscreen = createFullscreenLifecycle();

/**
 * Full-screen lockdown.
 *
 * This asked the window to go full-screen, swallowed every error, and then
 * passed on an 800 ms timer, so on a machine where the compositor refused,
 * or outside the Tauri shell entirely, it reported the exam window as locked
 * down while the candidate still had a desktop. It is the last stage that was
 * reporting a result it had not measured.
 *
 * Now it asks, then *checks*, and warns rather than passing when the window
 * is not actually full-screen. It still advances, decision 7, onboarding
 * records and warns rather than ejecting, and the later Setup Verification
 * stage re-reads the same fact, so a machine that drifts back out of
 * full-screen is caught twice.
 *
 * macOS uses simple (pre-Lion) full-screen, not native full-screen. Native
 * full-screen puts the window in a Space of its own, and Spaces are what
 * three-finger swipes and Ctrl+arrows switch between. It also had to be torn
 * down again at contest entry, where the late exit animation undid the
 * lockdown's own full-screen and left the exam windowed.
 */
async function isMacos(): Promise<boolean> {
  const os = await invoke<{ os?: string }>("get_platform")
    .then((platform) => platform?.os)
    .catch(() => undefined);
  return os === "macos";
}

export function Stage1_Fullscreen({ onPass, onWarn }: { onPass(): void; onWarn(): void }) {
  const [done, setDone] = useState(false);
  const [engaged, setEngaged] = useState(true);

  useEffect(() => {
    let cancelled = false;

    let callbackTimer: ReturnType<typeof setTimeout> | undefined;
    const lifecycle = startFullscreen({
      getWindow: tauriWindow,
      isMacos,
      ready: async (win, macos) => {
        if (cancelled) return;

        // Give the compositor a moment to actually apply it before asking.
        await new Promise((r) => setTimeout(r, 800));
        if (cancelled) return;

        // Ask the window first; fall back to comparing the viewport against the
        // screen, which is what Setup Verification uses. The tolerance is for
        // the few pixels some window managers keep for themselves.
        // `isFullscreen()` reports native full-screen only, so it is always
        // false in simple full-screen; macOS goes straight to the viewport.
        let ok = false;
        if (win && !macos) {
          ok = await win.isFullscreen().catch(() => false);
        }
        if (!ok) {
          ok =
            Boolean(document.fullscreenElement) ||
            window.innerHeight >= window.screen.height * 0.94;
        }

        if (cancelled) return;
        setEngaged(ok);
        setDone(true);
        callbackTimer = setTimeout(() => {
          if (!cancelled) (ok ? onPass : onWarn)();
        }, 600);
      },
    });
    return () => {
      cancelled = true;
      clearTimeout(callbackTimer);
      lifecycle.cancel();
    };
  }, [onPass, onWarn]);

  return (
    <VStack gap={6} width="100%">
      <StageHeader label="Secure full-screen" />
      <Text color="secondary">
        We’re preparing your contest window so you can focus on your work.
      </Text>
      <MetadataList>
        <MetadataListItem label="Window mode">
          {!done ? "Switching to full-screen" : engaged ? "Full-screen" : "Not confirmed"}
        </MetadataListItem>
      </MetadataList>
      <CheckLine
        label={
          !done
            ? "Switching to full-screen..."
            : engaged
              ? "Full-screen mode active"
              : "Could not confirm full-screen. This is recorded for your invigilator"
        }
        status={!done ? "checking" : engaged ? "pass" : "warn"}
      />
    </VStack>
  );
}
