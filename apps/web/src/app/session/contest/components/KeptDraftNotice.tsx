import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";

/**
 * Shown when a restore opened the server's copy of a problem over different
 * code this device held (a newer copy saved from elsewhere won). That code is
 * kept aside, not dropped, until the candidate restores or dismisses it.
 */
export function KeptDraftNotice({
  onRestore,
  onDismiss,
}: {
  onRestore: () => void;
  onDismiss: () => void;
}) {
  return (
    <Banner
      status="warning"
      container="section"
      title="Newer saved code was opened"
      description="This device had different code for this problem. It is kept until you dismiss this notice: restore it to put it back in the editor."
      isDismissable
      onDismiss={onDismiss}
      endContent={
        <Button label="Restore the text from this device" variant="secondary" onClick={onRestore} />
      }
    />
  );
}
