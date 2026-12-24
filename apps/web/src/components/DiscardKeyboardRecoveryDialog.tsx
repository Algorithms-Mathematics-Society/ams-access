import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { AccessDialog } from "@/components/AccessDialog";

/** What giving up the saved Linux keyboard settings means, asked before it is
 * done. The same question in Settings and where contest entry is blocked. */
export function DiscardKeyboardRecoveryDialog({
  open,
  discarding,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  discarding: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <AccessDialog
      open={open}
      onClose={() => {
        if (!discarding) onKeep();
      }}
      labelId="discard-keyboard-recovery-title"
      title="Discard saved keyboard recovery?"
      width="calc(var(--spacing-10) * 12)"
    >
      <VStack gap={5}>
        <Text color="secondary">
          AMS Access will stop trying to restore the prior Linux keyboard settings. Your current
          keyboard settings will stay as they are, and the recovery evidence will be archived. This
          does not clear firewall recovery or change any contest session.
        </Text>
        <HStack gap={3} justify="end" wrap="wrap">
          <Button
            label="Keep recovery and try again"
            variant="secondary"
            onClick={onKeep}
            isDisabled={discarding}
          />
          <Button
            label={discarding ? "Discarding..." : "Discard keyboard recovery"}
            variant="destructive"
            onClick={onDiscard}
            isDisabled={discarding}
            isLoading={discarding}
          />
        </HStack>
      </VStack>
    </AccessDialog>
  );
}
