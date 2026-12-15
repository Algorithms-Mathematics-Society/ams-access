import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";

/**
 * Shown when a restore opened the server's copy of a problem over different
 * code this device held (a newer copy saved from elsewhere won). That code is
 * kept aside, not dropped, until the candidate restores or dismisses it.
 *
 * `onlyInMemory`: storing it aside failed (storage full or blocked), so it
 * exists only in this window, and the problem is not saved on this device
 * until the candidate chooses. `locked`: after the bell the editor cannot be
 * changed, so there is no restore; the code stays kept.
 */
export function KeptDraftNotice({
  onRestore,
  onDismiss,
  onlyInMemory = false,
  locked = false,
}: {
  onRestore: () => void;
  onDismiss: () => void;
  onlyInMemory?: boolean;
  locked?: boolean;
}) {
  const kept = onlyInMemory
    ? "It could not be stored on this device, so it is held only until this window closes, and this problem is not saved on this device until you choose."
    : "It is kept until you dismiss this notice.";
  const action = locked
    ? "The editor is locked, so it cannot be put back."
    : "Restore it to put it back in the editor.";
  return (
    <Banner
      status="warning"
      container="section"
      title="Newer saved code was opened"
      description={`This device had different code for this problem. ${kept} ${action}`}
      isDismissable
      onDismiss={onDismiss}
      endContent={
        locked ? undefined : (
          <Button
            label="Restore the text from this device"
            variant="secondary"
            onClick={onRestore}
          />
        )
      }
    />
  );
}
