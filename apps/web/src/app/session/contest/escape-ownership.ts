// The native keyboard hook consumes bare Escape unless an in-app control owns it.
// Serialize writes so an editor blur/teardown cannot re-block an open popover.
let editorFocused = false;
// Focus inside an open native dialog (V-10); see dialogEscapeFocus below.
let dialogFocused = false;
const ordinaryOwners = new Set<symbol>();
let nativeWrite = Promise.resolve();

function syncNativeEscape() {
  nativeWrite = nativeWrite
    .then(async () => {
      const blocked = !editorFocused && !dialogFocused && ordinaryOwners.size === 0;
      type TauriGlobal = {
        core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      };
      const tauri = (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
      await tauri?.core.invoke("set_escape_blocked", { blocked });
    })
    .catch(() => {});
}

export function setEditorEscapeFocused(focused: boolean) {
  editorFocused = focused;
  syncNativeEscape();
}

export function acquireOrdinaryEscape(): () => void {
  const owner = Symbol("ordinary Escape owner");
  ordinaryOwners.add(owner);
  syncNativeEscape();
  return () => {
    if (!ordinaryOwners.delete(owner)) return;
    syncNativeEscape();
  };
}

type EscapeEvent = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  target: EventTarget | null;
};
type Focusable = { closest?: (selector: string) => unknown; ownerDocument?: Document | null };

/**
 * The page itself, which is what has the focus when nothing else does. macOS
 * WebKit gives a clicked button no focus, so that is the normal state after a
 * mouse click inside a dialog.
 */
function pageOf(target: Focusable | null): Document | null {
  const doc = target?.ownerDocument;
  const page: unknown = target;
  return doc && (page === doc.body || page === doc.documentElement) ? doc : null;
}

function bareEscape(e: EscapeEvent): boolean {
  return e.key === "Escape" && !e.altKey && !e.ctrlKey && !e.metaKey;
}

function bareEscapeWithin(e: EscapeEvent, selector: string): boolean {
  const target = e.target as Focusable | null;
  return bareEscape(e) && typeof target?.closest === "function" && target.closest(selector) != null;
}

/**
 * Bare Escape inside the code editor belongs to CodeMirror (D-09). Tab indents
 * there, and Escape then Tab is its documented way out; the contest's window
 * blocker swallowed that Escape, so keyboard users were trapped. The native
 * hook already lets Escape through while the editor has focus (above); the
 * page now does too. Modified Escape stays blocked everywhere.
 */
export function editorOwnsEscape(e: EscapeEvent): boolean {
  return bareEscapeWithin(e, ".cm-editor");
}

/**
 * A window lies over the room: an announcement, a question, the end of the exam. The
 * design library writes aria-modal also on a dialog or a popover that is closed, and some
 * of them stay in the page, so that alone does not count.
 */
export function windowOverRoom(): boolean {
  return [...document.querySelectorAll('dialog[open], [aria-modal="true"]:not(dialog)')].some(
    (one) => one.getClientRects().length > 0
  );
}

/** Set by a focus trap that has a dismiss callback (components/hooks.ts). */
export const ESCAPE_DISMISS_ATTRIBUTE = "data-escape-dismiss";

/**
 * Whether the contest's window blocker lets a bare Escape through: in the
 * editor (D-09), or in a dialog that decides for itself (V-10). That is an
 * open native dialog, whose own handler keeps a "required" one open (the
 * network dialog), or an overlay whose focus trap was given a dismiss
 * callback (Help, the camera-off warning). Overlays that must not be
 * dismissed (announcement, finish receipt, blocked app) carry no marker and
 * still never see Escape. Everything the blocker stops apart from that is
 * unchanged.
 */
export function escapeReachesPage(e: EscapeEvent): boolean {
  const dialogs = `dialog[open], [${ESCAPE_DISMISS_ATTRIBUTE}]`;
  if (bareEscapeWithin(e, `.cm-editor, ${dialogs}`)) return true;
  // Nothing has the focus: the key belongs to the dialog that is open.
  return bareEscape(e) && pageOf(e.target as Focusable | null)?.querySelector(dialogs) != null;
}

/** Read by screen readers on the editor (its accessible description). */
export const EDITOR_KEYS_HINT = "Tab indents code. To leave the editor, press Escape, then Tab.";

/**
 * Tell the native hook whether focus now sits in an open native dialog
 * (Leave workspace, contest information, editor dialogs). Their own handler
 * decides what Escape does, and a "required" one stays open, so while focus
 * is inside one Escape is let through, the same rule the page blocker uses
 * (V-10). The contest calls this from focusin and focusout.
 */
export function dialogEscapeFocus(target: EventTarget | null) {
  const el = target as Focusable | null;
  const focused =
    (typeof el?.closest === "function" && el.closest("dialog[open]") != null) ||
    pageOf(el)?.querySelector("dialog[open]") != null;
  if (focused === dialogFocused) return;
  dialogFocused = focused;
  syncNativeEscape();
}

/**
 * Keep the native hook in step with focus inside open dialogs, also when a
 * dialog opens or closes without a focus event: Contest information focuses
 * its heading before showModal() opens it (PR #537 review, item 4). Returns
 * the cleanup.
 */
export function watchDialogEscape(doc: Document): () => void {
  const focusIn = (e: FocusEvent) => dialogEscapeFocus(e.target);
  // Focus that goes nowhere stays with the page, unless the window lost it.
  const focusOut = (e: FocusEvent) =>
    dialogEscapeFocus(e.relatedTarget ?? (doc.hasFocus?.() ? doc.body : null));
  const recheck = () => dialogEscapeFocus(doc.activeElement);
  const observer = new MutationObserver(recheck);
  observer.observe(doc.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
  });
  doc.addEventListener("focusin", focusIn);
  doc.addEventListener("focusout", focusOut);
  doc.defaultView?.addEventListener("focus", recheck);
  return () => {
    observer.disconnect();
    doc.removeEventListener("focusin", focusIn);
    doc.removeEventListener("focusout", focusOut);
    doc.defaultView?.removeEventListener("focus", recheck);
    dialogEscapeFocus(null);
  };
}
