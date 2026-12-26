import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { dateTimeFormatter } from "@/lib/date-time-format";
import { formatCountdown } from "../format-countdown";
import { Spinner } from "./ui";

/** The last step while the contest has not started yet. */
export function WaitingForStart({
  ready,
  waitMs,
  startAt,
}: {
  ready: boolean;
  waitMs: number;
  startAt: string;
}) {
  return (
    <VStack gap={5}>
      <Heading level={2}>{ready ? "Ready for the start." : "Preparing your contest."}</Heading>
      <Text color="secondary">
        {ready
          ? "Your workspace will open automatically when the contest begins. Keep this app open."
          : "Wait while your entry checks finish."}
      </Text>
      <VStack gap={2}>
        <Text type="supporting" color="secondary">
          Starts in
        </Text>
        <Text
          style={{
            fontSize: "var(--font-size-4xl)",
            fontVariantNumeric: "tabular-nums",
            lineHeight: "var(--text-display-1-leading)",
          }}
        >
          {formatCountdown(waitMs)}
        </Text>
        <Text type="supporting" color="secondary">
          at{" "}
          {dateTimeFormatter({
            hour: "2-digit",
            minute: "2-digit",
          }).format(new Date(startAt))}
        </Text>
      </VStack>
    </VStack>
  );
}

/** The last step while the entry checks run after the start. */
export function VerifyingEntry({ progress }: { progress: string }) {
  return (
    <VStack gap={4}>
      <Heading level={2}>Verifying contest entry</Heading>
      <Text color="secondary">
        Your setup results are retained. We now verify the current contest session and device
        protection before opening the workspace. Exit setup stays available.
      </Text>
      <HStack gap={3} align="center">
        <Spinner />
        <Text type="supporting" color="secondary">
          {progress}…
        </Text>
      </HStack>
    </VStack>
  );
}
