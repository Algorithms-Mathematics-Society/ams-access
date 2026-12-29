import type { ReactNode } from "react";
import { type useRouter } from "next/navigation";
import { AppShell } from "@astryxdesign/core/AppShell";
import { VStack } from "@astryxdesign/core/Stack";
import { Text, Heading } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { List, ListItem } from "@astryxdesign/core/List";
import { Spinner } from "@astryxdesign/core/Spinner";
import type { RestoreStatus } from "@ams/api-client";
import { BackToHomeButton } from "@/components/BackToHomeButton";
import { leaveGateCopy, loadGateCopy } from "../entry-wait";
export { ENTRY_WAIT_PHASES, entryWaitPhase } from "../entry-wait";
export function BootScreen({
  label,
  detail,
  onExit,
  onHelp,
  children,
}: {
  label: string;
  detail?: string;
  onExit?: () => void;
  /** Opens the same Help the room uses, so a long wait can reach an organizer. */
  onHelp?: () => void;
  /** Shown below the actions, in flow, so it never covers them. */
  children?: ReactNode;
}) {
  return (
    <AppShell height="fill" style={{ height: "100dvh" }}>
      <VStack
        align="center"
        justify="center"
        gap={4}
        role="status"
        aria-live="polite"
        style={{ minHeight: "100%", padding: "var(--spacing-6)" }}
      >
        <Spinner />
        <Text color="secondary">{label}</Text>
        {/* Second line, not a replacement: the heading stays still while the
            explanation underneath changes, so a candidate reading mid-wait
            is not told a different thing every few seconds. */}
        {detail ? (
          <Text
            type="supporting"
            color="secondary"
            style={{ textAlign: "center", maxWidth: "34rem" }}
          >
            {detail}
          </Text>
        ) : null}
        {onHelp && <Button label="Help" variant="secondary" onClick={onHelp} />}
        {onExit && <Button label="Leave workspace" variant="secondary" onClick={onExit} />}
        {children}
      </VStack>
    </AppShell>
  );
}

export interface ContestLoadErrorScreenProps {
  loadError: string;
  router: ReturnType<typeof useRouter>;
  /** Present only for retryable failures. */
  onRetry?: () => void;
  /** Where the exit goes; a redirect that failed cleanup keeps its target. */
  exitTo?: string;
  /** The contest was open and is being left: what is still changed on the device. */
  leaving?: { restore: RestoreStatus | null };
}
export function ContestLoadErrorScreen({
  loadError,
  onRetry,
  exitTo = "/home",
  leaving,
}: ContestLoadErrorScreenProps) {
  const steps = leaving?.restore?.items ?? [];
  const copy = leaving ? leaveGateCopy(leaving.restore?.pending === true) : loadGateCopy(loadError);
  return (
    <AppShell height="fill" style={{ height: "100dvh" }}>
      <VStack
        align="center"
        justify="center"
        style={{ minHeight: "100%", padding: "var(--spacing-6)" }}
      >
        <VStack gap={5} style={{ width: "100%", maxWidth: "calc(var(--spacing-10) * 14)" }}>
          <Heading level={1}>{copy.heading}</Heading>
          <Banner status={copy.status} title={copy.title} description={loadError} />
          {copy.hint && <Text color="secondary">{copy.hint}</Text>}
          {steps.length > 0 && (
            <List>
              {steps.map((item) => (
                <ListItem
                  key={item.label + item.fix_command}
                  label={item.label}
                  description={item.fix_command}
                />
              ))}
            </List>
          )}

          {onRetry && <Button label="Retry" variant="primary" onClick={onRetry} />}
          {/* Always offered, even when cleanup failed: the release is local
              and works with the backend down, so a stuck candidate can leave. */}
          <BackToHomeButton
            label={exitTo === "/login" ? "Exit to sign in" : "Exit to contests"}
            variant={onRetry ? "secondary" : "primary"}
            destination={exitTo}
          />
        </VStack>
      </VStack>
    </AppShell>
  );
}
