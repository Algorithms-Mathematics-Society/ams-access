import { memo, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { serverNow } from "@/lib/proctor-api";
import { NOT_AUTO_SUBMITTED, submitReminderStage, submitReminderTitle } from "../classic-scoring";
import { remainingMs, type ClockSnapshot } from "../session-clock";
import { useCountdown } from "./hooks";

/** Says that unsent code is never judged: once on entry, again ten minutes
 *  and one minute before the end. Each can be dismissed on its own. */
export const SubmitReminder = memo(function SubmitReminder({
  clock,
  announceAtStart,
  notSubmitted,
}: {
  clock: ClockSnapshot;
  /** False until the contest's rules are confirmed. */
  announceAtStart: boolean;
  /** Letters of the problems without a submission; null when not known. */
  notSubmitted: string | null;
}) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  // Re-renders this banner alone, once a second.
  useCountdown(clock);
  const stage = submitReminderStage(remainingMs(clock, serverNow()));
  if (!stage || dismissed.includes(stage) || (stage === "start" && !announceAtStart)) return null;
  return (
    <Banner
      key={stage}
      status={stage === "start" ? "info" : "warning"}
      container="section"
      role="status"
      title={submitReminderTitle(stage)}
      description={
        stage !== "start" && notSubmitted
          ? `${NOT_AUTO_SUBMITTED} No submission yet: ${notSubmitted}.`
          : NOT_AUTO_SUBMITTED
      }
      isDismissable
      onDismiss={() => setDismissed((previous) => [...previous, stage])}
    />
  );
});
