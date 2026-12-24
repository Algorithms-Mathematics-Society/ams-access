"use client";

import { useEffect, useState } from "react";
import { invoke, type RestoreStatus } from "@ams/api-client";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { DiscardKeyboardRecoveryDialog } from "@/components/DiscardKeyboardRecoveryDialog";

export type RestorePhase =
  | "hidden"
  | "offered"
  | "working"
  | "restored"
  | "failed"
  | "discarded"
  | "discard-failed";

/** Settings are still changed, or the reason of the block sends people here. */
export function restoreOffered(reason: string, status: RestoreStatus | null) {
  return Boolean(status?.pending) || /restore system settings/i.test(reason);
}

const NEXT = "Select Retry contest entry to go on.";

function message(phase: RestorePhase, linux: boolean) {
  switch (phase) {
    case "restored":
      return ["success", "System settings restored", NEXT] as const;
    case "discarded":
      return [
        "success",
        "Saved keyboard recovery discarded",
        `Your current keyboard settings were not changed. ${NEXT}`,
      ] as const;
    case "failed":
      return [
        "error",
        "Could not restore the system settings",
        linux
          ? "Close other programs and select Restore system settings again. If it still fails, select Discard saved keyboard recovery, or ask your invigilator for help."
          : "Close other programs and select Restore system settings again. If it still fails, ask your invigilator for help.",
      ] as const;
    case "discard-failed":
      return [
        "error",
        "Could not discard keyboard recovery",
        "Select Restore system settings again, or ask your invigilator for help.",
      ] as const;
    default:
      return [
        "warning",
        "Some system settings are still changed",
        "They were changed for an earlier check or contest. Select Restore system settings, then retry contest entry.",
      ] as const;
  }
}

/** The buttons for the phase. Giving up the saved keyboard settings is offered
 * only once restoring them has failed, and only on Linux, which keeps them. */
export function EntryRestoreView({
  phase,
  platform,
  isDisabled,
  onRestore,
  onDiscard,
}: {
  phase: RestorePhase;
  platform: string | null;
  isDisabled: boolean;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  if (phase === "hidden") return null;
  const linux = platform?.toLowerCase() === "linux";
  const [status, title, description] = message(phase, linux);
  const done = phase === "restored" || phase === "discarded";
  const failed = phase === "failed" || phase === "discard-failed";
  return (
    <VStack gap={3} style={{ flexShrink: 0 }}>
      <Banner status={status} title={title} description={description} />
      {!done && (
        <HStack gap={3} wrap="wrap">
          <Button
            label={phase === "working" ? "Restoring..." : "Restore system settings"}
            variant="primary"
            isDisabled={isDisabled || phase === "working"}
            isLoading={phase === "working"}
            onClick={onRestore}
          />
          {failed && linux && (
            <Button
              label="Discard saved keyboard recovery"
              variant="secondary"
              isDisabled={isDisabled}
              onClick={onDiscard}
            />
          )}
        </HStack>
      )}
    </VStack>
  );
}

const readStatus = () => invoke<RestoreStatus>("get_lockdown_restore_status");

export async function restoreNow(run: typeof invoke = invoke): Promise<RestorePhase> {
  try {
    const status = await run<RestoreStatus>("retry_lockdown_restore");
    return status.pending ? "failed" : "restored";
  } catch {
    return "failed";
  }
}

export async function discardNow(run: typeof invoke = invoke): Promise<RestorePhase> {
  try {
    await run("discard_keyboard_recovery");
    const status = await run<RestoreStatus>("get_lockdown_restore_status");
    // The network protection may still need restoring.
    return status.pending ? "offered" : "discarded";
  } catch {
    return "discard-failed";
  }
}

/** Puts back what an earlier check or contest left changed, where it blocks entry. */
export function EntryRestore({
  reason,
  platform,
  isDisabled,
}: {
  reason: string;
  platform: string | null;
  isDisabled: boolean;
}) {
  const [phase, setPhase] = useState<RestorePhase>("hidden");
  const [asking, setAsking] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  useEffect(() => {
    let left = false;
    void readStatus()
      .catch(() => null)
      .then((status) => {
        if (!left && restoreOffered(reason, status)) setPhase("offered");
      });
    return () => {
      left = true;
    };
  }, [reason]);

  async function restore() {
    setPhase("working");
    setPhase(await restoreNow());
  }

  async function discard() {
    setDiscarding(true);
    const next = await discardNow();
    setDiscarding(false);
    setAsking(false);
    setPhase(next);
  }

  return (
    <>
      <EntryRestoreView
        phase={phase}
        platform={platform}
        isDisabled={isDisabled}
        onRestore={() => void restore()}
        onDiscard={() => setAsking(true)}
      />
      <DiscardKeyboardRecoveryDialog
        open={asking}
        discarding={discarding}
        onKeep={() => setAsking(false)}
        onDiscard={() => void discard()}
      />
    </>
  );
}
