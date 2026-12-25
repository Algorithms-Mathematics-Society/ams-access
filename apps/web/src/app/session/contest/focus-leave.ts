import type { Evidence, Severity } from "../../../lib/event-contract.ts";
import { hexId, isoSeconds } from "../../../lib/event-contract.ts";

/**
 * Leaving the exam window: one incident, not one for the page and one for the
 * desktop side.
 *
 * Both notice it, and the desktop side may know which program came in front.
 * It says so at once and writes it a little later (`leaving.rs`). So the page
 * waits for its word and tells only what no word came for: some systems do not
 * say when a window is left. Until a leaving is written, here or there, a note
 * of it lies on the disk: an app that ends before that tells it at its next
 * start.
 */
export const NATIVE_WORD_MS = 6500;
/** Without room for the note the page waits only this long. */
const WITHOUT_NOTE_MS = 500;
/** The two sides see the same leaving within so much of each other. */
const APART_MS = 250;
/** A busy page hears late that it was left. */
const PAGE_LATE_MS = 2000;
const NOTE_KEY = "ams_left_window";
const MOST_NOTES = 20;

type Source = "document_hidden" | "window_blur";
type Note = { session: string; at: number; source: Source };
type Leaving = Note & {
  episode: string;
  /** On the steady clock. */
  began: number;
  ended?: number;
  /** Ours: nobody else tells it. */
  told: boolean;
  /** Theirs, under this name. The note stays until it is written. */
  native?: string;
  timer?: ReturnType<typeof setTimeout>;
};
/** What the desktop side says about a leaving. The times are lengths until now. */
export type NativeWord = {
  kind?: string;
  leaving?: string;
  since_ms_ago?: number;
  ms_ago?: number;
};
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

const isNote = (note: unknown): note is Note =>
  typeof note === "object" && note !== null && Number.isFinite((note as Note).at);

export function createFocusLeave(deps: Deps) {
  const steady = deps.steady ?? (() => performance.now());
  /** The window is still left. */
  let away: Leaving | null = null;
  /** Leavings with a note: not written yet, here or there. In order. */
  let open: Leaving[] = [];
  /** Notes of another session, which are told there. */
  let others: Note[] = [];
  /** Words for which the page has not noticed a leaving yet. */
  let early: { leaving: string; at: number }[] = [];
  const written = new Set<string>();

  /** Whether the notes are on the disk. */
  const keepNotes = (): boolean => {
    const notes = open.map(({ session, at, source }) => ({ session, at, source }));
    try {
      const all = [...others, ...notes].slice(-MOST_NOTES);
      if (all.length === 0) deps.storage?.removeItem(NOTE_KEY);
      else deps.storage?.setItem(NOTE_KEY, JSON.stringify(all));
      return true;
    } catch {
      // It is reported once more, at worst.
      return false;
    }
  };
  const forget = (leaving: Leaving) => {
    clearTimeout(leaving.timer);
    if (!open.includes(leaving)) return;
    open = open.filter((one) => one !== leaving);
    keepNotes();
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
  const secondsOf = (leaving: Leaving) =>
    Math.round(((leaving.ended ?? steady()) - leaving.began) / 1000);
  /** No word came: it is ours. */
  const tell = (leaving: Leaving) => {
    if (leaving.told || leaving.native) return;
    leaving.told = true;
    if (leaving.ended === undefined)
      report(leaving, "start", "The exam window was left. What was in front of it is not known.");
    else
      report(
        leaving,
        "single",
        "The exam window was left for a moment and was in front again.",
        secondsOf(leaving)
      );
    forget(leaving);
  };

  // The app ended while a leaving was undecided.
  try {
    const kept: unknown = JSON.parse(deps.storage?.getItem(NOTE_KEY) ?? "null");
    // One note on its own is from an older version.
    const notes = (Array.isArray(kept) ? kept : [kept]).filter(isNote);
    const session = deps.session();
    others = notes.filter((note) => note.session !== session);
    keepNotes();
    for (const note of notes) {
      if (note.session !== session) continue;
      report(
        { ...note, episode: hexId(12) },
        "single",
        "The exam window was left, and the app ended right after that."
      );
    }
  } catch {
    // Unreadable: there is nothing to report from it.
  }

  function back(): void {
    const left = away;
    if (!left) return;
    away = null;
    left.ended = steady();
    if (left.told) report(left, "end", "The exam window was in front again.", secondsOf(left));
  }
  /** The desktop side has this one. */
  function hear(leaving: Leaving, name: string): void {
    leaving.native = name;
    clearTimeout(leaving.timer);
    if (written.has(name)) forget(leaving);
  }

  return {
    left(source: Source): void {
      const session = deps.session();
      if (!session) return;
      const began = steady();
      if (away) {
        // Hidden after losing the keyboard is the same leaving. Losing it once
        // more means that the window had it in between, and nobody said so. The
        // desktop side sees that for itself.
        if (source !== "window_blur" || began - away.began < 1000 || away.native) return;
        back();
      }
      const leaving: Leaving = {
        session,
        at: deps.now().ms,
        source,
        episode: hexId(12),
        told: false,
        began,
      };
      away = leaving;
      open.push(leaving);
      early = early.filter((word) => began <= word.at + PAGE_LATE_MS);
      const word = early.shift();
      if (word) hear(leaving, word.leaving);
      const kept = keepNotes();
      if (leaving.native) return;
      leaving.timer = setTimeout(() => tell(leaving), kept ? NATIVE_WORD_MS : WITHOUT_NOTE_MS);
    },
    back,
    /** What the desktop side says. */
    native(word: NativeWord | undefined): void {
      const name = word?.leaving;
      if (!name) return;
      if (word.kind === "exam_left_written") {
        written.add(name);
        for (const leaving of open.filter((one) => one.native === name)) forget(leaving);
      }
      if (word.kind !== "exam_left") return;
      const now = steady();
      const at = now - (word.ms_ago ?? 0);
      const since = now - (word.since_ms_ago ?? 0);
      const itsOwn = open.find(
        (one) =>
          !one.native &&
          one.began <= at + PAGE_LATE_MS &&
          (one.ended === undefined || one.ended >= since - APART_MS)
      );
      if (itsOwn) hear(itsOwn, name);
      // One that is told here already is over with that.
      else if (!away?.told) early.push({ leaving: name, at });
    },
    /** The sitting is over, or the page goes, and the window may still be left. */
    close(): void {
      const left = away;
      for (const leaving of [...open]) {
        // The desktop side writes at the end what it still has.
        if (leaving.native) forget(leaving);
        else tell(leaving);
      }
      away = null;
      if (left?.told)
        report(
          left,
          "end",
          "The exam ended while its window was left.",
          secondsOf(left),
          "exam_end"
        );
    },
  };
}
