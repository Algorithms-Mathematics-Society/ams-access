import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { AccessDialog } from "@/components/AccessDialog";

export function LeaveDialog({
  draftSaved,
  requestPending,
  onStay,
  onLeave,
}: {
  draftSaved: boolean;
  /** A Submit or a finish has not been answered yet. */
  requestPending: boolean;
  onStay: () => void;
  onLeave: () => void;
}) {
  return (
    <AccessDialog
      open
      onClose={onStay}
      title="Leave this workspace?"
      width="calc(var(--spacing-10) * 12)"
      labelId="leave-contest-title"
    >
      <VStack gap={4}>
        <Text>
          Leaving restores device controls. It does not submit your solutions or confirm that your
          attempt has finished. The contest timer does not pause.
        </Text>
        <Text color="secondary">
          {!draftSaved
            ? "The latest draft save could not be confirmed. Leaving may lose unsaved edits."
            : "Your drafts are saved on this device. Drafts are not submitted solutions."}{" "}
          Returning depends on the contest’s current entry rules.
        </Text>
        {requestPending && (
          <Text color="secondary">
            A server request is still pending. Leaving cannot confirm or cancel its outcome.
          </Text>
        )}
        <HStack gap={3} wrap="wrap" justify="end">
          <Button label="Stay here" variant="secondary" onClick={onStay} />
          <Button label="Leave workspace" variant="primary" onClick={onLeave} />
        </HStack>
      </VStack>
    </AccessDialog>
  );
}
