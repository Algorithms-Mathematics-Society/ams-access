import type { Evidence, Severity } from "../../../lib/event-contract.ts";
import { hexId, isoSeconds } from "../../../lib/event-contract.ts";

/**
 * Leaving the exam window: one incident, not one for the page and one for the
 * desktop side.
 *
 * Both notice it, and the desktop side may know which program came in front. So
 * the page waits a moment for its word. Without one (some systems have no such
 * watch) the page reports it. Until it is decided a note lies on the disk: an
 * app that ends in that moment reports it at its next start.
 */
export const NATIVE_WORD_MS = 1500;
/** What the desktop side says when it has noticed the leaving itself. */
const NATIVE_WORDS = new Set(["focus_loss", "program_in_front", "unknown_window_over_exam"]);
/** A program in front is written down once it has been there for three seconds. */
const NATIVE_ENTRY_MS = 5000;
const NOTE_KEY = "ams_left_window";

type Note = { session: string; at: number; source: string };
type Deps = {
  session: () => string | null;
  now: () => { ms: number; clock: "server" | "device" };
  /** Only for lengths: no change of the computer's clock moves it. */
  steady?: () => number;
  record: (event: {
    kind: string;
    severity: Severity;
    sentence: string;
    evidence: Evidence;
  }) => void;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
};

export function createFocusLeave(deps: Deps) {
  const steady = deps.steady ?? (() => performance.now());
  let away: (Note & { episode: string; told: boolean; began: number }) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nativeAt = -Infinity;

  const forget = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    try {
      deps.storage?.removeItem(NOTE_KEY);
    } catch {
      // It is reported once more, at worst.
    }
  };
  const report = (
    note: Note & { episode: string },
    state: "start" | "end" | "single",
    sentence: string,
    seconds?: number,
    endedBy?: string
  ) => {
    const { ms, clock } = deps.now();
    deps.record({
      kind: "focus_loss",
      severity: state === "end" ? "info" : "warning",
      sentence,
      evidence: {
        source: note.source,
        episode: note.episode,
        state,
        at: isoSeconds(state === "end" ? ms : note.at),
        clock,
        seconds,
        ended_by: endedBy,
      },
    });
  };
  const tell = () => {
    if (!away || away.told) return;
    away.told = true;
    forget();
    report(away, "start", "The exam window was left. What was in front of it is not known.");
  };

  // The app ended while a leaving was undecided.
  try {
    const kept = JSON.parse(deps.storage?.getItem(NOTE_KEY) ?? "null") as Note | null;
    if (kept && kept.session === deps.session() && Number.isFinite(kept.at)) {
      forget();
      report(
        { ...kept, episode: hexId(12) },
        "single",
        "The exam window was left, and the app ended right after that."
      );
    }
  } catch {
    // Unreadable: there is nothing to report from it.
  }

  function back(endedBy?: string): void {
    const left = away;
    if (!left) return;
    away = null;
    forget();
    const seconds = Math.round((steady() - left.began) / 1000);
    if (endedBy) report(left, "end", "The exam ended while its window was left.", seconds, endedBy);
    else if (left.told) report(left, "end", "The exam window was in front again.", seconds);
    else
      report(
        left,
        "single",
        "The exam window was left for a moment and was in front again.",
        seconds
      );
  }

  return {
    left(source: "document_hidden" | "window_blur"): void {
      const session = deps.session();
      if (!session) return;
      const began = steady();
      if (away) {
        // Hidden after losing the keyboard is the same leaving. Losing it once
        // more means that the window had it in between, whoever told us or not.
        if (source !== "window_blur" || began - away.began < 1000) return;
        back();
      }
      if (began - nativeAt < NATIVE_WORD_MS) return;
      const note = { session, at: deps.now().ms, source };
      away = { ...note, episode: hexId(12), told: false, began };
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(tell, NATIVE_WORD_MS);
      try {
        deps.storage?.setItem(NOTE_KEY, JSON.stringify(note));
      } catch {
        // No room for the note, so do not wait.
        tell();
      }
    },
    back: () => back(),
    /** The desktop side reported something: it has this leaving, we do not. */
    native(kind: string | undefined): void {
      if (!kind || !NATIVE_WORDS.has(kind)) return;
      nativeAt = steady();
      if (!away || away.told) return;
      away = null;
      if (kind !== "program_in_front") return forget();
      // The app may end before that. Until then the note on the disk stays.
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(forget, NATIVE_ENTRY_MS);
    },
    /** The sitting is over, or the page goes, and the window is still left. */
    close(): void {
      // The desktop side writes at the end what it still has.
      if (!away) return forget();
      tell();
      back("exam_end");
    },
  };
}
