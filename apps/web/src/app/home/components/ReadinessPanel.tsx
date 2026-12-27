"use client";

import { memo, useState } from "react";
import { Card } from "@astryxdesign/core/Card";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { List, ListItem } from "@astryxdesign/core/List";
import { Button } from "@astryxdesign/core/Button";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Icon } from "@astryxdesign/core/Icon";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import type { ReadinessReport } from "@ams/api-client";
import { readinessCheckCopy } from "./utils";
import { fixLabel, readinessFindings } from "./readiness-advisories";
import { CHECK_KINDS } from "./readiness-blocking";
import type { ReadinessState, ReadinessStatus, ContestantReadinessContext } from "./types";

const checks = [
  ["network", "Network connection"],
  ["camera", "Camera"],
  ["mic", "Microphone"],
  ["keyboard", "Keyboard lockdown"],
  ["platform", "Platform support"],
  ["restrictedApps", "Restricted apps"],
] as const;

export const ReadinessWidget = memo(function ReadinessWidget({
  readiness,
  report,
  blocks,
  onSettingsRedirect,
  theme,
  onResolve,
  context,
  onPracticeRun,
  onCheckAgain,
  platformNotice,
}: {
  readiness: ReadinessState;
  report?: ReadinessReport | null;
  /** From `checkBlocksEntry`: a failed check keeps the candidate out. */
  blocks: (key: string) => boolean;
  onSettingsRedirect: () => void;
  theme: "dark" | "light";
  onResolve?: (key: string) => void;
  context?: ContestantReadinessContext;
  onPracticeRun?: () => void;
  /** Runs the whole device check once more. */
  onCheckAgain?: () => Promise<ReadinessState | null>;
  platformNotice?: string;
}) {
  const [checkingAgain, setCheckingAgain] = useState(false);
  const [checkedAgain, setCheckedAgain] = useState<string | null>(null);
  const { fixes, warnings } = readinessFindings(readiness, report, blocks);
  const mustFix = (key: keyof ReadinessState) => fixes.some((fix) => fix.key === key);
  const failedChecks = checks.filter(([key]) => readiness[key] === "fail" && !mustFix(key));
  const attentionCount = fixes.length + failedChecks.length;
  // Advisory: real results that do not stop the candidate entering. Without a
  // bucket of their own these matched nothing and disappeared from the panel
  // entirely, while the log underneath still reported them.
  const advisoryChecks = report ? [] : checks.filter(([key]) => readiness[key] === "warn");
  const unavailableChecks = checks.filter(
    ([key]) => readiness[key] === "unavailable" && !mustFix(key)
  );
  const pendingChecks = checks.filter(([key]) => readiness[key] === "checking");
  const passedChecks = checks.filter(([key]) => readiness[key] === "ok");
  const policyNeedsReview =
    context?.status === "blocked_by_policy" ||
    context?.status === "needs_action" ||
    context?.status === "advisory_warning";
  const summary =
    attentionCount > 0
      ? `${attentionCount} ${attentionCount === 1 ? "check needs" : "checks need"} attention`
      : pendingChecks.length > 0 || context?.status === "checking"
        ? "Checking your setup"
        : policyNeedsReview
          ? "Review your setup"
          : unavailableChecks.length > 0
            ? "Some checks are not verified"
            : "Checks complete";

  return (
    <Card
      padding={6}
      aria-labelledby="device-readiness-heading"
      style={{ border: 0, borderRadius: "var(--radius-container)" }}
    >
      <VStack gap={5}>
        <VStack gap={3}>
          <Heading level={4} accessibilityLevel={2} id="device-readiness-heading">
            Device readiness
          </Heading>
          <VStack gap={2} role="status">
            <Text type="large" weight="medium">
              {summary}
            </Text>
            <Text type="supporting">
              {context?.message ?? "Review these checks before entering a contest."}
            </Text>
          </VStack>
        </VStack>

        {platformNotice && <Text role="status">{platformNotice}</Text>}

        {attentionCount > 0 && (
          <VStack as="section" gap={2} aria-label="Checks needing attention">
            <List density="compact" aria-label="Checks needing attention">
              {fixes.map(({ key, kind, detail, contestDecides }) => (
                <ReadinessItem
                  key={kind}
                  label={checks.find(([row]) => row === key)?.[1] ?? readinessCheckCopy(kind).label}
                  status="fail"
                  contestDecides={contestDecides}
                  detail={detail}
                  theme={theme}
                  onResolve={onResolve && key ? () => onResolve(key) : undefined}
                />
              ))}
              {failedChecks.map(([key, label]) => (
                <ReadinessItem
                  key={key}
                  label={label}
                  status={readiness[key]}
                  blocks={false}
                  theme={theme}
                  onResolve={onResolve ? () => onResolve(key) : undefined}
                />
              ))}
            </List>
          </VStack>
        )}

        {/* An extra display has no guide with a button of its own. A check that finds
            it gone leaves the button, which has the focus, and says when it ran. */}
        {onCheckAgain && (fixes.some(({ key }) => !key) || checkingAgain || checkedAgain) && (
          <VStack gap={checkedAgain ? 2 : 0}>
            <Button
              label="Check again"
              variant="secondary"
              width="100%"
              isLoading={checkingAgain}
              // Not disabled meanwhile: that would drop the keyboard focus.
              isInterruptible
              onClick={() => {
                if (checkingAgain) return;
                setCheckingAgain(true);
                setCheckedAgain(null);
                void onCheckAgain()
                  .then((rows) =>
                    setCheckedAgain(
                      rows
                        ? `Checked at ${new Date().toLocaleTimeString([], { hour12: false })}.`
                        : "The check did not finish. Wait a moment, then run it again."
                    )
                  )
                  .finally(() => setCheckingAgain(false));
              }}
            />
            <Text type="supporting" role="status">
              {checkedAgain}
            </Text>
          </VStack>
        )}

        {warnings.length > 0 && (
          <VStack as="section" gap={2} aria-label="Policy warnings">
            <Text type="supporting">Warnings to review</Text>
            <List density="compact" aria-label="Policy warnings">
              {warnings.map((check) => {
                const label = readinessCheckCopy(check.kind).label;
                // Only the checks with a row of their own have a guide.
                const row = checks.find(([key]) => CHECK_KINDS[key] === check.kind)?.[0];
                const open = row && onResolve ? () => onResolve(row) : undefined;
                return (
                  <ListItem
                    key={check.kind}
                    style={open ? { minHeight: "var(--spacing-10)" } : undefined}
                    label={
                      open ? (
                        <>
                          <VisuallyHidden>Resolve </VisuallyHidden>
                          {label}
                        </>
                      ) : (
                        label
                      )
                    }
                    description={
                      check.detail ||
                      (check.outcome === "unknown"
                        ? "Not verified on this device"
                        : readinessCheckCopy(check.kind).fail)
                    }
                    aria-label={open ? `Resolve ${label.toLowerCase()}: Warning` : undefined}
                    onClick={open}
                    endContent={open ? <Icon icon="chevronRight" size="sm" /> : undefined}
                  />
                );
              })}
            </List>
          </VStack>
        )}

        {advisoryChecks.length > 0 && (
          <VStack as="section" gap={2} aria-label="Advisory checks">
            <HStack gap={2} align="center">
              <StatusDot variant="warning" label="Advisory" />
              <Text type="supporting">Warnings to review: contest policy determines entry</Text>
            </HStack>
            <List density="compact" aria-label="Advisory checks">
              {advisoryChecks.map(([key, label]) => (
                <ReadinessItem
                  key={key}
                  label={label}
                  status={readiness[key]}
                  theme={theme}
                  onResolve={onResolve ? () => onResolve(key) : undefined}
                />
              ))}
            </List>
          </VStack>
        )}

        {unavailableChecks.length > 0 && (
          <VStack as="section" gap={2} aria-label="Unverified checks">
            <Text type="supporting">
              Not verified: review the contest’s required checks before entry
            </Text>
            <List density="compact" aria-label="Unverified checks">
              {unavailableChecks.map(([key, label]) => (
                <ReadinessItem
                  key={key}
                  label={label}
                  status={readiness[key]}
                  theme={theme}
                  onResolve={onResolve ? () => onResolve(key) : undefined}
                />
              ))}
            </List>
          </VStack>
        )}

        {pendingChecks.length > 0 && (
          <VStack as="section" gap={2} aria-label="Checks in progress">
            <HStack gap={2} align="center">
              <StatusDot variant="neutral" label="Checking" />
              <Text type="supporting">Checking</Text>
            </HStack>
            <List density="compact" aria-label="Checks in progress">
              {pendingChecks.map(([key, label]) => (
                <ReadinessItem key={key} label={label} status={readiness[key]} theme={theme} />
              ))}
            </List>
          </VStack>
        )}

        {passedChecks.length > 0 && (
          <Collapsible
            defaultIsOpen={false}
            trigger={
              <HStack as="span" gap={2} align="center">
                <StatusDot variant="success" label="Passed" />
                <Text type="supporting">
                  {passedChecks.length} {passedChecks.length === 1 ? "check" : "checks"} passed
                </Text>
              </HStack>
            }
          >
            <List density="compact" aria-label="Passed checks">
              {passedChecks.map(([key, label]) => (
                <ReadinessItem key={key} label={label} status={readiness[key]} theme={theme} />
              ))}
            </List>
          </Collapsible>
        )}

        <VStack gap={2}>
          {onPracticeRun && (
            <Button
              label="Test setup"
              variant="secondary"
              onClick={onPracticeRun}
              width="100%"
              icon={<Icon icon="wrench" size="sm" />}
            />
          )}
          <Button
            label="Open settings"
            variant="secondary"
            onClick={onSettingsRedirect}
            width="100%"
          />
        </VStack>
      </VStack>
    </Card>
  );
});

export const ReadinessItem = memo(function ReadinessItem({
  label,
  status,
  blocks = true,
  contestDecides,
  detail,
  onResolve,
}: {
  label: string;
  status: ReadinessStatus;
  /** A failed check only: false when it does not keep the candidate out. */
  blocks?: boolean;
  /** It keeps the candidate out of most contests, not of every one. */
  contestDecides?: boolean;
  /** What was found, for a check that has no guide to say it. */
  detail?: string | null;
  theme: "dark" | "light";
  onResolve?: () => void;
}) {
  // Advisory rows open the same guide: they do not block entry, but the
  // candidate still needs a way to see what was found and to fix it.
  // "Checking..." is only for a scan still running. A check this machine
  // cannot run says so instead of sitting at "Checking..." for ever with the
  // real failure visible in the log underneath it.
  const statusLabel =
    status === "ok"
      ? "Passed"
      : status === "fail" && blocks
        ? fixLabel(contestDecides)
        : status === "fail" || status === "warn"
          ? "Warning: review contest requirements"
          : status === "unavailable"
            ? "Not verified on this device"
            : "Checking...";
  const canResolve =
    (status === "fail" || status === "warn" || status === "unavailable") && !!onResolve;
  return (
    <ListItem
      style={{ paddingInline: 0, minHeight: canResolve ? "var(--spacing-10)" : undefined }}
      label={
        <>
          {canResolve && <VisuallyHidden>Resolve </VisuallyHidden>}
          <Text>{label}</Text>
        </>
      }
      description={
        <Text type="supporting">{detail ? `${statusLabel}. ${detail}` : statusLabel}</Text>
      }
      aria-label={
        canResolve
          ? `Resolve ${label.toLowerCase()}: ${statusLabel}`
          : `${label}: ${statusLabel}${detail ? `. ${detail}` : ""}`
      }
      onClick={canResolve ? onResolve : undefined}
      endContent={canResolve ? <Icon icon="chevronRight" size="sm" /> : undefined}
    />
  );
});
