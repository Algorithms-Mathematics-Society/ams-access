import { useCallback, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { postJsonKeepalive } from "@/lib/api-client";
import { resolveApiBase } from "@/lib/api-base";
import { authHeaders } from "@/lib/candidate-auth";
import { ContestOverlay } from "../components/ContestOverlay";
import { useFocusTrap } from "../components/hooks";

const API_URL = resolveApiBase();
const SUPPORT_CATEGORIES = [
  { value: "camera_not_detected", label: "Camera not detected" },
  { value: "internet_unstable", label: "Internet unstable" },
  { value: "app_crashed", label: "App crashed" },
  { value: "fullscreen_issue", label: "Fullscreen issue" },
  { value: "audio_issue", label: "Audio issue" },
  { value: "submission_issue", label: "Submission issue" },
  { value: "other", label: "Other issue" },
];

/** Stays mounted while closed: a half written report, and the list of reports sent, survive closing it. */
export function IncidentReport({
  open,
  trapActive,
  sessionId,
  contestId,
  supportTelemetry,
  onClose,
  requestLeave,
}: {
  open: boolean;
  trapActive: boolean;
  sessionId: string | null;
  contestId: string;
  supportTelemetry: Record<string, unknown>;
  onClose: () => void;
  requestLeave: () => void;
}) {
  const [supportCategory, setSupportCategory] = useState("camera_not_detected");
  const [customIssueDetail, setCustomIssueDetail] = useState("");
  const [isSendingReport, setIsSendingReport] = useState(false);
  const [reportSentSuccess, setReportSentSuccess] = useState(false);
  const [supportReportError, setSupportReportError] = useState<string | null>(null);
  // Local acknowledgements only: no organizer read/reply status is inferred.
  const [sentReports, setSentReports] = useState<
    Array<{ sessionId: string; category: string; sentAt: string }>
  >([]);
  const supportInFlightRef = useRef(false);
  async function handleSendSupportReport() {
    if (supportInFlightRef.current) return;
    if (!sessionId) {
      setSupportReportError("No active session is available. Ask an invigilator for help.");
      return;
    }
    supportInFlightRef.current = true;
    setIsSendingReport(true);
    setSupportReportError(null);
    setReportSentSuccess(false);
    try {
      const response = await postJsonKeepalive(
        `${API_URL}/participant/sessions/${sessionId}/incidents`,
        {
          category: supportCategory,
          message: customIssueDetail.trim(),
          diagnostics: { ...supportTelemetry, timestamp: new Date().toISOString() },
          contact: "",
          contest_uid: contestId,
        },
        { headers: authHeaders() },
        { timeoutMs: 10000 }
      );
      if (!response.ok) throw new Error("Report not acknowledged");
      setSentReports((reports) =>
        [
          { sessionId, category: supportCategory, sentAt: new Date().toISOString() },
          ...reports,
        ].slice(0, 10)
      );
      setReportSentSuccess(true);
    } catch {
      setSupportReportError(
        "Could not confirm your report was sent. Your details are still here. Retry, or ask an invigilator for help."
      );
    } finally {
      supportInFlightRef.current = false;
      setIsSendingReport(false);
    }
  }

  const closeSupport = useCallback(() => {
    if (supportInFlightRef.current) return;
    onClose();
    setSupportReportError(null);
    if (reportSentSuccess) {
      setReportSentSuccess(false);
      setSupportCategory("camera_not_detected");
      setCustomIssueDetail("");
    }
  }, [reportSentSuccess, onClose]);

  const supportDialogRef = useFocusTrap<HTMLDivElement>(open && trapActive, closeSupport);

  if (!open) return null;
  return (
    <ContestOverlay labelId="support-modal-title" dialogRef={supportDialogRef} wide>
      <VStack gap={2}>
        <Heading level={2} id="support-modal-title">
          Report an incident
        </Heading>
        <Text color="secondary">
          Choose the issue you’re experiencing. Device diagnostics are included with your report.
        </Text>
      </VStack>
      {reportSentSuccess ? (
        <VStack gap={4}>
          <Banner
            status="success"
            title="Report sent"
            description="Your incident report has been sent. You can return to your contest."
          />
          <Button label="Back to contest" variant="primary" onClick={closeSupport} />
        </VStack>
      ) : (
        <>
          {supportReportError && (
            <Banner
              status="error"
              title="Report not confirmed"
              description={supportReportError}
              role="alert"
            />
          )}
          <RadioList
            label="Issue"
            value={supportCategory}
            onChange={setSupportCategory}
            htmlName="supportCategory"
            isDisabled={isSendingReport}
          >
            {SUPPORT_CATEGORIES.map((opt) => (
              <RadioListItem key={opt.value} value={opt.value} label={opt.label} />
            ))}
          </RadioList>
          <TextArea
            label="What happened?"
            isOptional={supportCategory !== "other"}
            isRequired={supportCategory === "other"}
            description="Include the problem and what you were doing when the issue occurred."
            placeholder="Describe what happened…"
            value={customIssueDetail}
            onChange={setCustomIssueDetail}
            isDisabled={isSendingReport}
            hasSpellCheck={false}
            rows={3}
          />
          <HStack gap={3} wrap="wrap">
            <Button
              label={isSendingReport ? "Sending…" : "Submit report"}
              variant="primary"
              onClick={handleSendSupportReport}
              isDisabled={
                isSendingReport || (supportCategory === "other" && !customIssueDetail.trim())
              }
            />
            <Button
              label="Cancel"
              variant="secondary"
              onClick={closeSupport}
              isDisabled={isSendingReport}
            />
          </HStack>
        </>
      )}
      <Button label="Leave contest" variant="secondary" onClick={requestLeave} />
      {sentReports.some((report) => report.sessionId === sessionId) && (
        <VStack
          as="section"
          gap={3}
          aria-label="Recent reports"
          style={{
            borderTop: "var(--border-width) solid var(--color-border)",
            paddingTop: "var(--spacing-4)",
          }}
        >
          <Text weight="medium">Recent reports</Text>
          <Text type="supporting" color="secondary">
            Last 10 reports confirmed during this visit. This list clears when you reload or leave
            the contest. Organizer replies are not shown here.
          </Text>
          {sentReports
            .filter((report) => report.sessionId === sessionId)
            .map((report, index) => (
              <HStack key={`${report.sentAt}-${index}`} gap={3} justify="between" wrap="wrap">
                <Text>
                  {SUPPORT_CATEGORIES.find((category) => category.value === report.category)
                    ?.label ?? "Other issue"}
                </Text>
                <Text type="supporting" color="secondary">
                  Sent{" "}
                  {new Date(report.sentAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </Text>
              </HStack>
            ))}
        </VStack>
      )}
      <VStack
        as="details"
        gap={3}
        style={{
          borderTop: "var(--border-width) solid var(--color-border)",
          paddingTop: "var(--spacing-4)",
        }}
      >
        <summary
          tabIndex={0}
          style={{ cursor: "pointer", fontWeight: "var(--font-weight-medium)" }}
        >
          Attached diagnostics
        </summary>
        <pre
          style={{
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            maxHeight: "calc(var(--spacing-10) * 5)",
            overflowY: "auto",
            padding: "var(--spacing-4)",
            background: "var(--color-background-body)",
            borderRadius: "var(--radius-element)",
          }}
        >
          {JSON.stringify(supportTelemetry, null, 2)}
        </pre>
      </VStack>
    </ContestOverlay>
  );
}
