import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * The room's notices about the code, between the toolbar and the code.
 *
 * In a low window there is no room for all of them and for the code, which keeps
 * some lines (`editor-pane.tsx`). The notices then scroll: with the mouse, and with
 * the keyboard, so they are a stop for Tab as long as they do. A notice that comes
 * while they scroll is brought into sight, unless the candidate is at one of them.
 */
export function RoomNotices({ children }: { children: ReactNode }) {
  const areaRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const area = areaRef.current;
    const content = area?.firstElementChild;
    if (!area || !content) return;
    let known = [...content.children];
    const look = () => {
      const tooHigh = content.getBoundingClientRect().height > area.clientHeight + 1;
      setScrolls(tooHigh);
      const added = [...content.children].filter((notice) => !known.includes(notice)).at(-1);
      known = [...content.children];
      if (!added || !tooHigh || area.contains(document.activeElement)) return;
      const place = document.createRange();
      place.selectNode(added);
      // By hand: `scrollIntoView` would move the page around the editor as well.
      area.scrollTop += place.getBoundingClientRect().top - area.getBoundingClientRect().top;
    };
    const watch = new ResizeObserver(look);
    watch.observe(area);
    watch.observe(content);
    return () => watch.disconnect();
  }, []);
  return (
    <div
      ref={areaRef}
      data-room-notices
      // WebKit moves the cursor that is still in the code with Home, End and the arrows,
      // and the focus goes back there. The editor puts its cursor back by itself.
      onFocus={(event) => {
        if (event.target === event.currentTarget) document.getSelection()?.removeAllRanges();
      }}
      {...(scrolls
        ? { role: "region", "aria-label": "Notices about your code", tabIndex: 0 }
        : null)}
      style={{ minHeight: 0, overflowY: "auto", outlineOffset: "calc(var(--spacing-0-5) * -1)" }}
    >
      <div>{children}</div>
    </div>
  );
}
