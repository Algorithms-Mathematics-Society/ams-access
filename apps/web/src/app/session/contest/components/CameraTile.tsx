import { useEffect, useState, type Ref } from "react";
import { Video, VideoOff, Mic, MicOff, SwitchCamera } from "lucide-react";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { CameraVideo } from "@/components/camera-video";

export interface CameraTileProps {
  inLobby?: boolean;
  teamVoice?: boolean;
  voiceTargetRef?: (element: HTMLDivElement | null) => void;
  cameraVideoRef: Ref<HTMLVideoElement>;
  cameraStream: MediaStream | null;
  cameraError: string | null;
  sidebarCollapsed: boolean;
  cameraCollapsed: boolean;
  cameraStatusLabel: string;
  cameraHealthy: boolean;
  cameraEnabled: boolean;
  /** Staff permitted the exam without a camera, and there is none that works. */
  cameraNotNeeded?: boolean;
  micEnabled: boolean;
  /** No microphone could be opened, or the one in use went away. */
  micUnavailable?: boolean;
  handleToggleMedia: (type: "camera" | "mic", value: boolean) => void;
  /** Switch to another camera, mid-exam. See the picker below. */
  onPickCamera?: (deviceId: string) => void;
  /** What the detector last saw. Colours the tile. */
  presenceStatus?: "presence_ok" | "face_missing" | "multiple_faces";
}

// ALWAYS MOUNTED, visibility is a display toggle (below), never a mount
// conditional. A webcam teardown mid-exam is a candidate-facing failure; the
// <video> element and its bound MediaStream must never unmount.
// What the border says, at a glance and without reading anything.
//
// Red is "the camera cannot see you", which is the candidate's to fix and
// usually takes a second. Amber is "there is more than one face", which is
// not necessarily their fault -- someone walked behind them -- so it warns
// rather than accuses. Neither blocks anything.
const PRESENCE_BORDER: Record<string, string> = {
  face_missing: "var(--color-border-error)",
  multiple_faces: "var(--color-border-yellow)",
};

// After a failed or lost microphone the control reads off, so a click can
// only mean "try again". The name and tooltip say what the click does.
const MIC_UNAVAILABLE_TIP =
  "Microphone unavailable. Reconnect it or allow access, then click to try again.";

// The words live on the main screen, not in here.
//
// This tile is a thumbnail in the corner of a two-hour exam; a sentence
// printed inside it is too small to read and in the last place anyone is
// looking. The border tints so the tile matches what the screen says, and
// the screen does the talking.

/** Whether it is on screen. What lies under it leaves room for it only then. */
export function cameraTileShown({
  inLobby,
  teamVoice,
  cameraStream,
  cameraError,
  sidebarCollapsed,
  cameraCollapsed,
}: Pick<
  CameraTileProps,
  "inLobby" | "teamVoice" | "cameraStream" | "cameraError" | "sidebarCollapsed" | "cameraCollapsed"
>): boolean {
  return (
    Boolean(teamVoice || cameraStream || cameraError) &&
    (inLobby || !sidebarCollapsed || !cameraCollapsed)
  );
}

export function CameraTile({
  inLobby = false,
  teamVoice = false,
  voiceTargetRef,
  presenceStatus = "presence_ok",
  onPickCamera,
  cameraVideoRef,
  cameraStream,
  cameraError,
  sidebarCollapsed,
  cameraCollapsed,
  cameraStatusLabel,
  cameraHealthy,
  cameraEnabled,
  cameraNotNeeded = false,
  micEnabled,
  micUnavailable = false,
  handleToggleMedia,
}: CameraTileProps) {
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const micLost = micUnavailable && !micEnabled;
  const micTip: { tooltip?: string } = micLost ? { tooltip: MIC_UNAVAILABLE_TIP } : {};

  // Re-read when the menu is opened or the camera is toggled, not once on
  // mount: labels stay empty until permission is granted, and a webcam
  // plugged in mid-exam should appear without a reload.
  useEffect(() => {
    let cancelled = false;
    void navigator.mediaDevices
      ?.enumerateDevices?.()
      .then((devices) => {
        if (!cancelled) setCameras(devices.filter((d) => d.kind === "videoinput" && d.deviceId));
      })
      .catch(() => {
        // No enumerate, no picker. Nothing else changes.
      });
    return () => {
      cancelled = true;
    };
  }, [pickerOpen, cameraEnabled]);

  return (
    <VStack
      id="contest-camera-preview"
      className="contest-camera-tile"
      data-lobby-preview={inLobby ? "true" : undefined}
      aria-label={cameraStatusLabel}
      gap={0}
      style={{
        position: inLobby ? "relative" : "absolute",
        left: inLobby
          ? undefined
          : sidebarCollapsed
            ? "calc(var(--spacing-10) + var(--spacing-4))"
            : 0,
        // Expanded: dock inside the rail; only the collapsed rail needs a toggle.
        // Collapsed: preserve the pop-out beside the rail.
        bottom: 0,
        width: inLobby ? "100%" : "calc(var(--spacing-10) * 5.5)",
        height: inLobby ? "calc(var(--spacing-10) * 6)" : "calc(var(--spacing-10) * 4)",
        zIndex: inLobby ? undefined : "var(--layer-camera)",
        gridArea: inLobby ? "preview" : undefined,
        alignSelf: inLobby ? "start" : undefined,
        display: cameraTileShown({
          inLobby,
          teamVoice,
          cameraStream,
          cameraError,
          sidebarCollapsed,
          cameraCollapsed,
        })
          ? "flex"
          : "none",
        background: "var(--color-background-card)",
        border: `var(--border-width) solid ${
          (cameraEnabled && PRESENCE_BORDER[presenceStatus]) || "var(--color-border)"
        }`,
        overflow: "hidden",
      }}
    >
      <HStack
        gap={1}
        className="contest-camera-controls"
        style={{
          position: "absolute",
          top: "var(--spacing-2)",
          right: "var(--spacing-2)",
          zIndex: 2,
          padding: "var(--spacing-1)",
          background: "var(--color-background-card)",
          borderRadius: "var(--radius-element)",
          border: "var(--border-width) solid var(--color-border)",
        }}
      >
        <Button
          type="button"
          label={cameraEnabled ? "Turn camera off" : "Turn camera on"}
          tooltip={cameraEnabled ? "Camera on: click to turn off" : "Camera off: click to turn on"}
          variant="secondary"
          size="sm"
          isIconOnly
          icon={cameraEnabled ? <Video size={16} /> : <VideoOff size={16} />}
          onClick={(event) => {
            if (event.detail > 1) return;
            handleToggleMedia("camera", !cameraEnabled);
          }}
          onKeyDown={(event) => {
            if (event.repeat && (event.key === "Enter" || event.key === " "))
              event.preventDefault();
          }}
        />
        {/* Changing camera without leaving the exam.
         *
         * Onboarding has a picker now, but the wrong camera is not always
         * obvious until the contest is running -- a laptop that opened its
         * infrared sensor shows a black tile, and the candidate's only
         * options were to sit with it or abandon the sitting. Lots of people
         * hit this. The list is read when it is opened, so a webcam plugged
         * in mid-exam appears without a reload. Shown for a single camera
         * too, so the control is always where the candidate expects it. */}
        {onPickCamera && cameras.length > 0 && (
          <Button
            type="button"
            label="Change camera"
            tooltip="Change camera"
            variant="secondary"
            size="sm"
            isIconOnly
            icon={<SwitchCamera size={16} />}
            onClick={() => setPickerOpen((open) => !open)}
          />
        )}
        {teamVoice && <div ref={voiceTargetRef} />}
        {!teamVoice && (
          <Button
            type="button"
            label={
              micEnabled
                ? "Turn microphone off"
                : micLost
                  ? "Retry microphone"
                  : "Turn microphone on"
            }
            tooltip={
              micEnabled ? "Microphone on: click to turn off" : "Microphone off: click to turn on"
            }
            {...micTip}
            variant="secondary"
            size="sm"
            isIconOnly
            icon={micEnabled ? <Mic size={16} /> : <MicOff size={16} />}
            onClick={(event) => {
              if (event.detail > 1) return;
              handleToggleMedia("mic", !micEnabled);
            }}
            onKeyDown={(event) => {
              if (event.repeat && (event.key === "Enter" || event.key === " "))
                event.preventDefault();
            }}
          />
        )}
      </HStack>
      {onPickCamera && pickerOpen && cameras.length > 0 && (
        <VStack
          role="group"
          aria-label="Choose a camera"
          gap={0}
          style={{
            position: "absolute",
            top: "calc(var(--spacing-10) + var(--spacing-2))",
            right: "var(--spacing-2)",
            zIndex: 3,
            maxWidth: "min(18rem, calc(100% - var(--spacing-4)))",
            maxHeight: "calc(100% - var(--spacing-10) - var(--spacing-4))",
            boxSizing: "border-box",
            overflowY: "auto",
            padding: "var(--spacing-1)",
            background: "var(--color-background-card)",
            border: "var(--border-width) solid var(--color-border)",
            borderRadius: "var(--radius-element)",
            boxShadow: "var(--shadow-high)",
          }}
        >
          {cameras.map((camera, index) => (
            <Button
              key={camera.deviceId}
              type="button"
              label={camera.label || `Camera ${index + 1}`}
              variant="ghost"
              size="sm"
              onClick={() => {
                onPickCamera(camera.deviceId);
                setPickerOpen(false);
              }}
              style={{ justifyContent: "flex-start", width: "100%" }}
            />
          ))}
        </VStack>
      )}

      <VStack style={{ width: "100%", height: "100%", position: "relative" }}>
        <CameraVideo ref={cameraVideoRef} style={{ pointerEvents: "none" }} />
        {/* Shown over the candidate's own picture, where they are already
            looking, and only while they are out of shot. It clears itself:
            there is nothing to dismiss and nothing to get wrong. */}
      </VStack>
      <HStack
        role="status"
        aria-live="polite"
        gap={2}
        align="center"
        wrap="wrap"
        style={{
          position: "absolute",
          bottom: "var(--spacing-2)",
          left: "var(--spacing-2)",
          maxWidth: "calc(100% - var(--spacing-4))",
          zIndex: 2,
          pointerEvents: "none",
          padding: "var(--spacing-1) var(--spacing-2)",
          borderRadius: "var(--radius-element)",
          background: "var(--color-background-card)",
        }}
      >
        <StatusDot
          label={cameraStatusLabel}
          variant={
            !cameraEnabled || cameraNotNeeded
              ? "neutral"
              : cameraHealthy
                ? "success"
                : cameraError
                  ? "warning"
                  : "neutral"
          }
        />
        <Text type="supporting">{cameraStatusLabel}</Text>
        {/* Short, like "Camera issue": a second line would cover a third of
            the preview. The mic button's name and tooltip carry the rest. */}
        {micLost && !teamVoice && (
          <Text type="supporting" color="secondary">
            <span aria-hidden="true">Mic issue</span>
            <VisuallyHidden>Microphone unavailable</VisuallyHidden>
          </Text>
        )}
      </HStack>
    </VStack>
  );
}
