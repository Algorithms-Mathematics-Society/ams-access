import { useEffect, useState } from "react";
import { listen } from "@ams/api-client";
import type { RoomNotice } from "./RoomNotices";

interface DesktopEvent {
  kind: string;
  duration_ms?: number;
  ever_locked?: boolean;
  payload?: { slept_secs?: number };
}

/** How long the notice stays up once the window is back in front. */
const VISIBLE_MS = 8000;

/** What to say about an event of the desktop side, or null where it is no news here. */
export function returnNoticeText(event: DesktopEvent | null | undefined): string | null {
  if (event?.kind === "system_woke") {
    const mins = Math.round((event.payload?.slept_secs ?? 0) / 60);
    const span = mins < 1 ? "less than a minute" : `${mins} minute${mins === 1 ? "" : "s"}`;
    return `Your computer was asleep for ${span}. This was logged`;
  }
  if (event?.kind === "injected_input")
    return "Typing with an on-screen keyboard or another program is blocked. Use your keyboard";
  if (event?.kind !== "focus_resumed") return null;
  const secs = Math.round((event.duration_ms ?? 0) / 1000);
  return event.ever_locked
    ? `Your screen was locked: ${secs}s logged`
    : `You left the exam window: ${secs}s logged`;
}

/**
 * The notice for a while after the exam window regains the foreground following a
 * focus-loss / lock episode. Informational only: no input capture, no action.
 * Reacts to the Windows-only `focus_resumed` and `injected_input` events and
 * to `system_woke`, after the computer slept mid-exam (lid closed, power key).
 */
export function useReturnNotice(): RoomNotice | null {
  // The deadline travels with the message rather than living in a timer
  // handle. A lone `setTimeout` was dismissing this, and it is scheduled at
  // precisely the moment the webview is least likely to honour it: the
  // window has just come back from losing focus or from a lock screen, where
  // timers are throttled to seconds or suspended entirely. A dropped timeout
  // left the notice on screen for the rest of the exam, and it has no control
  // to put it away with.
  const [shown, setShown] = useState<{ text: string; expiresAt: number } | null>(null);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    listen<DesktopEvent>("lockdown-event", (event) => {
      const text = returnNoticeText(event);
      if (text) setShown({ text, expiresAt: Date.now() + VISIBLE_MS });
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Three chances to retire it, so no single throttled callback can strand
  // the notice: a poll that still fires eventually however throttled, and
  // the two events that mean the candidate is looking at the screen again.
  useEffect(() => {
    if (!shown) return;
    const retireIfDue = () => {
      if (Date.now() >= shown.expiresAt) setShown(null);
    };
    const poll = setInterval(retireIfDue, 500);
    window.addEventListener("focus", retireIfDue);
    document.addEventListener("visibilitychange", retireIfDue);
    return () => {
      clearInterval(poll);
      window.removeEventListener("focus", retireIfDue);
      document.removeEventListener("visibilitychange", retireIfDue);
    };
  }, [shown]);

  // Its own key for each event: the same words a second time are news again.
  return shown && { id: `return-${shown.expiresAt}`, status: "warning", title: shown.text };
}
