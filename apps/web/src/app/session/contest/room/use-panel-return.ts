import { useCallback, useEffect, useRef, type FocusEvent } from "react";
import { windowOverRoom } from "../escape-ownership";

type Place = "code" | HTMLElement | null;

/** Nobody has the focus, or the code has it, or something in the panel that is gone now. */
function focusIsFree(): boolean {
  const focused = document.activeElement;
  if (!focused || focused === document.body || focused.closest(".cm-content")) return true;
  return focused.getClientRects().length === 0;
}

/**
 * Gives the keyboard back when the reference or the docs panel is closed: to the code when
 * the student came from there, and else to the button that opened the panel. Who has the
 * keyboard elsewhere by then keeps it: a window over the room, or another field.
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
    if (windowOverRoom() || !focusIsFree()) return;
    const back = openedFromRef.current;
    const target = back === "code" ? document.querySelector<HTMLElement>(".cm-content") : back;
    target?.focus({ preventScroll: true });
  }, [open]);

  return { opening, closing, onBlurCapture };
}
