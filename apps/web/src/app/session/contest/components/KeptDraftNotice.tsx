import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";

/**
 * Shown when a restore opened the server's copy of a problem over different
 * code this device held (a newer copy saved from elsewhere won). That code is
 * kept aside, not dropped, until the candidate restores or dismisses it.
 *
 * `onlyInMemory`: setting it aside failed (storage full or blocked), so the
 * problem is not saved on this device until the candidate chooses.
 * `restoreFailed`: Restore put it in the editor but writing it to this device
 * failed; it stays kept and Restore retries. `locked`: after the bell the
 * editor cannot be changed, so there is no restore; the code stays kept.
 */
export function KeptDraftNotice({
  onRestore,
  onDismiss,
  onlyInMemory = false,
  restoreFailed = false,
  replacedEarlier = false,
  locked = false,
}: {
  onRestore: () => void;
  onDismiss: () => void;
  onlyInMemory?: boolean;
  restoreFailed?: boolean;
  /** Only one copy is kept: this one replaced different code kept earlier. */
  replacedEarlier?: boolean;
  locked?: boolean;
}) {
  const kept = restoreFailed
    ? "It is in the editor but could not be saved on this device yet, so it stays kept here."
    : onlyInMemory
      ? "It could not be set aside on this device, so this problem is not saved here until you restore it or dismiss this notice."
      : "It is kept until you dismiss this notice.";
  const action = locked
    ? "The editor is locked, so it cannot be put back."
    : restoreFailed
      ? "Restore again to retry saving it."
      : "Restore it to put it back in the editor.";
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
          <span>{`This device had different code for this problem. ${kept}${replacedEarlier ? " It replaces code kept from an earlier restore, which is no longer kept." : ""} ${action}`}</span>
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
