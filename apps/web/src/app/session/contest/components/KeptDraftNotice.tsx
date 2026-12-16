import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";

/**
 * Shown when a restore opened the server's copy of a problem over different
 * code this device held (a newer copy saved from elsewhere won). That code is
 * kept aside, not dropped, until the candidate restores or dismisses it.
 *
 * `onlyInMemory`: setting it aside failed (storage full or blocked), so the
 * problem is not saved on this device until the candidate chooses.
 * `restoreFailed`: Restore could not save it on this device, so nothing
 * changed; it stays kept and Restore retries. `more`, `droppedOldest`: older
 * kept copies (see `keep`). `locked`: after the bell the
 * editor cannot be changed, so there is no restore; the code stays kept.
 */
export function KeptDraftNotice({
  onRestore,
  onDismiss,
  onlyInMemory = false,
  restoreFailed = false,
  more = 0,
  droppedOldest = false,
  locked = false,
}: {
  onRestore: () => void;
  onDismiss: () => void;
  onlyInMemory?: boolean;
  restoreFailed?: boolean;
  /** How many older kept copies there are besides this one. */
  more?: number;
  /** The oldest kept copy was dropped to stay within the cap. */
  droppedOldest?: boolean;
  locked?: boolean;
}) {
  const kept = restoreFailed
    ? "It could not be restored: this device could not save it, so nothing was changed and it stays kept."
    : onlyInMemory
      ? "It could not be set aside on this device, so this problem is not saved here until you restore it or dismiss this notice."
      : "It is kept until you dismiss this notice.";
  const older = more ? ` ${more} older ${more === 1 ? "copy is" : "copies are"} kept too.` : "";
  const dropped = droppedOldest ? " The oldest kept copy was dropped to make room." : "";
  const action = locked
    ? "The editor is locked, so it cannot be put back."
    : restoreFailed
      ? "Restore again to retry. Dismiss discards this copy."
      : "Restore swaps it with the code in the editor, which is kept in its place. Dismiss discards this copy.";
  // The action sits under the text, not beside it: beside it, the text
  // column narrowed and the notice grew tall enough to leave a compact
  // editor (1024x640) about 7 px high. Inline spans: the description may be
  // rendered inside a paragraph.
  return (
    <Banner
      status="warning"
      container="section"
      title="Newer saved code was opened"
      description={
        <span
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            columnGap: "var(--spacing-3)",
            rowGap: "var(--spacing-1)",
          }}
        >
          <span>{`This device had different code for this problem. ${kept}${older}${dropped} ${action}`}</span>
          {locked ? null : (
            <Button
              label="Restore the text from this device"
              variant="secondary"
              size="sm"
              onClick={onRestore}
            />
          )}
        </span>
      }
      isDismissable
      onDismiss={onDismiss}
    />
  );
}
