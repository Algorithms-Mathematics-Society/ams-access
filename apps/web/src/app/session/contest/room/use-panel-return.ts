import { useCallback, useEffect, useRef, type FocusEvent } from "react";

type Place = "code" | HTMLElement | null;

/**
 * Gives the keyboard back when the reference or the docs panel is closed: to the code when
 * the student came from there, and else to the button that opened the panel.
 */
export function usePanelReturn(open: boolean) {
  /** What the code lost the focus to. WebKit on a Mac gives a pressed button no focus: null. */
  const codeLeftForRef = useRef<EventTarget | null | undefined>(undefined);
  const openedFromRef = useRef<Place>(null);
  const closedRef = useRef(false);

  const here = useCallback((): Place => {
    const { activeElement, body } = document;
    const focused = activeElement === body ? null : (activeElement as HTMLElement | null);
    return codeLeftForRef.current === focused ? "code" : focused;
  }, []);
  const opening = useCallback(() => {
    openedFromRef.current = here();
  }, [here]);
  const closing = useCallback(() => {
    if (here() === "code") openedFromRef.current = "code";
    closedRef.current = true;
  }, [here]);
  const onBlurCapture = useCallback((event: FocusEvent) => {
    if ((event.target as Element).closest(".cm-content"))
      codeLeftForRef.current = event.relatedTarget;
  }, []);

  useEffect(() => {
    if (open || !closedRef.current) return;
    closedRef.current = false;
    const back = openedFromRef.current;
    const target = back === "code" ? document.querySelector<HTMLElement>(".cm-content") : back;
    target?.focus({ preventScroll: true });
  }, [open]);

  return { opening, closing, onBlurCapture };
}
