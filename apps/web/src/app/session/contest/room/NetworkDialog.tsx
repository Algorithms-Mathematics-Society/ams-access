import type { Ref } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog } from "@astryxdesign/core/Dialog";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { connectionDraftAssurance } from "../contest-confidence";

export function NetworkDialog({
  open,
  dialogRef,
  retryBeatRef,
  requestLeave,
}: {
  open: boolean;
  dialogRef: Ref<HTMLDialogElement>;
  /** Asks the server again now; read at the press, so always the newest. */
  retryBeatRef: { readonly current: () => void };
  requestLeave: () => void;
}) {
  return (
    <Dialog
      className="contest-network-dialog"
      ref={dialogRef}
      tabIndex={-1}
      isOpen={open}
      onOpenChange={() => {}}
      purpose="required"
      padding={6}
      width="calc(var(--spacing-10) * 12)"
      maxHeight="calc(100dvh - var(--spacing-8))"
      aria-labelledby="network-disconnection-title"
      aria-describedby="network-disconnection-assurance"
    >
      <VStack gap={4}>
        <Heading level={2} id="network-disconnection-title">
          Reconnecting to the exam server
        </Heading>

        <Text id="network-disconnection-assurance" role="status">
          {connectionDraftAssurance(false)}
        </Text>
        <HStack gap={3} align="center">
          <Spinner />
          <Text color="secondary">We will check your session when the connection returns.</Text>
        </HStack>
        <Text color="secondary">
          The contest timer continues to run while disconnected or away.
        </Text>
        <Text color="secondary">
          Exit Contest to connect using your computer’s network settings, then reopen AMS Access and
          resume. Returning depends on the contest’s current entry rules.
        </Text>
        <HStack gap={3} justify="end" wrap="wrap">
          <Button label="Check Again" variant="secondary" onClick={() => retryBeatRef.current()} />
          <Button label="Exit Contest" variant="secondary" onClick={requestLeave} />
        </HStack>
      </VStack>
    </Dialog>
  );
}
