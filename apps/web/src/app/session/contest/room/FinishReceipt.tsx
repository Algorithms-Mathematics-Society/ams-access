import type { ComponentProps } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { Spinner } from "@astryxdesign/core/Spinner";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import type { RestoreStatus } from "@ams/api-client";
import { ContestSponsor } from "@/components/ContestSponsor";
import { ContestOverlay } from "../components/ContestOverlay";

/** What the student reads after the end. It says only what the server confirmed. */
export function FinishReceipt({
  dialogRef,
  contestId,
  timeUpState,
  finishAnswered,
  finalDraftNote,
  finalDraftSaved,
  submitWarning,
  restoreStatus,
  requestLeave,
  runExitTeardown,
  handleSubmitConfirmed,
  goTo,
}: {
  dialogRef: ComponentProps<typeof ContestOverlay>["dialogRef"];
  contestId: string;
  timeUpState: "submitting" | "submitted" | "closed" | "terminated" | "running" | "error";
  /** The server's answer to the finish, known before the device is released. */
  finishAnswered: boolean;
  finalDraftNote: string | null;
  finalDraftSaved: boolean;
  submitWarning: string | null;
  restoreStatus: RestoreStatus | null;
  requestLeave: () => void;
  runExitTeardown: (preserveSession?: boolean) => Promise<unknown>;
  handleSubmitConfirmed: () => void;
  goTo: (path: string) => void;
}) {
  return (
    <ContestOverlay labelId="contest-ended-title" critical alert dialogRef={dialogRef}>
      <Text type="supporting" color="secondary">
        Finish receipt
      </Text>
      {timeUpState === "submitting" && finishAnswered && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Your session is over
          </Heading>
          <HStack gap={3} align="center">
            <Spinner />
            <Text color="secondary">
              The server has answered. AMS Access is giving your computer back to you.
            </Text>
          </HStack>
        </VStack>
      )}
      {timeUpState === "submitting" && !finishAnswered && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Finishing your session…
          </Heading>
          <HStack gap={3} align="center">
            <Spinner />
            <Text color="secondary">
              Waiting for the server to acknowledge your finish request.
            </Text>
          </HStack>
          <Text color="secondary">
            You can restore device controls without waiting. Completion is not yet confirmed;
            session recovery will be kept if you leave.
          </Text>
          <Button label="Restore device controls" variant="secondary" onClick={requestLeave} />
        </VStack>
      )}
      {timeUpState === "submitted" && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Session finish confirmed
          </Heading>
          <Text color="secondary">
            The server acknowledged that this session is finished. Check results status for your
            scored submissions.
          </Text>
          {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
          {submitWarning && (
            <Banner
              status="warning"
              title="Latest draft save not confirmed"
              description={submitWarning}
            />
          )}
          {!submitWarning && <ContestSponsor contestId={contestId} placement="completion" />}
        </VStack>
      )}
      {timeUpState === "closed" && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Your session closed with the contest
          </Heading>
          <Text color="secondary">
            The server closed your session when the contest ended, so there was nothing left to
            finish. Everything you submitted before the end is recorded and safe. Check results
            status for your scored submissions.
          </Text>
          {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
          {submitWarning && (
            <Banner
              status="warning"
              title="Latest draft save not confirmed"
              description={submitWarning}
            />
          )}
        </VStack>
      )}
      {timeUpState === "terminated" && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            An invigilator ended this session
          </Heading>
          <Text color="secondary">
            The server reports that an invigilator ended your session, so this finish changed
            nothing. Work you submitted before then is recorded. Ask an invigilator if you have
            questions.
          </Text>
          {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
          {submitWarning && (
            <Banner
              status="warning"
              title="Latest draft save not confirmed"
              description={submitWarning}
            />
          )}
        </VStack>
      )}
      {timeUpState === "running" && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Your session was closed by the server
          </Heading>
          <Text color="secondary">
            The server closed your session when the contest ended, and the contest has since been
            extended. Everything you submitted before then counts. To keep working, go back to Home
            and enter the contest again: setup turns proctoring back on.
          </Text>
        </VStack>
      )}
      {timeUpState === "error" && (
        <VStack gap={4}>
          <Heading level={2} id="contest-ended-title">
            Could not confirm session finish
          </Heading>
          <Banner
            status="warning"
            title="Server acknowledgement missing"
            description="The connection failed or the server did not acknowledge the finish request. You can retry now. Session recovery is kept if you return home; this screen will not keep retrying after you leave."
          />
          <Text color="secondary">
            {finalDraftSaved
              ? "Your final draft is saved on this device, but the server has not confirmed the session finish."
              : "The latest draft could not be saved on this device. Keep this app open."}{" "}
            Ask an invigilator to check your session and submissions.
          </Text>
        </VStack>
      )}
      {timeUpState !== "submitting" && restoreStatus?.pending && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title="Some device settings are still changed"
            description="Restoration is incomplete or could not be verified. Retry restoration, or return home to review recovery guidance in Settings."
          />
          <Button
            label="Retry restoration"
            variant="secondary"
            onClick={() =>
              void runExitTeardown(timeUpState === "error" || timeUpState === "running")
            }
          />
          {restoreStatus.items.length > 0 && (
            <List>
              {restoreStatus.items.map((item) => (
                <ListItem
                  key={item.label + item.fix_command}
                  label={item.label}
                  description={item.fix_command}
                />
              ))}
            </List>
          )}
        </VStack>
      )}
      {timeUpState !== "submitting" && (
        <HStack gap={3} wrap="wrap">
          {timeUpState === "error" && (
            <Button label="Retry finish" variant="primary" onClick={handleSubmitConfirmed} />
          )}
          <Button
            label="Back to home"
            variant="secondary"
            onClick={() => goTo(restoreStatus?.pending ? "/home?restore=pending" : "/home")}
          />
          <Button
            label="Check results status"
            variant="secondary"
            onClick={() => goTo(`/results?contestId=${encodeURIComponent(contestId)}`)}
          />
        </HStack>
      )}
    </ContestOverlay>
  );
}
