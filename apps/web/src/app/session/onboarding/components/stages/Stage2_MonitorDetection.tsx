import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { useCallback, useEffect, useRef, useState } from "react";
import type { OrganizerOverride, SessionPolicy } from "@ams/api-client";
import { displayObservation, screenHint } from "../../display-check";
import { readinessAction, type ReadinessObservation } from "../../readiness-action";
import { CheckLine, StageHeader } from "../ui";
import { PASS_PAUSE_MS } from "../../setup-pace";
import { availableMonitors, invoke, withNullableTimeout, type MonitorInfo } from "../../support";
import { useWaiverWatch } from "../../use-waiver-watch";

/** An old computer that is busy may need seconds to list its screens. */
const SCREENS_MS = 8_000;
const HINT_MS = 3_000;

export function Stage2_MonitorDetection({
  onPass,
  policy,
  overrideActive,
  onWarn,
  onOverridesChanged,
}: {
  onPass(): void;
  onWarn(detail: string): void;
  policy: SessionPolicy | null;
  overrideActive: boolean;
  onOverridesChanged(grants: OrganizerOverride[]): void;
}) {
  const [monitors, setMonitors] = useState<MonitorInfo[] | null>(null);
  const [done, setDone] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanIndeterminate, setScanIndeterminate] = useState(false);
  const [observation, setObservation] = useState<ReadinessObservation>("probe_unavailable");

  const action = readinessAction(policy, "external_display", observation);
  const multiDisplay = (monitors?.length ?? 0) > 1;
  const [hint, setHint] = useState<ReturnType<typeof screenHint>>(null);
  const hintLooksRef = useRef(0);
  const generationRef = useRef(0);
  const screensRef = useRef<Promise<MonitorInfo[] | null> | null>(null);
  const advancedRef = useRef(false);
  const passTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const policyRef = useRef(policy);
  policyRef.current = policy;
  const cancelPass = () => {
    if (passTimerRef.current !== null) clearTimeout(passTimerRef.current);
    passTimerRef.current = null;
  };
  const hardBlock = done && action.decision === "block";

  const runDetection = useCallback(async () => {
    const generation = ++generationRef.current;
    advancedRef.current = false;
    cancelPass();
    setScanning(true);
    setDone(false);
    // A new scan also takes the answer to a question that still runs, so a computer
    // that is late each time gets through. A question that got lost holds up nothing.
    const running = screensRef.current;
    const screens = running ? Promise.race([running, availableMonitors()]) : availableMonitors();
    screensRef.current = screens;
    void screens.then(() => {
      if (screensRef.current === screens) screensRef.current = null;
    });
    const mons = await withNullableTimeout(screens, SCREENS_MS);
    if (generationRef.current !== generation) return;
    // Without an answer in time there is nothing to explain.
    const nextHint = screenHint(await withNullableTimeout(invoke("get_screen_hint"), HINT_MS));
    if (generationRef.current !== generation) return;
    hintLooksRef.current += nextHint ? 1 : 0;
    setHint(nextHint);
    // Preserve null as unavailable. An empty successful Tauri enumeration keeps
    // the established Windows primary-display contract; thrown/time-out probes
    // arrive as null and remain fail-closed under strict Windows policy.
    const nextObservation = displayObservation(mons);
    setObservation(nextObservation);
    setScanIndeterminate(mons === null);
    setMonitors(mons);
    setScanning(false);
    setDone(true);
    if (
      !nextHint &&
      readinessAction(policyRef.current, "external_display", nextObservation).decision === "pass"
    ) {
      passTimerRef.current = setTimeout(() => {
        if (generationRef.current !== generation || advancedRef.current) return;
        if (
          readinessAction(policyRef.current, "external_display", nextObservation).decision !==
          "pass"
        )
          return;
        advancedRef.current = true;
        onPass();
      }, PASS_PAUSE_MS);
    }
  }, [onPass, policy]);

  useEffect(() => {
    void runDetection();
    return () => {
      generationRef.current += 1;
      cancelPass();
    };
  }, [runDetection]);

  // The parent works the policy out again. A grant does not change what this
  // scan observed or imply a verified pass.
  const blocked = done && action.decision === "block";
  useWaiverWatch(blocked, ["external_display"], onOverridesChanged, {
    check: "external_display",
    reason: scanIndeterminate ? "external_display_indeterminate" : "external_display_detected",
    detail: scanIndeterminate
      ? "display setup could not be verified"
      : `${monitors?.length ?? 0} screens detected`,
  });

  const permittedLine = (
    <CheckLine label="Organizer override active: extra display permitted" status="warn" />
  );

  return (
    <VStack gap={6} width="100%">
      <StageHeader label="Display check">
        <Text color="secondary">
          Use one screen for your contest. Disconnect extra monitors and wireless displays.
        </Text>
      </StageHeader>
      <MetadataList>
        <MetadataListItem label="Primary display">
          {monitors?.[0]?.name ??
            (done ? (monitors === null ? "Not verified" : "Primary Display") : "Checking display")}
        </MetadataListItem>
      </MetadataList>
      {!done && <CheckLine label="Checking connected displays..." status="checking" />}
      {done && (
        <VStack gap={4}>
          <CheckLine
            label={
              scanIndeterminate
                ? monitors === null
                  ? "Display count could not be verified"
                  : "No displays returned by the scan"
                : `${Math.max(monitors?.length ?? 0, 1)} screen${(monitors?.length ?? 0) > 1 ? "s" : ""} detected`
            }
            status={
              action.decision === "pending"
                ? "checking"
                : action.decision === "block"
                  ? "fail"
                  : action.decision === "warn"
                    ? "warn"
                    : "pass"
            }
          />
          {multiDisplay ? (
            <>
              {!overrideActive && (
                <CheckLine
                  label={
                    hardBlock
                      ? "Disconnect the second / wireless display to continue"
                      : "Multiple displays active: please disconnect external screens"
                  }
                  status={hardBlock ? "fail" : "warn"}
                />
              )}
              {hardBlock && (
                <Banner
                  status="error"
                  title="One screen is required"
                  description="Disconnect the extra display, then check again. Contact your invigilator if you need help."
                />
              )}
              {overrideActive && permittedLine}
              <Button
                variant="secondary"
                label={scanning ? "Checking displays..." : "Check displays again"}
                onClick={runDetection}
                isDisabled={scanning}
              />
            </>
          ) : (
            !scanIndeterminate &&
            !hint && <CheckLine label="Single screen environment confirmed" status="pass" />
          )}
          {hint && action.decision === "pass" && (
            <>
              <Banner status="warning" title={hint.title} description={hint.description} />
              <Button
                variant="secondary"
                label={scanning ? "Checking displays..." : "Check displays again"}
                onClick={() => void runDetection()}
                isDisabled={scanning}
              />
              {hintLooksRef.current > 1 && (
                <Button
                  variant="secondary"
                  label="Continue, staff see a note about it"
                  onClick={() => {
                    if (advancedRef.current || scanning) return;
                    advancedRef.current = true;
                    generationRef.current += 1;
                    onPass();
                  }}
                />
              )}
            </>
          )}
          {scanIndeterminate && !multiDisplay && (
            <>
              {overrideActive ? (
                permittedLine
              ) : (
                <Banner
                  status="error"
                  title="Could not verify your display setup"
                  description="Run the check again. If it keeps failing, ask your invigilator to review your setup."
                />
              )}
              <Button
                variant="secondary"
                label={scanning ? "Scanning..." : "Re-scan displays"}
                onClick={() => void runDetection()}
                isDisabled={scanning}
              />
            </>
          )}
          {action.decision === "warn" && (
            <Button
              variant="secondary"
              label={overrideActive ? "Continue with organizer approval" : "Continue with warning"}
              onClick={() => {
                if (
                  advancedRef.current ||
                  scanning ||
                  readinessAction(policyRef.current, "external_display", observation).decision !==
                    "warn"
                )
                  return;
                advancedRef.current = true;
                generationRef.current += 1;
                cancelPass();
                onWarn(
                  scanIndeterminate
                    ? "Display count could not be verified."
                    : "Multiple displays were detected."
                );
              }}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
