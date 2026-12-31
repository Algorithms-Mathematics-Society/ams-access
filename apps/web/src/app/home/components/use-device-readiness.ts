import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  applyOrganizerOverrides,
  collectDeviceState,
  evaluateSessionReadiness,
  fetchOrganizerOverrides,
  invoke,
  sessionPolicy,
  type ReadinessReport,
  type RestoreStatus,
} from "@ams/api-client";
import { cameraSession } from "@/lib/camera-session";
import { participantToken } from "@/lib/candidate-auth";
import { provenKeyboard, rememberKeyboard } from "./keyboard-proof";
import { readinessFindings } from "./readiness-advisories";
import { checkBlocksEntry } from "./readiness-blocking";
import { testedMicrophoneGone } from "./media-availability";
import { CHECKING_ROWS, mergeScanRows, rowsAfterBrokenRescan } from "./readiness-rows";
import { hasNativeBridge, nativeCheckFallback } from "./readiness-status";
import { withTelemetryTimeout } from "./telemetry-timeout";
import {
  API_URL,
  EMPTY_TELEMETRY,
  TELEMETRY_STALE_MS,
  getBrowserMediaAvailability,
  getNetworkProbeHost,
  getOrCreateDeviceId,
  readinessFromReport,
} from "./utils";
import type {
  FullTelemetry,
  PlatformInfo,
  ReadinessState,
  ReadinessStatus,
  SecurityEnvironment,
  SecurityLogLevel,
  TelemetryQueryState,
  TelemetrySnapshot,
} from "./types";

/**
 * The one owner of "is this device ready" on Home: the scan and its report, the
 * newest result of each row, and the last telemetry. Everything that shows any of
 * it gets it from here.
 */
export function useDeviceReadiness({
  ready,
  onEvent: appendSecurityEvent,
}: {
  /** Who is signed in is known. The first scan waits for it. */
  ready: boolean;
  onEvent: (event: string, level?: SecurityLogLevel) => void;
}) {
  const scanGenerationRef = useRef(0);
  const rescanRef = useRef<Promise<ReadinessState | null> | null>(null);
  const [readiness, setReadiness] = useState<ReadinessState>(CHECKING_ROWS);
  const [readinessReport, setReadinessReport] = useState<ReadinessReport | null>(null);
  // As the policy knows it: "windows_no_firewall", not only "windows".
  const [devicePlatform, setDevicePlatform] = useState<string>();
  const [telemetryQuery, setTelemetryQuery] = useState<TelemetryQueryState>(EMPTY_TELEMETRY);
  const [cameraMissing, setCameraMissing] = useState(false);
  const telemetryInFlightRef = useRef<Promise<TelemetrySnapshot | null> | null>(null);
  const lastScannedAtRef = useRef<number | null>(null);

  const refreshTelemetry = useCallback(
    async (force = false, source = "TELEMETRY") => {
      if (!hasNativeBridge()) {
        setTelemetryQuery((prev) => ({
          ...prev,
          isLoading: false,
          error: "Native device checks are unavailable in this browser. Use the desktop app.",
        }));
        return;
      }

      const now = Date.now();
      const cachedIsFresh =
        !force &&
        lastScannedAtRef.current !== null &&
        now - lastScannedAtRef.current < TELEMETRY_STALE_MS;
      if (cachedIsFresh) {
        appendSecurityEvent(source + ": Reused shared native telemetry snapshot");
        return;
      }

      if (telemetryInFlightRef.current) {
        appendSecurityEvent(source + ": Joined in-flight native telemetry scan");
        await telemetryInFlightRef.current;
        return;
      }

      setTelemetryQuery((prev) => ({ ...prev, isLoading: true, error: null }));
      appendSecurityEvent(source + ": Native telemetry scan started");

      const request = withTelemetryTimeout(
        invoke<FullTelemetry>("get_full_telemetry", {
          networkHost: API_URL,
          apiUrl: API_URL,
        })
      ).then((telemetry) => {
        if (!telemetry) return null;
        return {
          platform: telemetry.platform ?? null,
          env: telemetry.env ?? null,
          processes: telemetry.processes ?? null,
          network: telemetry.network ?? null,
          // Carried separately from `error`: the scan as a whole succeeded,
          // and these name the individual probes that did not.
          scanErrors: telemetry.scan_errors ?? [],
        } satisfies TelemetrySnapshot;
      });

      // The owning scan reports failures below. Joined callers must not reject
      // independently when a Settings effect or another panel requests the scan.
      telemetryInFlightRef.current = request.catch(() => null);
      try {
        const snapshot = await request;
        if (!snapshot) throw new Error("Native telemetry unavailable");
        lastScannedAtRef.current = Date.now();
        setTelemetryQuery((prev) => ({
          ...snapshot,
          // This scan does not send the label.
          platform: snapshot.platform && { ...prev.platform, ...snapshot.platform },
          lastScannedAt: lastScannedAtRef.current,
          isLoading: false,
          error: null,
        }));
        // The readiness report is the verdict: it knows the policy it was made
        // with and the real keyboard permission. This scan only fills checks the
        // report has not reached yet and refreshes what it measured, without
        // changing severity, and overwriting the report said that keyboard
        // lockdown had passed without Accessibility. Whether a finding keeps the
        // candidate out is `checkBlocksEntry`, not the status stored here.
        const supported =
          snapshot.platform &&
          (snapshot.platform.os === "linux" ||
            snapshot.platform.os.toLowerCase().startsWith("windows") ||
            snapshot.platform.os === "macos");
        const flagged = (current: ReadinessStatus) =>
          current === "warn" || current === "fail" ? current : "fail";
        setReadiness((r) => ({
          ...r,
          platform: r.platform === "checking" ? (supported ? "ok" : "fail") : r.platform,
          keyboard: r.keyboard === "checking" ? (supported ? "ok" : "fail") : r.keyboard,
          restrictedApps: snapshot.processes?.clean ? "ok" : flagged(r.restrictedApps),
          network: snapshot.network ? (snapshot.network.reachable ? "ok" : "warn") : "unavailable",
        }));
        appendSecurityEvent(
          source +
            ": Native scan completed; restricted_apps=" +
            (snapshot.processes ? (snapshot.processes.clean ? "clear" : "flagged") : "unknown") +
            ", network=" +
            (snapshot.network ? snapshot.network.quality : "unchecked")
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setTelemetryQuery((prev) => ({
          ...prev,
          isLoading: false,
          error: detail || "Native telemetry unavailable",
        }));
        appendSecurityEvent(source + ": Native telemetry scan failed: " + detail, "error");
      } finally {
        telemetryInFlightRef.current = null;
      }
    },
    [appendSecurityEvent]
  );

  // One answer for the readiness panel, its guide and Settings.
  const blocks = useCallback(
    (key: string) =>
      checkBlocksEntry(key, readinessReport, devicePlatform ?? telemetryQuery.platform?.os),
    [readinessReport, devicePlatform, telemetryQuery.platform?.os]
  );
  const { fixes } = useMemo(
    () => readinessFindings(readiness, readinessReport, blocks),
    [readiness, readinessReport, blocks]
  );
  /**
   * Null when no result came of it: a newer scan took over, or it broke off.
   * A rescan leaves the rows and the report on the screen until it knows better.
   */
  async function runIntegrityScan(
    cancelledRef?: { current: boolean },
    contestId?: string | null,
    rescan = false
  ): Promise<ReadinessState | null> {
    const before = rescan ? readiness : CHECKING_ROWS;
    const generation = ++scanGenerationRef.current;
    const isCancelled = () =>
      Boolean(cancelledRef?.current) || generation !== scanGenerationRef.current;

    if (!isCancelled()) {
      if (!rescan) {
        setReadinessReport(null);
        setReadiness(CHECKING_ROWS);
      }
      appendSecurityEvent("READINESS: Local integrity scan started");
    }

    const startedAt = performance.now();
    let measuredAt = lastScannedAtRef.current;
    // Not awaited here: a slow camera must not hold up the checks that have
    // nothing to do with it. Setup scans with the camera open as well. Never rejects.
    let cameraAnswered = false;
    const mediaRequest = getBrowserMediaAvailability(cameraSession.preferredVideoDevice()).then(
      (media) => {
        cameraAnswered = true;
        if (!isCancelled()) {
          setCameraMissing(media.cameraMissing === true);
          appendSecurityEvent(
            "HARDWARE: Media availability camera=" +
              (media.cameraAvailable ? "available" : "missing") +
              ", microphone=" +
              (media.microphoneAvailable === null
                ? "not checked"
                : media.microphoneAvailable
                  ? "available"
                  : "missing")
          );
        }
        return media;
      }
    );

    try {
      const strict = Boolean(contestId);
      const deviceId = getOrCreateDeviceId();

      // Live proctor "resolve" channel: organizer-issued override grants
      // loosen specific checks for this device. Without an answer the base
      // policy applies: this report only informs, and setup asks again.
      const overrides =
        (contestId &&
          (await fetchOrganizerOverrides(
            API_URL,
            contestId,
            deviceId,
            participantToken() ?? ""
          ))) ||
        [];
      if (isCancelled()) return null;
      // Pass the OS so platform-conditioned policy applies, without it the gate
      // used the platform-less defaults and hard-blocked macOS keyboard lockdown
      // (which is meant to be advisory on macOS). Also lets the Windows-only
      // display/RDP checks enforce here, matching the onboarding gate.
      // `label`, not `os`. `os` is the bare "windows", which cannot say
      // whether this build was meant to raise a firewall, so the policy left
      // the platform check required+blocking and every ordinary unelevated
      // contestant saw a red "Platform compatibility" in Required checks.
      // Falls back to `os` for an older shell that has no `label`.
      const platformInfo = await invoke<PlatformInfo>("get_platform").catch(() => undefined);
      const devicePlatform = platformInfo?.label ?? platformInfo?.os;
      if (isCancelled()) return null;
      setDevicePlatform(devicePlatform);
      // The guide speaks for this system from the first click, not only after
      // Settings or Device has scanned.
      if (platformInfo) setTelemetryQuery((prev) => ({ ...prev, platform: platformInfo }));
      const environment = invoke<SecurityEnvironment>("get_security_environment").catch(() => null);
      const basePolicy = sessionPolicy(
        strict ? "strict_contest" : "internal_pilot",
        devicePlatform
      );
      const policy = applyOrganizerOverrides(basePolicy, overrides);
      if (overrides.length > 0) {
        const kinds = overrides.map((grant) => grant.check_kind).join(", ");
        appendSecurityEvent(`READINESS: Organizer overrides active for ${kinds}`, "warn");
        void invoke("log_proctoring_event", {
          kind: "organizer_override_applied",
          detail: `organizer overrides active: ${kinds}`,
          timestamp: Date.now(),
          payload: { contest_id: contestId, device_id: deviceId, overrides },
        }).catch(() => {});
      }

      // macOS asks for the camera and for Accessibility in windows of its own:
      // one after the other. The Store build of Windows may ask as well, and
      // where the system is not known nobody can say.
      if (!devicePlatform || /^(macos|windows_msix)/i.test(devicePlatform)) await mediaRequest;
      if (isCancelled()) return null;
      const restore =
        devicePlatform === "linux"
          ? await invoke<RestoreStatus>("get_lockdown_restore_status").catch(() => null)
          : null;
      const keyboard = provenKeyboard(devicePlatform, rescan, restore?.pending);
      if (isCancelled()) return null;
      const deviceState = await collectDeviceState({
        // Run it. Skipping the probe did not make network readiness advisory,
        // the policy already does that: it only meant the check had no result,
        // which the report then recorded as a failure and the log printed as
        // "FAIL - readiness probe did not return a result". Advisory means it
        // must not *block*, not that it must not be *measured*.
        networkHost: getNetworkProbeHost(),
        apiUrl: API_URL,
        activateKeyboard: !keyboard,
      });
      if (keyboard) deviceState.keyboard = keyboard;
      else rememberKeyboard(devicePlatform, deviceState.keyboard);
      const env = await environment;
      if (isCancelled()) return null;
      // The same facts a telemetry scan collects. Settings, Device and the guides
      // use them, and do not scan again while they are fresh.
      if (deviceState.restricted_processes && deviceState.network) {
        const scannedAt = Date.now();
        lastScannedAtRef.current = scannedAt;
        setTelemetryQuery((prev) => ({
          ...prev,
          env: env ?? prev.env,
          processes: deviceState.restricted_processes,
          network: deviceState.network,
          lastScannedAt: scannedAt,
          error: null,
          scanErrors: [],
        }));
      }
      measuredAt = lastScannedAtRef.current;
      const evaluate = (camera: boolean | null, microphone: boolean | null) =>
        evaluateSessionReadiness({
          policy,
          contestId: contestId ?? null,
          deviceId,
          deviceState: {
            ...deviceState,
            camera_available: camera,
            microphone_available: microphone,
          },
        });
      if (!cameraAnswered && !rescan) {
        const first = await evaluate(null, null);
        if (isCancelled()) return null;
        // With its report: the rows alone would call "Must fix" a warning. The
        // camera row keeps Home at "Checking" until the whole is judged.
        setReadinessReport(first);
        setReadiness((now) =>
          mergeScanRows(CHECKING_ROWS, now, { ...readinessFromReport(first), camera: "checking" })
        );
      }
      // No scan opens the microphone, but one that passed its test may be unplugged.
      const microphoneGone = rescan && (await testedMicrophoneGone());
      const media = await mediaRequest;
      if (isCancelled()) return null;
      const report = await evaluate(media.cameraAvailable, media.microphoneAvailable);
      if (isCancelled()) return null;
      setReadinessReport(report);
      // No network override any more. It was there because the probe above was
      // skipped, so the honest value would have been a red that meant nothing;
      // now the probe runs, the real result is the right thing to show, and
      // "advisory" is expressed by the status being `warn` rather than `fail`.
      const rows = readinessFromReport(report);
      // While the camera was opening, a guide or Settings may have looked again.
      const newer = lastScannedAtRef.current !== measuredAt;
      setReadiness((now) => {
        const merged = mergeScanRows(
          before,
          now,
          newer ? { ...rows, network: now.network, restrictedApps: now.restrictedApps } : rows
        );
        return microphoneGone && merged.mic === "ok" ? { ...merged, mic: "unavailable" } : merged;
      });
      appendSecurityEvent(
        "READINESS: Policy report " +
          report.decision.toUpperCase() +
          " for " +
          (strict ? "contest preflight" : "hub baseline") +
          ` (${Math.round(performance.now() - startedAt)} ms)`
      );
      return rows;
    } catch (error) {
      if (isCancelled()) return null;
      // An update or a recovery ended this scan early, which says nothing about
      // the computer. Measure again.
      if (/superseded/.test(String(error))) return runIntegrityScan(cancelledRef, null, rescan);
      if (rescan) {
        const { cameraAvailable } = await mediaRequest;
        if (isCancelled()) return null;
        setReadiness((now) =>
          rowsAfterBrokenRescan(
            before,
            now,
            cameraAvailable ? "ok" : "fail",
            lastScannedAtRef.current !== measuredAt
          )
        );
        appendSecurityEvent("READINESS: Repeated integrity scan failed", "error");
        return null;
      }
      setReadinessReport(null);
      // Camera and microphone come from the browser, so they are real results
      // either way. The rest are native probes: in a browser they do not exist
      // rather than fail, and saying "fix 4 required checks" about probes that
      // cannot run there is advice nobody can act on.
      const native = nativeCheckFallback(hasNativeBridge());
      const media = await mediaRequest;
      if (isCancelled()) return null;
      const measured: ReadinessState = {
        camera: media.cameraAvailable ? "ok" : "fail",
        mic:
          media.microphoneAvailable === null
            ? "unavailable"
            : media.microphoneAvailable
              ? "ok"
              : "fail",
        // The scan threw, so nothing was measured. "ok" was a guess that
        // happened to be green; `unavailable` says we do not know, which is
        // the only true thing available here.
        network: "unavailable",
        networkLockdown: "unavailable",
        keyboard: native,
        restrictedApps: native,
        platform: native,
      };
      setReadiness((now) => mergeScanRows(CHECKING_ROWS, now, measured));
      appendSecurityEvent("READINESS: Local integrity scan failed", "error");
      return null;
    }
  }

  /**
   * Checks everything again and leaves the last results on the screen meanwhile.
   * One at a time: a native scan cannot be stopped, and setup waits in the same
   * queue. Before the first result there is nothing to leave.
   */
  function rescan() {
    rescanRef.current ??= runIntegrityScan(
      undefined,
      null,
      readiness.networkLockdown !== "checking"
    ).finally(() => {
      rescanRef.current = null;
    });
    return rescanRef.current;
  }

  useEffect(() => {
    if (!ready) return;
    const cancelled = { current: false };
    // Home readiness is informational; entry checks belong behind onboarding authorization.
    void runIntegrityScan(cancelled);
    return () => {
      cancelled.current = true;
      // Invalidate any manual scan when this Home visit ends.
      scanGenerationRef.current += 1;
    };
  }, [ready]);

  return {
    readiness,
    setReadiness,
    readinessReport,
    cameraMissing,
    telemetryQuery,
    refreshTelemetry,
    rescan,
    blocks,
    fixes,
  };
}
