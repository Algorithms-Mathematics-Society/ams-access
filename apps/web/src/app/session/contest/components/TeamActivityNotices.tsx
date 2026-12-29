"use client";
import { useEffect, useRef, useState } from "react";
import { teamActivity, type TeamEvent } from "@/lib/team-activity";
import type { TeamLobbyBoard } from "@/lib/team-lobby";

/** How long a notice stays before it stops being news. */
const LINGER = 6000;
/** Beyond this the stack is covering the editor, which matters more. */
const MAX_SHOWN = 3;

/** Say when a teammate claims a part, finishes it, or the team's work goes to
 *  be judged.
 *
 *  Four people work in four windows. Everything the team does is already in
 *  the polled board, but only someone with the panel open ever sees it, so
 *  "has Asha finished?" gets asked out loud instead of being answered on
 *  screen. These are announcements, not controls: they take no focus, carry no
 *  action, and go away on their own.
 */
export function TeamActivityNotices({
  board,
  suspended,
}: {
  board: TeamLobbyBoard | null;
  suspended: boolean;
}) {
  const [shown, setShown] = useState<TeamEvent[]>([]);
  const previous = useRef<TeamLobbyBoard | null>(null);
  useEffect(() => {
    const was = previous.current;
    previous.current = board;
    // A mandatory overlay owns the screen; a teammate's progress can wait.
    if (suspended) return;
    const events = teamActivity(was, board);
    if (!events.length) return;
    setShown((current) => {
      const fresh = events.filter((event) => !current.some((item) => item.id === event.id));
      return fresh.length ? [...current, ...fresh].slice(-MAX_SHOWN) : current;
    });
  }, [board, suspended]);
  useEffect(() => {
    if (!shown.length) return;
    const timer = setTimeout(() => setShown((current) => current.slice(1)), LINGER);
    return () => clearTimeout(timer);
  }, [shown]);
  useEffect(() => {
    if (suspended) setShown([]);
  }, [suspended]);
  // The live region stays mounted while empty: a region created together with
  // its first message is often not announced.
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        insetInlineEnd: "var(--spacing-4)",
        insetBlockEnd: "var(--spacing-4)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--spacing-2)",
        // Announcements never take a click away from the editor beneath them.
        pointerEvents: "none",
        zIndex: "var(--layer-notice)",
        maxWidth: "min(36ch, calc(100vw - var(--spacing-8)))",
      }}
    >
      {(suspended ? [] : shown).map((event) => (
        <div
          key={event.id}
          style={{
            padding: "var(--spacing-2) var(--spacing-3)",
            borderRadius: "var(--radius-element)",
            border: "1px solid var(--color-border)",
            background: "var(--color-background-popover)",
            boxShadow: "var(--shadow-med)",
            color: "var(--color-text-primary)",
            font: "inherit",
          }}
        >
          {event.text}
        </div>
      ))}
    </div>
  );
}
