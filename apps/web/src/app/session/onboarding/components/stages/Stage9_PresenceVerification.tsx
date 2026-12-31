import { PASS_PAUSE_MS } from "../../setup-pace";
import { useEffect, useRef, useState } from "react";
import { CameraVideo } from "@/components/camera-video";
import { CameraTimeoutError, startCameraPreview } from "@/lib/camera-readiness";
import { letGo } from "@/lib/let-go";
import {
  loadPresenceDetector,
  samplePresence,
  type PresenceDetector,
  type PresenceSample,
} from "@/lib/presence-monitor";
import {
  SAMPLE_COUNT,
  SAMPLE_INTERVAL_MS,
  decidePresence,
  isPresencePass,
  presenceMessage,
  type PresenceVerdict,
} from "../../presence-check";
import { StageHeader, StatusBadge } from "../ui";
import { WITHOUT_CAMERA } from "../../without-camera";
import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";

/**
 * Presence check.
 *
 * This used to be two `setTimeout`s: `confirmed` at 1200 ms, advance at 2000,
 * and the words "Presence confirmed" / "Identity verified" underneath. It said
 * that with `stream` null. `presence-monitor.ts`, the BlazeFace pipeline that
 * does this for real, every 30 s, once the contest is running, was already in
 * the codebase and had exactly one consumer, the contest room. So the check
 * the candidate is told they passed on the way in was the only place not
 * performing it.
 *
 * The verdict rules live in `presence-check.ts` so they can be tested.
 */
export function Stage9_PresenceVerification({
  stream,
  onPass,
  onWarn,
  onReferencePhoto,
  onPhotoFailure,
  permitted = false,
}: {
  stream: MediaStream | null;
  /** The organizer permitted this exam without a camera. */
  permitted?: boolean;
  onPass(): void;
  onWarn(): void;
  onReferencePhoto?: (video: HTMLVideoElement | null) => Promise<boolean>;
  onPhotoFailure?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [taken, setTaken] = useState(0);
  const [verdict, setVerdict] = useState<PresenceVerdict | null>(null);

  useEffect(() => {
    let cancelled = false;
    let detector: PresenceDetector | null = null;
    let inference: ReturnType<PresenceDetector["estimateFaces"]> | null = null;
    let advanceTimer: ReturnType<typeof setTimeout> | null = null;
    // Each effect visit settles once; cleanup discards late photo results.
    let settled = false;
    const settle = async (result: PresenceVerdict) => {
      if (cancelled || settled) return;
      settled = true;
      if (onReferencePhoto) {
        let saved = false;
        try {
          saved = isPresencePass(result) && (await onReferencePhoto(videoRef.current));
        } catch {
          // Any capture or upload failure must run the full face scan.
        }
        if (cancelled) return;
        if (!saved) {
          onPhotoFailure?.();
          return;
        }
      }
      setVerdict(result);
      const passed = isPresencePass(result);
      advanceTimer = setTimeout(
        () => {
          if (!cancelled) (passed ? onPass : onWarn)();
        },
        passed ? PASS_PAUSE_MS : 900
      );
    };

    async function run() {
      // No camera at all is a measurement we could not take, not an absence.
      if (!stream) {
        await settle("unknown");
        return;
      }

      try {
        const video = videoRef.current;
        if (!video) throw new Error("Camera preview unavailable");
        await startCameraPreview(video, stream, 3000);
        if (cancelled) return;
        const loaded = await loadPresenceDetector();
        // The sample deadline cannot cancel inference. Retain its underlying
        // promise so cleanup never disposes model tensors while it is running.
        detector = {
          estimateFaces: (...args) => {
            inference = loaded.estimateFaces(...args);
            return inference;
          },
          dispose: () => loaded.dispose?.(),
        };
      } catch {
        // Preview, model or backend unavailable. Never invent a pass.
        await settle("unknown");
        return;
      }
      if (cancelled) {
        letGo(detector);
        detector = null;
        return;
      }

      const canvas = (canvasRef.current ??= document.createElement("canvas"));
      const samples: (PresenceSample | null)[] = [];

      for (let i = 0; i < SAMPLE_COUNT; i++) {
        if (cancelled) return;
        const video = videoRef.current;
        let sample: PresenceSample | null = null;
        if (video) {
          try {
            sample = await samplePresence(video, detector, canvas);
          } catch (error) {
            if (error instanceof CameraTimeoutError) {
              // Do not overlap a second inference with an uncancellable one.
              await settle("unknown");
              return;
            }
            sample = null;
          }
        }
        samples.push(sample);
        if (!cancelled) setTaken(i + 1);
        if (i < SAMPLE_COUNT - 1) {
          await new Promise((r) => setTimeout(r, SAMPLE_INTERVAL_MS));
        }
      }

      // A majority presence verdict alone could photograph an empty final frame.
      await settle(
        onReferencePhoto && samples[samples.length - 1]?.status !== "presence_ok"
          ? "unknown"
          : decidePresence(samples)
      );
    }

    void run().finally(() => {
      const completed = detector;
      detector = null;
      const dispose = () => letGo(completed);
      if (inference) void inference.then(dispose, dispose);
      else dispose();
    });
    return () => {
      cancelled = true;
      if (advanceTimer) clearTimeout(advanceTimer);
    };
  }, [stream, onPass, onWarn, onReferencePhoto, onPhotoFailure]);

  if (permitted && !stream) {
    return (
      <VStack gap={5} width="100%">
        <StageHeader label="Check your presence">
          <Text color="secondary">{WITHOUT_CAMERA}</Text>
        </StageHeader>
      </VStack>
    );
  }

  const settled = verdict !== null;
  const passing = settled && isPresencePass(verdict);
  const borderColor = !settled
    ? "var(--color-border)"
    : passing
      ? "var(--color-border-green)"
      : "var(--color-border-yellow)";

  return (
    <VStack gap={5} width="100%">
      <StageHeader label="Check your presence">
        <Text color="secondary">
          Stay in view while we take a few brief samples. Keep your face visible and look toward the
          camera.
        </Text>
      </StageHeader>

      <VStack
        width="100%"
        maxWidth="calc(var(--spacing-10) * 12)"
        style={{
          position: "relative",
          aspectRatio: "3 / 2",
          overflow: "hidden",
          alignSelf: "center",
          background: "var(--color-background-surface)",
          borderRadius: "var(--radius-sm)",
          border: `var(--border-width) solid ${borderColor}`,
          transition: "border-color var(--transition-slow)",
        }}
      >
        <CameraVideo ref={videoRef} />
      </VStack>

      <Text color="secondary">
        {settled
          ? presenceMessage(verdict)
          : `Looking for you: check ${Math.min(taken + 1, SAMPLE_COUNT)} of ${SAMPLE_COUNT}`}
      </Text>

      <StatusBadge
        status={!settled ? "checking" : passing ? "pass" : "warn"}
        label={
          !settled
            ? "Checking live presence"
            : passing
              ? "Presence confirmed"
              : "Recorded for your invigilator"
        }
      />
    </VStack>
  );
}
