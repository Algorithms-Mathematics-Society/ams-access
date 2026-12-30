import type { StaffEvents } from "../../../lib/staff-events.ts";

/** As long as a camera without a picture is given before staff read of it. */
const TOLD_AFTER_MS = 30_000;
const KIND = "check_unavailable";
const SUBJECT = "chosen camera";

/**
 * The chosen camera is gone and another one gives the picture. Staff read of the
 * loss after the same time and in the same kind of event as without the other
 * camera; its text says which one is in use.
 */
export function createStandInNote(deps: {
  staff: Pick<StaffEvents, "seen" | "clear">;
  now: () => number;
  everyMs: number;
  contestId: string;
}) {
  const { staff, now, everyMs, contestId } = deps;
  let since: number | null = null;
  let told: string | null = null;
  return (standIn: { id: string | null; sameName: boolean } | null, scanned: string | null) => {
    // The face scan was made with this one: nothing was lost since then.
    if (!standIn || (scanned !== null && standIn.id === scanned)) {
      since = told = null;
      staff.clear(KIND, SUBJECT);
      return;
    }
    if (told !== null) {
      if (told === standIn.id) return;
      // That one is lost, too: the time counts from now.
      since = told = null;
    }
    since ??= now();
    if (now() - since < TOLD_AFTER_MS) return;
    staff.seen({
      kind: KIND,
      subject: SUBJECT,
      severity: "info",
      sentence: standIn.sameName
        ? "The chosen camera was gone. A camera with the same name is in use."
        : "The chosen camera was gone. Another camera is in use.",
      ended: "The chosen camera, or one with the same name, is in use again.",
      evidence: { check: "camera", reason: "device_missing", contest_id: contestId },
      since,
      gapMs: 0,
      everyMs,
    });
    if (!standIn.sameName) return;
    // Most often the same webcam at another port: said once, and over.
    told = standIn.id;
    staff.clear(KIND, SUBJECT);
  };
}
