import type { StaffEvents } from "../../../lib/staff-events.ts";

/**
 * The chosen camera is gone and another one gives the picture. For staff that is
 * the same loss as without any picture: the same check, the same time until they
 * read of it, and one end. Only the text says that another one is in use.
 */
export function createStandInNote(deps: {
  staff: Pick<StaffEvents, "bad" | "isOpen">;
  contestId: string;
  standIn: () => { id: string | null; sameName: boolean } | null;
  /** The camera of the face scan: with that one nothing was lost since then. */
  scanned: () => string | null;
}) {
  // One with the same name is most often the same webcam at another port: said
  // once, and over.
  let said: string | null = null;
  const other = () => {
    const standIn = deps.standIn();
    if (!standIn) said = null;
    if (!standIn || standIn.id === null) return standIn;
    return standIn.id === said || standIn.id === deps.scanned() ? null : standIn;
  };
  // Both are asked only while there is a picture.
  return {
    /** The picture is not the one of the chosen camera. */
    gone: () => other() !== null,
    look(): void {
      const standIn = other();
      if (!standIn) return;
      deps.staff.bad("camera", "device_missing", { contest_id: deps.contestId }, false, {
        sentence: standIn.sameName
          ? "The chosen camera was gone. A camera with the same name is in use."
          : "The chosen camera was gone. Another camera is in use.",
        ended: "The chosen camera, or one with the same name, is in use again.",
      });
      if (standIn.sameName && deps.staff.isOpen("check_unavailable", "camera")) said = standIn.id;
    },
  };
}
