import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { AccessDialog } from "@/components/AccessDialog";
import { acquireOrdinaryEscape } from "../escape-ownership";

const SoloBenchmarks = dynamic(
  () => import("./SoloBenchmarks").then((m) => ({ default: m.SoloBenchmarks })),
  {
    ssr: false,
    loading: () => <Text role="status">Opening…</Text>,
  }
);

/** The individual benchmarking round's counterpart to the Team panel.
 *
 *  One section, because there is only one thing to show: this contestant's
 *  own measurements. No roster — they work alone; no integration — there is
 *  nothing to integrate; no standings — the organizers chose to publish no
 *  ranks until the round is over, so a panel that showed them would be the
 *  only place the decision leaked.
 */
export default function JudgeWorkspacePanel({
  contestUid,
  suspended,
}: {
  contestUid: string;
  suspended: boolean;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (suspended) setOpen(false);
  }, [suspended]);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldRestoreFocus = useCallback(() => !suspendedRef.current, []);
  useEffect(() => {
    if (!open || suspended) return;
    const releaseEscape = acquireOrdinaryEscape();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || suspendedRef.current) return;
      // A zoomed flamegraph takes this Escape to zoom out; the next one closes.
      if ((event.target as Element | null)?.closest?.("[data-owns-escape]")) return;
      event.preventDefault();
      setOpen(false);
    };
    // Contest lockdown consumes Escape before the dialog's document listener.
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      releaseEscape();
    };
  }, [open, suspended]);
  return (
    <>
      <Button
        label="Judge"
        size="sm"
        variant="secondary"
        isDisabled={suspended}
        onClick={() => setOpen(true)}
      />
      {open && !suspended && (
        <AccessDialog
          open
          onClose={() => setOpen(false)}
          title="Judge"
          // A view, not a prompt: a flamegraph and a trend chart do not fit a
          // centred box, and they are read together.
          width="calc(100vw - var(--spacing-6))"
          height="calc(100dvh - var(--spacing-6))"
          labelId="judge-workspace-dialog"
          shouldRestoreFocus={shouldRestoreFocus}
        >
          <VStack gap={4}>
            <SoloBenchmarks contestUid={contestUid} visible />
          </VStack>
        </AccessDialog>
      )}
    </>
  );
}
