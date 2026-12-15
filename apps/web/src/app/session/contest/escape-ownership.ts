// The native keyboard hook consumes bare Escape unless an in-app control owns it.
// Serialize writes so an editor blur/teardown cannot re-block an open popover.
let editorFocused = false;
const ordinaryOwners = new Set<symbol>();
let nativeWrite = Promise.resolve();

function syncNativeEscape() {
  nativeWrite = nativeWrite
    .then(async () => {
      const blocked = !editorFocused && ordinaryOwners.size === 0;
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

/**
 * Bare Escape inside the code editor belongs to CodeMirror (D-09). Tab indents
 * there, and Escape then Tab is its documented way out; the contest's window
 * blocker swallowed that Escape, so keyboard users were trapped. The native
 * hook already lets Escape through while the editor has focus (above); the
 * page now does too. Modified Escape stays blocked everywhere.
 */
export function editorOwnsEscape(e: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  target: EventTarget | null;
}): boolean {
  const target = e.target as { closest?: (selector: string) => unknown } | null;
  return (
    e.key === "Escape" &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    typeof target?.closest === "function" &&
    target.closest(".cm-editor") != null
  );
}

/** Read by screen readers on the editor (its accessible description). */
export const EDITOR_KEYS_HINT = "Tab indents code. To leave the editor, press Escape, then Tab.";
