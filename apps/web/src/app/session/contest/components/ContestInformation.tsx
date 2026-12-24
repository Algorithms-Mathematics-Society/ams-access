import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Info } from "lucide-react";
import { IconButton } from "@ams/shared-ui";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { AccessDialog } from "@/components/AccessDialog";
import { clockIsSynchronised, serverNow } from "@/lib/proctor-api";
import { clockDifferenceMessage, contestTimestamp } from "../contest-information";
import type { ContestMeta } from "./questions";

/** On-demand information: no polling or recurring timer, editor stays mounted. */
export const ContestInformation = memo(function ContestInformation({
  contest,
  suspended,
  rules = [],
}: {
  contest: ContestMeta | null;
  /** ICPC and IOI contests only: see `contestRules`. */
  rules?: readonly string[];
  suspended: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [clockMessage, setClockMessage] = useState<string | null>(null);
  const latest = useRef(suspended);
  latest.current = suspended;
  useEffect(() => {
    if (suspended) setOpen(false);
  }, [suspended]);
  const shouldRestoreFocus = useCallback(() => !latest.current, []);
  useEffect(() => {
    if (!open || suspended) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    // Existing kiosk handling consumes Escape before document listeners.
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [open, suspended]);
  return (
    <>
      <IconButton
        label="Contest info"
        tooltip="Contest info"
        icon={<Info size={16} aria-hidden="true" />}
        variant="secondary"
        isDisabled={suspended}
        onClick={() => {
          setClockMessage(clockDifferenceMessage(clockIsSynchronised(), serverNow(), Date.now()));
          setOpen(true);
        }}
      />
      {open && !suspended && (
        <AccessDialog
          open
          onClose={() => setOpen(false)}
          title="Contest information"
          labelId="contest-information"
          width="min(calc(100vw - var(--spacing-8)), calc(var(--spacing-10) * 16))"
          shouldRestoreFocus={shouldRestoreFocus}
        >
          <VStack gap={6} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <VStack gap={3}>
              <Heading level={3}>{contest?.title ?? "Contest"}</Heading>
              <HStack gap={6} wrap="wrap">
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">
                    Starts (UTC)
                  </Text>
                  <Text>{contestTimestamp(contest?.start_at)}</Text>
                </VStack>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">
                    Ends (UTC)
                  </Text>
                  <Text>
                    {contest?.end_at === null
                      ? "No scheduled deadline"
                      : contestTimestamp(contest?.end_at)}
                  </Text>
                </VStack>
              </HStack>
              <Text type="supporting" color="secondary">
                Server times apply. Leaving or reconnecting does not pause the timer. Extensions
                apply when the server updates the deadline.
              </Text>
              {clockMessage && <Text role="status">{clockMessage}</Text>}
            </VStack>
            {rules.length > 0 && (
              <VStack gap={2}>
                <Heading level={3}>Scoring</Heading>
                {rules.map((rule) => (
                  <Text key={rule}>{rule}</Text>
                ))}
              </VStack>
            )}
          </VStack>
        </AccessDialog>
      )}
    </>
  );
});
