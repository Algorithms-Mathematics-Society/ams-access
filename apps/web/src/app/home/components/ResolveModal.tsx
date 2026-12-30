"use client";

import { useMemo, useState } from "react";
import { invoke } from "@ams/api-client";
import { getThemeColors } from "./utils";
import { Button } from "./ui-primitives";
import { AccessDialog } from "@/components/AccessDialog";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { List, ListItem } from "@astryxdesign/core/List";
import { Banner } from "@astryxdesign/core/Banner";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { HelpRequestModal } from "@/components/HelpRequestModal";
import { deviceStateLabel } from "./readiness-status";
import type { ReadinessStatus, TelemetryQueryState } from "./types";
import { appList, trayHint } from "@/app/session/contest/restricted-apps";

interface ResolveModalProps {
  isOpen: boolean;
  onClose: () => void;
  checkKey: string | null;
  /** The state of its row on Home. */
  status?: ReadinessStatus;
  /** The check is a warning here: it does not keep the candidate out. */
  advisory?: boolean;
  /** What Home's scan found, for as long as no later scan has looked. */
  reported?: { detail: string | null; at: number } | null;
  /** A camera was chosen in Settings: Home and setup open that one and no other. */
  cameraChosen?: boolean;
  /** The last look found no camera at all on this computer. */
  cameraMissing?: boolean;
  theme: "dark" | "light";
  telemetry?: TelemetryQueryState;
  onOpenSettings?: () => void;
  /** Checks again. An answer is shown; without one the details below show it. */
  onRetry?: (checkKey: string) => Promise<{ passed: boolean; finished: boolean } | void>;
}

type ResolveFlow = {
  title: string;
  problem: string;
  steps: string[];
  primaryLabel: string;
  primaryAction: "settings" | "retry" | "elevate" | "privacy-camera" | "privacy-microphone";
  /** Also offer the camera page of the Windows settings. */
  cameraSettings?: boolean;
  details: Array<{ label: string; value: string }>;
};

function formatValue(value: unknown, fallback = "Not available") {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

function buildFlow(
  checkKey: string,
  status: ReadinessStatus = "unavailable",
  telemetry?: TelemetryQueryState,
  advisory = false,
  reported: ResolveModalProps["reported"] = null,
  cameraChosen = false,
  cameraMissing = false
): ResolveFlow {
  const deviceState = (problem: string) => deviceStateLabel(status, { ok: "Passed", problem });
  const processes = telemetry?.processes;
  const network = telemetry?.network;
  const platform = telemetry?.platform;
  const env = telemetry?.env;
  const scannedAt = Math.max(telemetry?.lastScannedAt ?? 0, reported?.at ?? 0);
  const lastScanned = scannedAt
    ? new Date(scannedAt).toLocaleTimeString([], { hour12: false })
    : "Not scanned yet";

  switch (checkKey) {
    case "restrictedApps": {
      // core-rs names them in the detail: "restricted applications: a, b".
      const found =
        processes?.found ??
        reported?.detail?.match(/^restricted applications: (.+)$/)?.[1].split(", ");
      return {
        title: "Close restricted apps",
        problem: "One or more apps on this device can interfere with contest monitoring.",
        steps: [
          "Close screen sharing, recording, remote access, chat, and development helper apps.",
          "Check the flagged process list below and close each app completely.",
          "Run the app check again after closing them.",
        ],
        primaryLabel: "Run scan again",
        primaryAction: "retry",
        details: [
          {
            label: "Flagged apps",
            value: found?.length ? appList(found) : "No process details available",
          },
          // Only when a chat app is involved, and worded so a candidate who
          // has already closed the window knows what is left to do.
          ...(trayHint(processes?.advisory)
            ? [{ label: "Also running", value: trayHint(processes?.advisory) as string }]
            : []),
          { label: "Latest scan", value: lastScanned },
          {
            label: "Status",
            value: processes?.clean
              ? "No restricted apps found"
              : !processes && !reported
                ? "Unknown"
                : advisory
                  ? "Warning"
                  : "Must fix",
          },
        ],
      };
    }
    case "camera": {
      // On Windows the usual cause is the OS privacy toggle, deep-link
      // straight to it so fixing it is one click, not a Settings scavenger hunt.
      const winCamera = platform?.os?.toLowerCase().startsWith("windows") ?? false;
      const winPrivacyStep = "Turn on “Camera access” and “Let desktop apps access your camera”.";
      if (cameraMissing)
        return {
          title: "Camera needs attention",
          problem: "No camera was found on this computer.",
          steps: [
            // The same switch can hide a camera completely.
            ...(winCamera ? [winPrivacyStep] : []),
            "If it has a built-in camera, turn it on with its switch or key.",
            "If not, connect a USB webcam. Then run the checks again.",
            "If you cannot get a webcam, tell your organizer before the exam day.",
          ],
          primaryLabel: "Run checks again",
          primaryAction: "retry",
          cameraSettings: winCamera,
          details: [
            { label: "Device check", value: deviceState("Camera failed readiness") },
            { label: "Latest scan", value: lastScanned },
            { label: "Suggested fix", value: "Connect a camera" },
          ],
        };
      return {
        title: "Camera needs attention",
        problem: "AMS Access cannot confirm a working camera for this session.",
        steps: [
          ...(cameraChosen
            ? ["Connect the camera that you chose in Settings, or choose another one there."]
            : []),
          ...(winCamera
            ? [
                winPrivacyStep,
                "Close Zoom, Meet, OBS, or any other app that may be using the camera, then run the camera test again.",
              ]
            : [
                "Allow camera permission in your browser or system privacy settings.",
                "Close Zoom, Meet, OBS, or any other app that may be using the camera.",
                "Open Settings and run the camera test again.",
              ]),
        ],
        primaryLabel: winCamera ? "Open Windows camera settings" : "Open Settings",
        primaryAction: winCamera ? "privacy-camera" : "settings",
        details: [
          { label: "Device check", value: deviceState("Camera failed readiness") },
          { label: "Latest scan", value: lastScanned },
          {
            label: "Suggested fix",
            value: cameraChosen
              ? "Connection, permission, or camera busy"
              : "Permission or camera busy",
          },
        ],
      };
    }
    case "mic": {
      const winMic = platform?.os?.toLowerCase().startsWith("windows") ?? false;
      return {
        title: "Microphone needs attention",
        problem: "AMS Access cannot confirm a working microphone for this session.",
        steps: winMic
          ? [
              "Turn on “Microphone access” and “Let desktop apps access your microphone”.",
              "Check that the microphone is connected and not muted, then run the test again.",
            ]
          : [
              "Allow microphone permission in your browser or system privacy settings.",
              "Check that the microphone is connected and not muted.",
              "Open Settings and run the microphone test again.",
            ],
        primaryLabel: winMic ? "Open Windows microphone settings" : "Open Settings",
        primaryAction: winMic ? "privacy-microphone" : "settings",
        details: [
          { label: "Device check", value: deviceState("Microphone failed readiness") },
          { label: "Latest scan", value: lastScanned },
          { label: "Suggested fix", value: "Permission, mute, or missing input device" },
        ],
      };
    }
    case "network":
      return {
        title: "Network needs attention",
        problem: "The app could not confirm a stable connection to the contest service.",
        steps: [
          "Switch to a stable Wi-Fi network or wired connection if possible.",
          "Disable VPN or proxy tools unless your organizer requires them.",
          "Run the network check again.",
        ],
        primaryLabel: "Run network check again",
        primaryAction: "retry",
        details: [
          { label: "Reachable", value: formatValue(network?.reachable, "Unknown") },
          {
            label: "Latency",
            value: network?.latency_ms != null ? `${network.latency_ms}ms` : "Not available",
          },
          {
            label: "Jitter",
            value: network?.jitter_ms != null ? `${network.jitter_ms}ms` : "Not available",
          },
          { label: "Quality", value: formatValue(network?.quality, "Unknown") },
        ],
      };
    case "keyboard": {
      const isMac = platform?.os === "macos";
      const isLinux = platform?.os?.toLowerCase() === "linux";
      return {
        title: isLinux ? "System shortcut control unavailable" : "Keyboard lockdown unavailable",
        problem: isLinux
          ? "AMS Access could not confirm control of operating-system or desktop shortcuts. Your physical keyboard may still type normally; this check is about preventing system shortcuts during the contest."
          : "This device has not confirmed the keyboard controls required for the contest.",
        steps: isMac
          ? [
              "Open System Settings → Privacy & Security → Accessibility.",
              "On macOS 12: System Preferences → Security & Privacy → Privacy → Accessibility, then click the lock.",
              "Enable AMS Access in the Accessibility list.",
              "Run the device check again.",
            ]
          : isLinux
            ? [
                "Temporarily disable custom desktop or window-manager shortcuts that conflict with contest controls.",
                "Run the device check again. If the warning remains, copy the support details below for your organizer.",
                "You do not need to replace a keyboard that can type normally; desktop shortcut support depends on the Linux session shown below.",
              ]
            : [
                "Disable custom keyboard remappers or window-manager shortcuts temporarily.",
                "Close tools like AutoHotkey or global hotkey managers.",
                "Run the device check again.",
              ],
        primaryLabel: "Run checks again",
        primaryAction: "retry",
        details: [
          { label: "Platform", value: platform ? `${platform.os} ${platform.arch}` : "Unknown" },
          { label: "Display session", value: formatValue(env?.display_server, "Unknown") },
          { label: "Latest scan", value: lastScanned },
        ],
      };
    }
    case "platform": {
      // Windows without elevation is recoverable in one click: the relaunch
      // command raises the standard UAC consent prompt, no manual
      // right-click "Run as administrator" needed.
      // Only the build that raises a firewall needs it: the ordinary one runs
      // unelevated on purpose, and a relaunch would not repair its check.
      const needsAdministrator = platform?.label
        ? platform.label === "windows_no_admin"
        : platform?.os?.toLowerCase().startsWith("windows") && platform.elevated === false;
      if (platform && needsAdministrator) {
        return {
          title: "Administrator approval needed",
          problem:
            "AMS Access needs Administrator privileges on Windows to enable full exam lockdown (firewall and keyboard protection).",
          steps: [
            "Choose “Yes” on the Windows confirmation prompt that appears.",
            "The app restarts with the required privileges. Then sign in again.",
          ],
          primaryLabel: "Relaunch as Administrator",
          primaryAction: "elevate",
          details: [
            {
              label: "Operating system",
              value: `${platform.os} ${platform.arch}`,
            },
            { label: "Administrator", value: "No, approval required" },
          ],
        };
      }
      return {
        title: "Platform not supported",
        problem: "This operating system or desktop session may not support secure contest entry.",
        steps: [
          "Use a supported Windows, macOS, or Linux desktop environment.",
          "Avoid running the app inside a browser-only or unsupported shell.",
          "Run the platform check again after changing devices or sessions.",
        ],
        primaryLabel: "Run checks again",
        primaryAction: "retry",
        details: [
          {
            label: "Operating system",
            value: platform ? `${platform.os} ${platform.arch}` : "Unknown",
          },
          { label: "Platform family", value: formatValue(platform?.family, "Unknown") },
          { label: "Display session", value: formatValue(env?.display_server, "Unknown") },
        ],
      };
    }
    default:
      return {
        title: "Device check failed",
        problem: "A device check did not pass, and this build has no specific guidance for it.",
        steps: [
          "Run the device check again.",
          "Restart AMS Access if the check keeps failing.",
          "Contact your organizer with the scan time below if it still fails.",
        ],
        primaryLabel: "Run checks again",
        primaryAction: "retry",
        details: [
          { label: "Check", value: checkKey },
          { label: "Last scanned", value: lastScanned },
        ],
      };
  }
}

export function ResolveModal({
  isOpen,
  onClose,
  checkKey,
  status,
  advisory,
  reported,
  cameraChosen,
  cameraMissing,
  theme,
  telemetry,
  onOpenSettings,
  onRetry,
}: ResolveModalProps) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [checked, setChecked] = useState<{ passed: boolean; text: string } | null>(null);
  const c = getThemeColors(theme);
  const flow = useMemo(
    () =>
      checkKey
        ? buildFlow(checkKey, status, telemetry, advisory, reported, cameraChosen, cameraMissing)
        : null,
    [checkKey, status, telemetry, advisory, reported, cameraChosen, cameraMissing]
  );

  if (!isOpen || !checkKey || !flow) return null;

  const activeCheckKey = checkKey;
  const activeFlow = flow;

  async function openPrivacy(section: "camera" | "microphone") {
    setActionNotice(null);
    try {
      await invoke("open_privacy_settings", { section });
    } catch {
      setActionNotice("Could not open Windows Settings. Please try again.");
    }
  }

  async function handlePrimaryAction() {
    setActionNotice(null);
    if (activeFlow.primaryAction === "settings") {
      onOpenSettings?.();
      return;
    }
    if (activeFlow.primaryAction === "elevate") {
      setBusy(true);
      try {
        // Raises the one-click UAC prompt; on approval the elevated instance
        // starts and this one exits, so we never reach the catch block.
        await invoke("relaunch_as_admin");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setActionNotice(
          msg.includes("uac_declined")
            ? "Administrator approval was declined. Click the button and choose “Yes” on the Windows prompt to continue."
            : "Could not relaunch with Administrator privileges. Please try again."
        );
      } finally {
        setBusy(false);
      }
      return;
    }
    if (
      activeFlow.primaryAction === "privacy-camera" ||
      activeFlow.primaryAction === "privacy-microphone"
    ) {
      await openPrivacy(activeFlow.primaryAction === "privacy-camera" ? "camera" : "microphone");
      return;
    }
    setBusy(true);
    setChecked(null);
    try {
      const result = await onRetry?.(activeCheckKey);
      const at = new Date().toLocaleTimeString([], { hour12: false });
      if (result)
        setChecked({
          passed: result.passed,
          text: result.passed
            ? `Checked at ${at}: this check passes now. You can close this window.`
            : result.finished
              ? `Checked at ${at}: this still needs attention.`
              : "The check did not finish. Wait a moment, then run it again.",
        });
    } finally {
      setBusy(false);
    }
  }

  async function copySupportDetails() {
    const payload = {
      issue: activeCheckKey,
      title: activeFlow.title,
      problem: activeFlow.problem,
      details: Object.fromEntries(activeFlow.details.map((item) => [item.label, item.value])),
      copied_at: new Date().toISOString(),
    };
    const text = JSON.stringify(payload, null, 2);
    try {
      setCopied(false);
      setActionNotice(null);
      if (!navigator.clipboard?.writeText) {
        setActionNotice("Clipboard access is unavailable. Select and copy the details manually.");
        return;
      }
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
      setActionNotice("Clipboard access was denied. Select and copy the details manually.");
    }
  }

  return (
    <>
      <AccessDialog
        open={isOpen}
        onClose={onClose}
        title={activeFlow.title}
        subtitle={activeFlow.problem}
        labelId="resolve-modal-title"
        width="calc(var(--spacing-10) * 14)"
      >
        <VStack gap={6}>
          <VStack as="section" gap={3}>
            <Heading level={4} accessibilityLevel={3}>
              What to do
            </Heading>
            <List listStyle="decimal" density="balanced">
              {activeFlow.steps.map((step) => (
                <ListItem key={step} label={<Text color="secondary">{step}</Text>} />
              ))}
            </List>
          </VStack>
          <VStack as="section" gap={3}>
            <Heading level={4} accessibilityLevel={3}>
              Diagnostic details
            </Heading>
            <MetadataList>
              {activeFlow.details.map((item) => (
                <MetadataListItem key={item.label} label={item.label}>
                  <Text style={{ overflowWrap: "anywhere" }}>{item.value}</Text>
                </MetadataListItem>
              ))}
            </MetadataList>
          </VStack>
          {actionNotice && <Banner status="warning" title={actionNotice} />}
          {checked && (
            <Banner status={checked.passed ? "success" : "warning"} title={checked.text} />
          )}

          <HStack gap={3} wrap="wrap" justify="end">
            <Button theme={theme} variant="secondary" type="button" onClick={copySupportDetails}>
              {copied ? "Copied" : "Copy support details"}
            </Button>
            <Button
              theme={theme}
              variant="secondary"
              type="button"
              onClick={() => setHelpOpen(true)}
            >
              Get help
            </Button>
            <Button theme={theme} variant="secondary" type="button" onClick={onClose}>
              Close
            </Button>
            {activeFlow.cameraSettings && (
              <Button
                theme={theme}
                variant="secondary"
                type="button"
                onClick={() => void openPrivacy("camera")}
              >
                Open Windows camera settings
              </Button>
            )}
            <Button
              theme={theme}
              variant="primary"
              type="button"
              onClick={handlePrimaryAction}
              disabled={busy}
            >
              {busy
                ? activeFlow.primaryAction === "elevate"
                  ? "Waiting for approval..."
                  : "Checking..."
                : activeFlow.primaryLabel}
            </Button>
          </HStack>
        </VStack>
      </AccessDialog>
      <HelpRequestModal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        kind="READINESS"
        summary={`I can't resolve the “${activeFlow.title}” device check.`}
        details={{
          source: "resolve_modal",
          issue: activeCheckKey,
          problem: activeFlow.problem,
          diagnostics: Object.fromEntries(
            activeFlow.details.map((item) => [item.label, item.value])
          ),
        }}
      />
    </>
  );
}
