import { createPortal } from "react-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { VStack } from "@astryxdesign/core/Stack";
import { NARROW_ROOM } from "../components/workspace-styles";
import { useReturnNotice } from "./use-return-notice";

export interface RoomNotice {
  /** One for each piece of news: a notice with a new one is read out again. */
  id: string;
  status: "error" | "info" | "warning";
  title: string;
  message?: string;
}

/**
 * What a candidate is told and cannot put away: about the camera, a second
 * screen, and the time the exam window was not in front.
 *
 * It warns and nothing else: no buttons, no focus trap, nothing dimmed, the
 * editor still typeable. It was a modal whose only control was Exit contest,
 * which offered abandoning the paper as the remedy for looking down at a
 * keyboard.
 *
 * The notices have a place of their own in the layout, because nobody can close
 * one that lies over the language picker or over another message. That place is
 * the foot of the statement, so the editor keeps its size while somebody types.
 * Where no statement is in view (the lobby, a folded or covered statement, a room
 * in one column) they stand at the foot of the room.
 */
export function RoomNotices({
  camera,
  statementFoot,
  statementInView,
}: {
  /** What there is to say about the camera or the screens, if anything. */
  camera: RoomNotice | null;
  statementFoot: HTMLElement | null;
  statementInView: boolean;
}) {
  const back = useReturnNotice();
  const narrow = useMediaQuery(NARROW_ROOM);
  const notices = [camera, back].filter((notice) => notice !== null);
  const foot = statementInView && !narrow ? statementFoot : null;
  const boxes = notices.length > 0 && (
    <VStack
      gap={0}
      aria-hidden="true"
      data-room-notices={foot ? "statement" : "room"}
      style={{
        flexShrink: 0,
        borderTop: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-card)",
      }}
    >
      {notices.map(({ id, status, title, message }) => (
        <Banner
          key={id}
          role="none"
          container="section"
          status={status}
          title={title}
          description={message}
        />
      ))}
    </VStack>
  );
  return (
    <>
      {/* The words for a screen reader, once: the boxes above change their place, and a
          box that is new on the page would be read again. It is there before the first
          notice, or that one is often not read at all. */}
      <div role="status" aria-live="polite" aria-atomic="false" className="sr-only">
        {notices.map(({ id, title, message }) => (
          <p key={id}>{message ? `${title}. ${message}` : title}</p>
        ))}
      </div>
      {foot ? createPortal(boxes, foot) : boxes}
    </>
  );
}
