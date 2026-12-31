import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { CheckLine, StageHeader } from "../ui";
import { PASS_PAUSE_MS } from "../../setup-pace";
import { invoke, withNullableTimeout } from "../../support";
import {
  HONEST_TRIES,
  mayContinue,
  readEntryScan,
  stillOpenNote,
  type Asked,
  type EntryScan,
} from "../../program-check";
import type { OrganizerOverride } from "@ams/api-client";
import { permitPrograms } from "@/lib/contest-allowances";
import { couldNotLook } from "@/lib/program-scan";
import { useWaiverWatch } from "../../use-waiver-watch";

/**
 * Restricted-application scan.
 *
 * Three outcomes, not two. `withNullableTimeout` returns null for a timeout,
 * for a thrown command, and for any build without the Tauri shell, and the
 * old `result?.found ?? []` collapsed all three onto the empty array, which
 * rendered as a green "No conflicting applications found". A scan that never
 * ran is not a clean machine, and saying otherwise is the single most
 * misleading thing this flow could tell a proctor.
 *
 * `unknown` warns and lets the candidate through rather than blocking: the
 * scan failing is not their doing, and a locked-out candidate at an exam
 * centre is a worse outcome than an unscanned one flagged for review.
 */
type ScanOutcome = "scanning" | "clean" | "found" | "unknown";

/** Longer than the desktop side allows itself, which is five seconds. */
const SCAN_MS = 6_000;

const NOTHING: ReturnType<typeof readEntryScan> = { must: [], please: [] };

/** Every time the step ends, also with an empty list: the desktop side keeps it until the
 * exam has begun, and an older one could be from a setup that somebody gave up. */
const noteStillOpen = (programs: ReturnType<typeof stillOpenNote>) =>
  void invoke("note_programs_still_open", { programs }).catch(() => {});

export function Stage5_RestrictedApps({
  onPass,
  onWarn,
  allowed,
  remoteAllowed,
  practice,
  onOverridesChanged,
}: {
  onPass(): void;
  /** The detail is what the review says about this step. */
  onWarn(detail?: string): void;
  /** Staff permitted the programs that otherwise have to be closed. */
  allowed: boolean;
  /** The contest or staff permit that Windows takes Remote Desktop connections. */
  remoteAllowed: boolean;
  /** No exam follows, so there is nothing to note for staff. */
  practice: boolean;
  onOverridesChanged(grants: OrganizerOverride[]): void;
}) {
  const [outcome, setOutcome] = useState<ScanOutcome>("scanning");
  const [programs, setPrograms] = useState(NOTHING);
  const [cleared, setCleared] = useState(false);
  // How often the person looked again and it was still there.
  const [tries, setTries] = useState(0);
  // Only the Mac app can ask a program to close, and older ones cannot.
  const [canAsk, setCanAsk] = useState(() => /^Mac/i.test(navigator.platform));
  const [asked, setAsked] = useState<ReadonlyMap<string, Asked>>(new Map());

  // Windows only: Remote Desktop is a setting there, and no program to close.
  // The launch stops for it. Here is still time to switch it off, or to ask.
  const [remote, setRemote] = useState<string | null>(null);
  const remoteAllowedRef = useRef(remoteAllowed);
  remoteAllowedRef.current = remoteAllowed;

  const generationRef = useRef(0);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const clearAdvance = useCallback(() => {
    if (advanceTimerRef.current !== null) clearTimeout(advanceTimerRef.current);
    advanceTimerRef.current = null;
  }, []);

  const doScan = useCallback(
    async (again = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const generation = ++generationRef.current;
      clearAdvance();
      setOutcome("scanning");
      setCleared(false);
      try {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (generation !== generationRef.current) return;
        const asksRemote = /^Win/i.test(navigator.platform) && !remoteAllowedRef.current;
        const [result, remoteOn] = await Promise.all([
          withNullableTimeout(invoke<EntryScan>("scan_processes"), SCAN_MS),
          asksRemote
            ? withNullableTimeout(invoke<string | null>("get_remote_desktop_warning"), SCAN_MS)
            : null,
        ]);
        if (generation !== generationRef.current) return;
        setRemote(remoteOn);
        const scheduleAdvance = (callback: () => void, delay: number) => {
          advanceTimerRef.current = setTimeout(() => {
            if (generation !== generationRef.current) return;
            advanceTimerRef.current = null;
            noteStillOpen([]);
            callback();
          }, delay);
        };
        if (result === null || couldNotLook(result)) {
          setPrograms(NOTHING);
          setOutcome("unknown");
          if (!remoteOn) scheduleAdvance(onWarn, 1400);
          return;
        }
        const scan = readEntryScan(result);
        const clean = scan.must.length + scan.please.length === 0;
        setPrograms(scan);
        if (again && !clean) setTries((count) => count + 1);
        setOutcome(clean ? "clean" : "found");
        if (clean && !remoteOn) scheduleAdvance(onPass, PASS_PAUSE_MS);
      } finally {
        if (generation === generationRef.current) inFlightRef.current = false;
      }
    },
    [clearAdvance, onPass, onWarn]
  );

  useEffect(() => {
    void doScan();
    return () => {
      generationRef.current += 1;
      inFlightRef.current = false;
      clearAdvance();
    };
  }, [clearAdvance, doScan]);

  const mustClose = programs.must.length > 0 && !allowed;
  // Staff may permit it while the person waits here.
  useWaiverWatch(
    (outcome === "found" && mustClose) || (remote !== null && !remoteAllowed),
    ["restricted_apps", "remote_server"],
    onOverridesChanged,
    // As soon as the text below names the invigilator, and only for programs.
    mustClose && tries >= HONEST_TRIES
      ? {
          check: "restricted_apps",
          reason: "restricted_application_detected",
          detail: `restricted applications: ${programs.must
            .map(({ key }) => key)
            .sort()
            .join(", ")}`,
        }
      : null
  );

  // Only after a click here, and the program itself still asks about unsaved work.
  const askToClose = async (key: string) => {
    const generation = generationRef.current;
    const closing = await withNullableTimeout(
      invoke<boolean>("ask_program_to_close", { key }),
      3000
    );
    if (generation !== generationRef.current) return;
    if (typeof closing !== "boolean") return setCanAsk(false);
    setAsked((before) => new Map(before).set(key, closing ? "close_requested" : "could_not_close"));
    if (closing) void doScan();
  };

  const goOn = () => {
    generationRef.current += 1;
    clearAdvance();
    const contestId = new URLSearchParams(window.location.search).get("contestId");
    // Staff permitted these, and only these: the exam page stops any other.
    if (!practice && contestId && programs.must.length > 0)
      permitPrograms(
        window.localStorage,
        contestId,
        programs.must.map(({ key }) => key)
      );
    noteStillOpen(practice ? [] : stillOpenNote(programs.please, asked, tries));
    // The review repeats what the person read here.
    onWarn(
      programs.must.length > 0
        ? "Your organizer permitted these apps."
        : remote && !remoteAllowed
          ? remote
          : undefined
    );
  };

  return (
    <VStack gap={6} width="100%">
      <StageHeader label="Application check">
        <Text color="secondary">
          Close screen recorders, remote access tools and other restricted applications before your
          contest.
        </Text>
      </StageHeader>
      {outcome === "scanning" ? (
        <CheckLine label="Checking for restricted applications..." status="checking" />
      ) : outcome === "unknown" ? (
        <VStack gap={4}>
          <Banner
            status="warning"
            title="The application check could not run"
            description="We couldn’t read the running applications on this device. This does not stop entry. Your invigilator is told if it still does not work during the exam. Close anything you aren’t using."
          />
          <Button variant="secondary" label="Try the check again" onClick={() => void doScan()} />
          <CheckLine label="Restricted applications: not checked" status="unknown" />
        </VStack>
      ) : outcome === "found" && !cleared ? (
        <VStack gap={4}>
          {programs.must.length > 0 && (
            <>
              <Banner
                status="warning"
                title={allowed ? "Your organizer permitted these apps" : "You must close these"}
                description={
                  allowed
                    ? /^Linux/i.test(navigator.platform)
                      ? "You can continue. Save your work in them first: on Linux the exam can still close them when it starts."
                      : "You can continue with them open."
                    : tries >= HONEST_TRIES
                      ? "If one of them does not close, ask your invigilator. They can permit it, and you continue here."
                      : "After closing each application below, run the check again."
                }
              />
              <VStack gap={2}>
                {programs.must.map(({ key, label }) => (
                  <CheckLine key={key} label={label} status={allowed ? "warn" : "fail"} />
                ))}
              </VStack>
            </>
          )}
          {programs.please.length > 0 && (
            <>
              <Banner
                status="warning"
                title={mustClose ? "Close these too, if you can" : "Close these if you can"}
                description={
                  tries >= HONEST_TRIES
                    ? mustClose
                      ? `They are still open. These do not stop you${practice ? "." : ", but your invigilator will see if they stay open."}`
                      : `They are still open. You can continue${practice ? "." : ", and your invigilator will see that they were open."}`
                    : "Save your work first. Then close them and run the check again."
                }
              />
              <VStack gap={2}>
                {programs.please.map(({ key, label }) => (
                  <Fragment key={key}>
                    <CheckLine
                      label={
                        asked.get(key) === "could_not_close"
                          ? `${label}: please close it yourself`
                          : label
                      }
                      status="warn"
                    />
                    {canAsk && (
                      <Button
                        variant="secondary"
                        label={`I saved my work: close ${label}`}
                        onClick={() => void askToClose(key)}
                      />
                    )}
                  </Fragment>
                ))}
              </VStack>
            </>
          )}
          <Button variant="secondary" label="Check apps again" onClick={() => void doScan(true)} />
          {mayContinue(programs, tries, allowed) && (
            <Button
              variant="secondary"
              label={programs.must.length > 0 ? "Continue with organizer approval" : "Continue"}
              onClick={goOn}
            />
          )}
        </VStack>
      ) : (
        <CheckLine label="No conflicting applications found" status="pass" />
      )}
      {remote !== null && outcome !== "scanning" && (
        <VStack gap={4}>
          <Banner
            status="warning"
            title={
              remoteAllowed
                ? "Your organizer permitted Remote Desktop"
                : "Switch off Remote Desktop"
            }
            description={remoteAllowed ? "You can continue." : remote}
          />
          {outcome === "clean" && (
            <Button variant="secondary" label="Check again" onClick={() => void doScan(true)} />
          )}
          {outcome !== "found" && <Button variant="secondary" label="Continue" onClick={goOn} />}
        </VStack>
      )}
    </VStack>
  );
}
