import { couldNotLook } from "../../../lib/program-scan.ts";
import type { StaffEvents } from "../../../lib/staff-events.ts";

/**
 * Programs that must be closed for the exam.
 *
 * Staff get two things. The record: one start and one end for each program,
 * the start at once. And a request to look (`/participant/sessions/{id}/incidents`),
 * which interrupts a person: only for a program that is still there
 * `ASK_STAFF_AFTER_MS` after the candidate was asked to close it, once for each,
 * and none when it is gone.
 *
 * The scan starts when the room is ready, which can be before the room knows its
 * session. What it sees then is recorded as soon as there is a session, and a
 * request that did not arrive is sent again by the next scan. What was noted for
 * one session is never sent under another.
 */
export const ASK_STAFF_AFTER_MS = 30_000;

export type ProgramScan = {
  found: string[];
  clean: boolean;
  /** Names of `found` for which the desktop side itself has told staff, at least as
   * clearly. No version fills it yet. A check that merely runs is not enough: it may
   * leave out a program without a window, or one that is not in its list. */
  recorded?: string[] | null;
};
export type IncidentPost = (session: string, category: string, message: string) => Promise<boolean>;

export function createBlockedAppIncidents(
  staff: Pick<StaffEvents, "seen" | "clear" | "isOver">,
  now: () => number = () => performance.now()
) {
  let owner: string | null = null;
  /** Seen while there was no session yet. */
  const early = new Set<string>();
  const begun = new Set<string>();
  /** Since when each has been there, scan after scan. */
  const since = new Map<string, number>();
  const asked = new Set<string>();
  let inFlight = false;

  /** One scan. `label`: the name people know. `permitted`: staff allowed this one. */
  return async function sync(
    session: string | null,
    scan: ProgramScan,
    label: (name: string) => string,
    permitted: (name: string) => boolean,
    post: IncidentPost
  ): Promise<void> {
    // After the bell nobody is asked to look, and what was open has its end.
    if (staff.isOver()) return;
    // Nobody knows whether anything is gone.
    if (couldNotLook(scan)) return;
    const found = scan.clean ? [] : scan.found;
    if (session && session !== owner) {
      if (owner !== null) since.clear();
      asked.clear();
      owner = session;
    }

    // What this page has begun it also ends.
    const elsewhere = (name: string) => !begun.has(name) && scan.recorded?.includes(name);
    if (!session) {
      if (owner === null) found.forEach((name) => early.add(name));
    } else {
      const seen = new Set([...found, ...early].filter((name) => !elsewhere(name)));
      early.clear();
      for (const name of seen) {
        begun.add(name);
        staff.seen({
          kind: "blocked_app_started",
          endKind: "blocked_app_resolved",
          subject: name,
          severity: permitted(name) ? "info" : "warning",
          // Of this kind the text is only the name: the staff site reads it so.
          sentence: label(name),
          ended: label(name),
          evidence: {
            program: label(name),
            key: name.toLowerCase(),
            place: "unknown",
            phase: "exam",
          },
        });
      }
      for (const name of begun) if (!seen.has(name)) staff.clear("blocked_app_started", name);
    }

    for (const name of since.keys()) if (!found.includes(name)) since.delete(name);
    for (const name of found) if (!since.has(name)) since.set(name, now());
    if (!session || inFlight) return;
    inFlight = true;
    try {
      for (const name of found) {
        if (permitted(name) || asked.has(name) || now() - since.get(name)! < ASK_STAFF_AFTER_MS)
          continue;
        // Only the name: the server leaves out some programs by it.
        if (await post(session, "blocked_app_started", name).catch(() => false)) asked.add(name);
      }
    } finally {
      inFlight = false;
    }
  };
}

/** The scan answers with a new list every five seconds. Keeping the old one
 * when nothing changed is what lets React skip the whole contest room. */
export const keepSameList =
  (next: string[]) =>
  (previous: string[]): string[] =>
    previous.length === next.length && previous.every((name, i) => name === next[i])
      ? previous
      : next;
