import { Button } from "@astryxdesign/core/Button";
import { useCameraDevices } from "@/lib/use-camera-devices";
import { Selector } from "@astryxdesign/core/Selector";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack } from "@astryxdesign/core/HStack";
import { VStack } from "@astryxdesign/core/VStack";
import { Text } from "@astryxdesign/core/Text";
import { useEffect, useRef, useState } from "react";
import type { FaceReviewContext } from "../../face-review";
import {
  BLACK_AFTER_MS,
  blackPictureAdvice,
  captureSize,
  decideCapture,
  lumaStats,
  MAX_CAPTURE_BYTES,
  refusedPictureAdvice,
  settlingMessage,
  SMALL_CAPTURE_PIXELS,
  showsBlack,
} from "../../face-frame";
import { watchScanCamera } from "../../face-camera-watch";
import { endedWithoutCamera, WITHOUT_CAMERA } from "../../without-camera";
import { faceQuality, insideGuide, moveIntoGuide } from "../../face-position";
import { cameraSession } from "@/lib/camera-session";
import { isGatingRelaxed, warnGatingRelaxed } from "@/lib/gating";
import { revealFailure, StageHeader } from "../ui";
import { type TauriGlobals } from "../tauri-globals";
import { PASS_PAUSE_MS } from "../../setup-pace";
import { invoke, invokeStrict } from "../../support";
import { letGo } from "@/lib/let-go";
import { loadPresenceDetector, type PresenceDetector } from "@/lib/presence-monitor";
import { CameraVideo } from "@/components/camera-video";
import { CameraTimeoutError, startCameraPreview, withCameraTimeout } from "@/lib/camera-readiness";
import {
  createFaceScanAttempt,
  startFaceScanning,
  remainingFaceScanMs,
  ownsFaceScanAttempt,
  finishFaceScanAttempt,
} from "../../face-scan-attempt";

// Tauri global typing for the direct window.__TAURI__ uses in this file.
declare const window: Window & TauriGlobals;

/** What the student reads when the scan stopped, by the reason that is logged.
 * Every other reason means that the detection itself did not run. */
const WHY_STOPPED: Record<string, string> = {
  camera_unavailable: "The camera is not working. Try again",
  camera_acquisition_failed: "The camera is not working. Try again",
  preview_failed: "The camera is not working. Try again",
  black_picture:
    "The picture is black. Open the lens cover, press the camera key, or turn on a light. Then try again",
  scan_deadline: "No clear picture of your face was taken. Move into better light and try again",
};

type FaceCalibrationProps = {
  stream: MediaStream | null;
  onPass(): void;
  dryRun?: boolean;
  onFaceFallback?: (context?: FaceReviewContext) => void;
  cameraUnavailable?: boolean;
  onCameraReady?: (stream: MediaStream) => void;
  /** A short window: the advice stands above the preview. */
  adviceFirst?: boolean;
  /** The organizer permitted this exam without a camera. */
  permitted?: boolean;
};

export function Stage8_FaceCalibration(props: FaceCalibrationProps) {
  const [attemptNumber, setAttemptNumber] = useState(0);
  const [source, setSource] = useState({ stream: props.stream, generation: 0 });
  if (source.stream !== props.stream) {
    setSource({ stream: props.stream, generation: source.generation + 1 });
  }
  // A retry or replacement stream gets fresh refs/effects. Pending promises
  // retain the old attempt and cannot write into the replacement's state.
  return (
    <FaceCalibrationAttempt
      key={`${attemptNumber}:${source.generation}`}
      {...props}
      cameraUnavailable={props.cameraUnavailable && attemptNumber === 0}
      onRetry={() => setAttemptNumber((attempt) => attempt + 1)}
    />
  );
}

function FaceCalibrationAttempt({
  stream,
  onPass,
  dryRun = false,
  onFaceFallback,
  cameraUnavailable = false,
  onCameraReady,
  adviceFirst = false,
  permitted = false,
  onRetry,
}: {
  stream: MediaStream | null;
  onPass(): void;
  // When true (practice run) the native side should validate the capture for
  // feedback but NOT persist the image, no session exists to attach it to.
  dryRun?: boolean;
  // Equity fallback: after repeated capture rejections (lighting/glasses/skin-tone
  // can defeat the model), let the candidate proceed for manual proctor review
  // rather than being hard-blocked. Never a silent skip, the parent records it.
  onFaceFallback?: (context?: FaceReviewContext) => void;
  onRetry(): void;
  cameraUnavailable?: boolean;
  onCameraReady?: (stream: MediaStream) => void;
  adviceFirst?: boolean;
  permitted?: boolean;
}) {
  type FaceKeypointLike = { x: number; y: number; label?: string };
  type FacePredictionLike = {
    topLeft?: number[];
    bottomRight?: number[];
    landmarks?: number[][];
    probability?: number | number[];
  };
  type DetectorLike = PresenceDetector;

  const PHASES = [
    { key: "front" as const, label: "FRONT", instruction: "Look directly at the camera" },
  ];
  type FaceScanState =
    | "acquiring"
    | "preview_pending"
    | "detector_pending"
    | "ready"
    | "tracking"
    | "validating"
    | "complete"
    | "blocked";

  // ── Hot-path refs (no re-render on change) ─────────────────────
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement>(null);
  /** Frames skipped waiting for the sensor. Not backend rejections. */
  const settlingAttemptsRef = useRef(0);
  const detectorRef = useRef<DetectorLike | null>(null);
  const onPassRef = useRef(onPass);
  onPassRef.current = onPass;

  const keypointsRef = useRef<FaceKeypointLike[] | null>(null);
  const smooth = useRef({ cx: 0.5, cy: 0.5, w: 0.0, h: 0.0 });
  const poseRef = useRef({ yaw: 0, pitch: 0, roll: 0 });
  /** What a face outside the guide has to do; null when no face was found. */
  const outsideRef = useRef<string | null>(null);
  /** Since when the picture is black; null while there is something in it. */
  const blackSinceRef = useRef<number | null>(null);
  const lastDetectMs = useRef(0);
  const holdMsRef = useRef(0);
  const facePresentRef = useRef(false);
  const qualityOkRef = useRef(false);
  const capturingRef = useRef(false);
  const phaseIdxRef = useRef(0);
  const rafRef = useRef(0);
  const detectCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastVideoTimeRef = useRef(-1);
  const lastDrawMsRef = useRef(0);
  const detectionErrorsRef = useRef(0);
  const fallbackStartedRef = useRef(false);
  const detectionBusyRef = useRef(false);
  const localStreamRef = useRef<MediaStream | null>(null);
  const attemptRef = useRef(createFaceScanAttempt(0));
  const activeRef = useRef(false);
  const outcomeRef = useRef<"verified" | "review" | null>(null);
  const deadlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const passTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Disposal must wait for the actual inference, not its timeout wrapper.
  const inferenceRef = useRef<Promise<unknown> | null>(null);
  const startupStartedAtRef = useRef(0);
  const reviewReasonRef = useRef("capture_rejections");
  const STARTUP_WATCHDOG_MS = 65_000; // 8s acquisition + 2.5s preview + serial loader budgets.

  function clearAttemptTimers() {
    for (const timer of [deadlineTimerRef, startupTimerRef, passTimerRef]) {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    }
  }

  function owns(generation: number) {
    return activeRef.current && ownsFaceScanAttempt(attemptRef.current, generation);
  }

  function invalidateAttempt() {
    attemptRef.current = finishFaceScanAttempt(attemptRef.current, attemptRef.current.generation);
    clearAttemptTimers();
    fallbackStartedRef.current = true;
  }

  // ── React state (display only) ─────────────────────────────────
  const [detectorReady, setDetectorReady] = useState(false);
  const [reviewAvailable, setReviewAvailable] = useState(false);
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [guidance, setGuidance] = useState("Setting up face scanner...");
  const [facePresent, setFacePresent] = useState(false);
  const [qualityOk, setQualityOk] = useState(false);
  const [lockPct, setLockPct] = useState(0);
  const lockPctRef = useRef(0);
  const [poseLabel, setPoseLabel] = useState("SCANNING");
  const [captured, setCaptured] = useState([false]);
  const [flash, setFlash] = useState(false);
  const [done, setDone] = useState(false);
  const [runtimeNote, setRuntimeNote] = useState<string | null>(null);
  const [lostTracking, setLostTracking] = useState(false);
  const [stageBlocked, setStageBlocked] = useState(false);
  const [stopReason, setStopReason] = useState("");
  const [scanState, setScanState] = useState<FaceScanState>("acquiring");
  // Count of rejected captures; after a few we surface the proctor-review fallback.
  const [captureRejections, setCaptureRejections] = useState(0);
  // The camera list, for the picker below. This is the screen where the
  // wrong camera actually bites: a laptop that opened its infrared sensor
  // shows a grey rectangle and "Please come back into frame" forever, with
  // nothing on screen to say the camera itself is the problem.
  const { state: cameraDevices } = useCameraDevices();
  const cameras = cameraDevices.devices.filter((device) => device.deviceId);
  const severalCamerasRef = useRef(false);
  severalCamerasRef.current = cameras.length > 1;
  const [chosenCamera, setChosenCamera] = useState(
    () => cameraSession.preferredVideoDevice() ?? ""
  );
  const [switchingCamera, setSwitchingCamera] = useState(false);

  async function chooseCamera(deviceId: string) {
    if (switchingCamera) return;
    invalidateAttempt();
    setSwitchingCamera(true);
    setChosenCamera(deviceId);
    try {
      const replacement = await cameraSession.setPreferredVideoDevice(deviceId || null);
      if (!activeRef.current) return;
      onCameraReady?.(replacement);
      onRetry();
    } catch (error) {
      if (!activeRef.current) return;
      // Start a fresh bounded attempt; it exposes the normal retry/review route
      // if the selected camera still cannot be opened.
      onRetry();
    }
  }
  const FACE_FALLBACK_AFTER = 3;

  const PHASE_HOLD_MS = 700;

  function speak(text: string) {
    if (typeof window === "undefined" || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.rate = 0.95;
      utt.pitch = 1;
      utt.volume = 1;
      window.speechSynthesis.speak(utt);
    } catch {}
  }

  function resetCaptureAttempt(
    note: string,
    guidanceText = "Capture failed: reposition and hold still"
  ) {
    capturingRef.current = false;
    holdMsRef.current = 0;
    facePresentRef.current = false;
    qualityOkRef.current = false;
    smooth.current = { cx: 0.5, cy: 0.5, w: 0, h: 0 };
    lockPctRef.current = 0;
    setFacePresent(false);
    setQualityOk(false);
    setLockPct(0);
    setScanState("ready");
    setGuidance(guidanceText);
    setRuntimeNote(note);
  }

  // ── Capture (ref-assigned so detection loop always gets latest) ─
  const capturePhaseRef = useRef<(idx: number) => Promise<void>>(async () => {});
  capturePhaseRef.current = async (_idx: number) => {
    // Hard guard: never capture after the stage has been hard-blocked.
    const generation = attemptRef.current.generation;
    if (!owns(generation) || fallbackStartedRef.current) return;

    let captureAccepted = false;
    setScanState("validating");
    setGuidance("Validating capture...");
    setRuntimeNote(null);
    const video = videoRef.current;
    const cap = captureCanvasRef.current;
    if (video && cap) {
      // Capture at the stream's own resolution. The canvas used to be a fixed
      // 320x240 against a 640x480 stream, and averaging four pixels into one
      // reduces exactly the variance and edge density the backend validator
      // thresholds on, the client was degrading the frame and then failing it
      // on the degradation.
      const ctx = cap.getContext("2d");
      if (ctx) {
        const draw = (pixels?: number) => {
          const size = captureSize(
            video.videoWidth || cap.width,
            video.videoHeight || cap.height,
            pixels
          );
          if (cap.width !== size.width) cap.width = size.width;
          if (cap.height !== size.height) cap.height = size.height;
          ctx.save();
          ctx.translate(cap.width, 0);
          ctx.scale(-1, 1);
          ctx.drawImage(video, 0, 0, cap.width, cap.height);
          ctx.restore();
        };
        draw();

        // Measure before submitting. A frame that is merely still settling,
        // the sensor's auto-exposure has not caught up yet, is retried rather
        // than sent, because a backend rejection is what counts toward the
        // "contact your proctor" escalation, and a warming camera is not a
        // reason to involve a human. Bounded: once the warm-up budget is spent
        // the frame goes anyway and the backend's verdict stands.
        try {
          const stats = lumaStats(ctx.getImageData(0, 0, cap.width, cap.height).data);
          const decision = decideCapture(stats, settlingAttemptsRef.current);
          if (decision.action === "wait") {
            settlingAttemptsRef.current += 1;
            capturingRef.current = false;
            holdMsRef.current = 0;
            lockPctRef.current = 0;
            setLockPct(0);
            setScanState("ready");
            setGuidance(settlingMessage(decision.reason));
            setRuntimeNote(null);
            return;
          }
        } catch {
          // getImageData can throw on a tainted canvas. The backend check is
          // the authority either way, so fall through and let it decide.
        }

        try {
          const png = () => new Promise<Blob | null>((resolve) => cap.toBlob(resolve, "image/png"));
          let blob = await png();
          // Too many bytes for the desktop side: the same picture with fewer pixels.
          if (blob && blob.size > MAX_CAPTURE_BYTES) {
            draw(SMALL_CAPTURE_PIXELS);
            blob = await png();
          }
          if (!owns(generation)) return;
          if (blob) {
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(reader.error ?? new Error("Face capture read failed"));
              reader.readAsDataURL(blob);
            });

            if (!owns(generation)) return;

            // ── SEC-3: validate backend result before advancing ────────────
            // When running inside Tauri the backend performs image validation
            // (size, luma variance, dark-pixel ratio).  In browser dev mode
            // (no Tauri) the check is skipped so the dev flow still works.
            if (window.__TAURI__) {
              type FaceSaveResult = {
                face_verified: boolean;
                rejection_reason: string | null;
              };
              const result = await invokeStrict<FaceSaveResult>("save_face_image", {
                imageData: dataUrl,
                index: 0,
                dryRun,
              });

              if (!owns(generation)) return;
              if (!result?.face_verified) {
                // save_face_image already recorded face_capture_rejected (C-05).
                const reason = result?.rejection_reason ?? "save_failed";
                setCaptureRejections((n) => n + 1);
                if (!fallbackStartedRef.current) resetCaptureAttempt(refusedPictureAdvice(reason));
                return; // do not advance stage
              }
              captureAccepted = true;
            } else {
              // Dev/browser mode, fire-and-forget, no validation.
              await invoke("save_face_image", { imageData: dataUrl, index: 0, dryRun });
              if (!owns(generation)) return;
              captureAccepted = true;
            }
          }
        } catch (error) {
          if (!owns(generation) || fallbackStartedRef.current) return;
          setCaptureRejections((n) => n + 1);
          resetCaptureAttempt(refusedPictureAdvice(String(error)), "Capture failed: try again");
          return;
        }
      }
    }

    if (!owns(generation)) return;
    if (!captureAccepted) {
      if (fallbackStartedRef.current) return;
      setCaptureRejections((n) => n + 1);
      resetCaptureAttempt(refusedPictureAdvice(""), "Capture failed: try again");
      return;
    }

    // Claim success synchronously; a timer/review click cannot race the flash
    // animation. A save already sent to native cannot be cancelled, but its
    // late completion cannot advance an invalidated attempt.
    outcomeRef.current = "verified";
    invalidateAttempt();
    setReviewAvailable(false);
    setStageBlocked(false);
    setFlash(true);
    setCaptured([true]);
    capturedRef.current = [true];
    setDone(true);
    setScanState("complete");
    setGuidance("Face scan complete");
    speak("Got it!");
    passTimerRef.current = setTimeout(() => {
      if (
        !activeRef.current ||
        attemptRef.current.generation !== generation ||
        outcomeRef.current !== "verified"
      )
        return;
      setFlash(false);
      passTimerRef.current = setTimeout(() => {
        if (
          !activeRef.current ||
          attemptRef.current.generation !== generation ||
          outcomeRef.current !== "verified"
        )
          return;
        passTimerRef.current = null;
        onPassRef.current();
      }, PASS_PAUSE_MS);
    }, 180);
  };

  function keypointAt(keypoints: FaceKeypointLike[], index: number, label?: string) {
    if (label) {
      const labeled = keypoints.find((point) => point.label === label);
      if (labeled) return labeled;
    }
    return keypoints[index] ?? null;
  }

  function estimatePose(keypoints: FaceKeypointLike[], box: { h: number }) {
    const rightEye = keypointAt(keypoints, 0, "rightEye");
    const leftEye = keypointAt(keypoints, 1, "leftEye");
    const nose = keypointAt(keypoints, 2, "noseTip");
    const mouth = keypointAt(keypoints, 3, "mouthCenter");
    const rightEar = keypointAt(keypoints, 4, "rightEarTragion");
    const leftEar = keypointAt(keypoints, 5, "leftEarTragion");

    if (!leftEye || !rightEye || !nose || !mouth) {
      return { yaw: 0, pitch: 0, roll: 0 };
    }

    const eyeMidX = (leftEye.x + rightEye.x) / 2;
    const eyeMidY = (leftEye.y + rightEye.y) / 2;
    const eyeSpan = Math.max(0.001, Math.abs(rightEye.x - leftEye.x));
    const leftEarSpan = leftEar ? Math.abs(leftEar.x - leftEye.x) : 0;
    const rightEarSpan = rightEar ? Math.abs(rightEar.x - rightEye.x) : 0;
    const earBalance =
      (leftEarSpan - rightEarSpan) / Math.max(0.001, leftEarSpan + rightEarSpan || eyeSpan);
    const rawYaw = (((nose.x - eyeMidX) / eyeSpan) * 85 + earBalance * 22) * -1;
    const yaw = Math.max(-32, Math.min(32, rawYaw));
    const pitch = Math.max(
      -24,
      Math.min(24, ((nose.y - eyeMidY) / Math.max(0.001, box.h) - 0.04) * 140)
    );
    // Vector from rightEye→leftEye: BlazeFace uses person-relative coords so rightEye.x < leftEye.x.
    // atan2(dy, positive_dx) = 0 for a level head; inverted order gave ±180° always.
    const roll = (Math.atan2(leftEye.y - rightEye.y, leftEye.x - rightEye.x) * 180) / Math.PI;

    return { yaw, pitch, roll };
  }

  function getPoseLabel(pose: { yaw: number }) {
    if (Math.abs(pose.yaw) <= 22) return "LOOKING FORWARD";
    return "LOOK STRAIGHT AT THE CAMERA";
  }

  function reviewContext(reason: string): FaceReviewContext {
    const video = videoRef.current;
    return {
      reason,
      elapsed_ms: Math.round(
        performance.now() - (attemptRef.current.scanStartedAt ?? startupStartedAtRef.current)
      ),
      video_ready_state: video?.readyState ?? 0,
      frame_width: video?.videoWidth ?? 0,
      frame_height: video?.videoHeight ?? 0,
    };
  }

  function makeReviewAvailable(generation: number, reason: string) {
    if (!owns(generation) || fallbackStartedRef.current) return;
    fallbackStartedRef.current = true;
    clearAttemptTimers();
    reviewReasonRef.current = reason;
    setReviewAvailable(true);
    setScanState("blocked");
    setStageBlocked(true);
    const black = reason === "scan_deadline" && blackSinceRef.current !== null;
    setStopReason(black ? "black_picture" : reason);
    // The scan is over: nothing on the preview may look tracked any more.
    setFacePresent(false);
    setQualityOk(false);
    setTrackingLost(false);
    void invoke("log_proctoring_event", {
      kind: "face_detection_fallback",
      detail: reason,
      payload: {
        stage: 8,
        stage_key: "face_calibration",
        ...reviewContext(reason),
      },
    });
    // Availability is not acceptance. An in-flight validated capture may still
    // finish; clicking review/retry below invalidates it before notifying parent.
  }

  function checkDeadline(generation: number) {
    if (!owns(generation) || fallbackStartedRef.current) return;
    const remaining = remainingFaceScanMs(attemptRef.current, performance.now());
    if (remaining === null) {
      if (performance.now() - startupStartedAtRef.current >= STARTUP_WATCHDOG_MS) {
        makeReviewAvailable(generation, "startup_timeout");
      }
      return;
    }
    if (deadlineTimerRef.current !== null) clearTimeout(deadlineTimerRef.current);
    if (remaining <= 0) {
      makeReviewAvailable(generation, "scan_deadline");
    } else {
      deadlineTimerRef.current = setTimeout(() => checkDeadline(generation), remaining);
    }
  }

  function setTrackingLost(next: boolean) {
    setLostTracking((prev) => (prev === next ? prev : next));
  }

  const capturedRef = useRef([false]);
  useEffect(() => {
    capturedRef.current = captured;
  }, [captured]);

  useEffect(() => {
    // Skip the face scan while working on onboarding itself. Build-time relax
    // flag required, so a shipping build ignores the key entirely.
    //
    // Keyed on the same `ams_dev_skip_onboarding` flag the orchestrator uses.
    // It was keyed on finding "tester@ams.local" in `ams_user_email`, a key
    // nothing has written since sign-in moved to printed slips, so it was
    // dead code that read as live, in the one stage where a stray devtools
    // value would have skipped face detection outright.
    if (!isGatingRelaxed()) return;
    if (localStorage.getItem("ams_dev_skip_onboarding") !== "1") return;
    warnGatingRelaxed("face scan skipped (ams_dev_skip_onboarding)");

    setDetectorReady(true);
    setPhaseIdx(0);
    setGuidance("Test account auto-passed face scan.");
    setFacePresent(true);
    setQualityOk(true);
    setLockPct(100);
    setCaptured([true]);
    setDone(true);
    setScanState("complete");
    const timer = setTimeout(() => onPassRef.current(), 250);
    return () => clearTimeout(timer);
  }, []);

  // ── Init: camera + TensorFlow.js BlazeFace ───────────────────
  useEffect(() => {
    // Don't spin up BlazeFace when the dev skip above already passed the
    // stage. A production build always runs the real scan: `isGatingRelaxed`
    // is build-time, so no localStorage value can reach this on its own.
    if (isGatingRelaxed() && localStorage.getItem("ams_dev_skip_onboarding") === "1") return;

    let cancelled = false;
    const generation = attemptRef.current.generation + 1;
    attemptRef.current = createFaceScanAttempt(generation);
    activeRef.current = true;
    outcomeRef.current = null;
    fallbackStartedRef.current = false;
    startupStartedAtRef.current = performance.now();
    startupTimerRef.current = setTimeout(() => checkDeadline(generation), STARTUP_WATCHDOG_MS);
    const recheck = () => checkDeadline(generation);
    const unwatchCamera = watchScanCamera(
      cameraSession,
      () => (videoRef.current?.srcObject as MediaStream | null)?.getVideoTracks()[0],
      {
        onLost: () => makeReviewAvailable(generation, "camera_unavailable"),
        // A new stream starts the scan again.
        onBack: (stream) => owns(generation) && onCameraReady?.(stream),
      }
    );
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("pageshow", recheck);

    async function init() {
      if (cameraUnavailable) {
        makeReviewAvailable(generation, "camera_unavailable");
        return;
      }
      let activeStream: MediaStream | null = null;
      let startupPhase = "camera_acquisition";
      try {
        if (!videoRef.current) throw new Error("Camera preview unavailable");
        activeStream = stream;

        // Falls back to the shared session rather than a fresh getUserMedia:
        // if stage 8 already opened the camera this reuses that exact track,
        // and if it did not, this is the same single open the whole flow
        // shares. Opening a second handle to a webcam that already has one is
        // how NotReadableError happens on Windows.
        if (
          !activeStream ||
          !activeStream.getVideoTracks().some((track) => track.readyState === "live")
        ) {
          activeStream = await cameraSession.ensure();
          if (cancelled || !owns(generation) || fallbackStartedRef.current) return;
          localStreamRef.current = activeStream;
        }

        if (activeStream) {
          startupPhase = "preview";
          setScanState("preview_pending");
          setGuidance("Waiting for camera preview...");
          await startCameraPreview(videoRef.current, activeStream);
          // Not stopped on cancel: this is the shared session's track, and
          // "cancelled" here usually means React re-ran the effect, not that
          // the exam is over.
          if (cancelled || !owns(generation) || fallbackStartedRef.current) return;
          if (activeStream !== stream) onCameraReady?.(activeStream);
        } else {
          makeReviewAvailable(generation, "camera_unavailable");
          return;
        }
      } catch {
        if (!cancelled) makeReviewAvailable(generation, `${startupPhase}_failed`);
        return;
      }

      try {
        setScanState("detector_pending");
        setGuidance("Preparing face detector...");
        const det = await loadPresenceDetector({
          maxFaces: 1,
          verifyAssets: window.__TAURI__
            ? async () => {
                const verification = await invokeStrict<{ ok: boolean; error: string | null }>(
                  "verify_face_model_assets"
                );
                if (!verification?.ok) {
                  throw new Error(verification?.error ?? "face_model_integrity_failed");
                }
              }
            : undefined,
        });
        if (cancelled || !owns(generation) || fallbackStartedRef.current) {
          letGo(det);
          return;
        }
        detectorRef.current = det;
        if (startupTimerRef.current !== null) clearTimeout(startupTimerRef.current);
        startupTimerRef.current = null;
        attemptRef.current = startFaceScanning(attemptRef.current, performance.now());
        checkDeadline(generation);
        detectCanvasRef.current = document.createElement("canvas");
        setDetectorReady(true);
        setScanState("ready");
        setRuntimeNote(null);
        setGuidance(PHASES[0].instruction);
        speak(PHASES[0].instruction);
      } catch {
        if (cancelled) return;
        makeReviewAvailable(generation, "detector_unavailable");
      }
    }

    void init();
    return () => {
      cancelled = true;
      unwatchCamera();
      activeRef.current = false;
      invalidateAttempt();
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("pageshow", recheck);
      const det = detectorRef.current;
      const inference = inferenceRef.current;
      // Timeout doesn't cancel TensorFlow work. Dispose only after that work
      // settles, even if its UI-facing timeout has already expired.
      const dispose = () => letGo(det);
      if (inference) void inference.then(dispose, dispose);
      else dispose();
      detectorRef.current = null;
      // The detector is this stage's to dispose. The camera is not, it
      // belongs to `cameraSession` and the contest room is about to use it.
      localStreamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream]);

  // ── Detection + canvas loop ────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    const generation = attemptRef.current.generation;
    const EMA = 0.28;
    const DETECT_INTERVAL = 250;

    let prevFP = false;
    let prevQK = false;
    let prevGuidance = "";
    let prevPoseLabel = "";

    function processDetection(video: HTMLVideoElement) {
      const det = detectorRef.current;
      const dc = detectCanvasRef.current;
      if (!det || !dc || detectionBusyRef.current || fallbackStartedRef.current) return;
      detectionBusyRef.current = true;

      void (async () => {
        try {
          let res: FacePredictionLike[] = [];
          const sourceWidth = 128;
          const sourceHeight = 128;
          if (dc.width !== sourceWidth || dc.height !== sourceHeight) {
            dc.width = sourceWidth;
            dc.height = sourceHeight;
          }
          const dctx = dc.getContext("2d", { willReadFrequently: true });
          if (!dctx) return;
          dctx.drawImage(video, 0, 0, sourceWidth, sourceHeight);
          const inference = det.estimateFaces(dc, false, false, true);
          inferenceRef.current = inference;
          const releaseInference = () => {
            if (inferenceRef.current === inference) inferenceRef.current = null;
          };
          void inference.then(releaseInference, releaseInference);
          res = await withCameraTimeout(inference, 5000, "Face detector inference timed out");
          if (
            cancelled ||
            !ownsFaceScanAttempt(attemptRef.current, generation) ||
            detectorRef.current !== det ||
            fallbackStartedRef.current
          )
            return;

          detectionErrorsRef.current = 0;
          const detection = res[0];
          const black = !detection && showsBlack(dctx, sourceWidth, sourceHeight);
          blackSinceRef.current = black ? (blackSinceRef.current ?? performance.now()) : null;
          const blackFor = black ? performance.now() - blackSinceRef.current! : 0;

          if (detection?.topLeft && detection?.bottomRight) {
            const [x1, y1] = detection.topLeft;
            const [x2, y2] = detection.bottomRight;
            const raw = {
              cx: (x1 + x2) / 2 / sourceWidth,
              cy: (y1 + y2) / 2 / sourceHeight,
              w: Math.abs(x2 - x1) / sourceWidth,
              h: Math.abs(y2 - y1) / sourceHeight,
            };
            outsideRef.current = insideGuide(raw) ? null : moveIntoGuide(raw);
            if (outsideRef.current === null) {
              const s = smooth.current;
              if (!facePresentRef.current) {
                s.cx = raw.cx;
                s.cy = raw.cy;
                s.w = raw.w;
                s.h = raw.h;
              } else {
                s.cx = EMA * raw.cx + (1 - EMA) * s.cx;
                s.cy = EMA * raw.cy + (1 - EMA) * s.cy;
                s.w = EMA * raw.w + (1 - EMA) * s.w;
                s.h = EMA * raw.h + (1 - EMA) * s.h;
              }
              keypointsRef.current = (detection.landmarks ?? []).map(([x, y]) => ({
                x: x / sourceWidth,
                y: y / sourceHeight,
              }));
              poseRef.current = estimatePose(keypointsRef.current, raw);
              facePresentRef.current = true;
            } else {
              facePresentRef.current = false;
              keypointsRef.current = null;
              smooth.current.w *= 0.8;
              smooth.current.h *= 0.8;
            }
          } else {
            outsideRef.current = null;
            facePresentRef.current = false;
            keypointsRef.current = null;
            smooth.current.w *= 0.92;
            smooth.current.h *= 0.92;
          }

          const quality = faceQuality(smooth.current, poseRef.current);
          const ok = quality.ok;
          const hint = facePresentRef.current
            ? quality.hint
            : blackFor >= BLACK_AFTER_MS
              ? blackPictureAdvice(severalCamerasRef.current)
              : (outsideRef.current ?? "Please come back into frame");
          qualityOkRef.current = facePresentRef.current && ok;
          const nextPoseLabel = facePresentRef.current ? getPoseLabel(poseRef.current) : "SCANNING";

          if (
            facePresentRef.current !== prevFP ||
            ok !== prevQK ||
            hint !== prevGuidance ||
            nextPoseLabel !== prevPoseLabel
          ) {
            prevFP = facePresentRef.current;
            prevQK = ok;
            // A face that left during a capture is told so when the capture ends.
            prevGuidance = capturingRef.current && !facePresentRef.current ? "" : hint;
            prevPoseLabel = nextPoseLabel;
            setFacePresent(facePresentRef.current);
            setQualityOk(qualityOkRef.current);
            setPoseLabel(nextPoseLabel);
            if (capturingRef.current) {
              setScanState("validating");
            } else if (!facePresentRef.current) {
              setScanState("ready");
              setTrackingLost(true);
              setPoseLabel("SCANNING");
              setGuidance(hint);
            } else {
              setScanState(qualityOkRef.current ? "tracking" : "ready");
              setTrackingLost(false);
              setGuidance(hint);
            }
          }

          const phasePoseMatch = facePresentRef.current && !capturedRef.current[0];

          if (qualityOkRef.current && phasePoseMatch && !capturingRef.current) {
            holdMsRef.current = Math.min(PHASE_HOLD_MS, holdMsRef.current + DETECT_INTERVAL);
          } else {
            holdMsRef.current = 0;
          }
          lockPctRef.current = Math.round((holdMsRef.current / PHASE_HOLD_MS) * 100);
          setLockPct(lockPctRef.current);

          if (
            holdMsRef.current >= PHASE_HOLD_MS &&
            !capturingRef.current &&
            !fallbackStartedRef.current
          ) {
            capturingRef.current = true;
            setScanState("validating");
            void capturePhaseRef.current(0);
          }
        } catch (error) {
          if (
            cancelled ||
            !owns(generation) ||
            detectorRef.current !== det ||
            fallbackStartedRef.current
          )
            return;
          detectionErrorsRef.current += 1;
          if (error instanceof CameraTimeoutError) {
            // The underlying inference cannot be cancelled. Block rather than
            // launching overlapping work on the same detector after a timeout.
            facePresentRef.current = false;
            qualityOkRef.current = false;
            holdMsRef.current = 0;
            makeReviewAvailable(generation, "inference_failed");
            return;
          }
          if (detectionErrorsRef.current >= 4) {
            setRuntimeNote("The face check has a problem. It tries again by itself.");
          }
          if (detectionErrorsRef.current >= 15) {
            makeReviewAvailable(generation, "inference_failed");
          }
        } finally {
          detectionBusyRef.current = false;
        }
      })();
    }

    function loop(ts: number) {
      if (cancelled || !owns(generation) || fallbackStartedRef.current) return;
      rafRef.current = requestAnimationFrame(loop);
      if (ts - lastDrawMsRef.current < 66) return;
      lastDrawMsRef.current = ts;
      const canvas = overlayCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const W = canvas.width;
      const H = canvas.height;
      const t = ts / 1000;

      // ── Run detection at ~8 FPS ────────────────────────────
      const video = videoRef.current;
      if (
        detectorRef.current &&
        video &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        ts - lastDetectMs.current >= DETECT_INTERVAL
      ) {
        lastDetectMs.current = ts;
        processDetection(video);
      }

      // ── Canvas draw (60 FPS) ───────────────────────────────
      ctx.clearRect(0, 0, W, H);
      const s = smooth.current;
      const fp = facePresentRef.current;
      const qk = qualityOkRef.current;
      const pose = poseRef.current;
      const keypoints = keypointsRef.current;

      const dCX = (1 - s.cx) * W;
      const dCY = s.cy * H;
      const dW = s.w * W;
      const dH = s.h * H;

      // Fixed oval guide (symmetric, same mirrored or not)
      const oCX = W / 2;
      const oCY = H * 0.48;
      const oRX = W * 0.22;
      const oRY = H * 0.37;

      const color = done
        ? [34, 197, 94]
        : qk
          ? [34, 197, 94]
          : lostTracking
            ? [239, 68, 68]
            : fp
              ? [168, 85, 247]
              : [100, 116, 139];
      const rgb = color.join(",");

      // Stark 1px center crosshair reticle overlay instead of glowing circles
      ctx.strokeStyle = "rgba(255,255,255,0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      // Horizontal crosshair line
      ctx.moveTo(oCX - 15, oCY);
      ctx.lineTo(oCX + 15, oCY);
      // Vertical crosshair line
      ctx.moveTo(oCX, oCY - 15);
      ctx.lineTo(oCX, oCY + 15);
      ctx.stroke();

      // Bounding corners for face alignment
      const bS = 14;
      const mg = 4;
      const bx1 = oCX - oRX - mg;
      const bx2 = oCX + oRX + mg;
      const by1 = oCY - oRY - mg;
      const by2 = oCY + oRY + mg;
      ctx.strokeStyle = qk ? "#22c55e" : "rgba(255,255,255,0.3)";
      ctx.lineWidth = 1.5;
      (
        [
          [bx1, by1, 1, 1],
          [bx2, by1, -1, 1],
          [bx1, by2, 1, -1],
          [bx2, by2, -1, -1],
        ] as [number, number, number, number][]
      ).forEach(([x, y, dx, dy]) => {
        ctx.beginPath();
        ctx.moveTo(x + dx * bS, y);
        ctx.lineTo(x, y);
        ctx.lineTo(x, y + dy * bS);
        ctx.stroke();
      });

      // Face center dot & bounding box if detected
      if (fp && keypoints?.length) {
        ctx.save();
        ctx.strokeStyle = qk ? "#22c55e" : "rgba(255,255,255,0.2)";
        ctx.lineWidth = 1;
        ctx.strokeRect(dCX - dW / 2, dCY - dH / 2, dW, dH);

        ctx.fillStyle = qk ? "#22c55e" : "#f59e0b";
        ctx.beginPath();
        ctx.arc(dCX, dCY, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    rafRef.current = requestAnimationFrame(loop);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const phase = PHASES[phaseIdx];
  const scanStateLabel: Record<FaceScanState, string> = {
    acquiring: "Opening camera",
    preview_pending: "Waiting for preview",
    detector_pending: "Loading model",
    ready: "Waiting for face",
    tracking: "Finding face",
    validating: "Checking capture",
    complete: "Calibration complete",
    blocked: "Detection blocked",
  };
  const displayedLockPct = scanState === "validating" ? 100 : lockPct;
  const stopped = !done && (stageBlocked || reviewAvailable);
  const stoppedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!stopped) return;
    // The last frame would stay painted, and even a green one, beside the message.
    const overlay = overlayCanvasRef.current;
    overlay?.getContext("2d")?.clearRect(0, 0, overlay.width, overlay.height);
    revealFailure(stoppedRef.current);
  }, [stopped]);

  // One height for both, and the long one may take two lines.
  const wayOnStyle = {
    height: "auto",
    whiteSpace: "normal",
    minHeight: "var(--spacing-10)",
    paddingBlock: "var(--spacing-2)",
  } as const;
  const askForReview = () => {
    if (!onFaceFallback || !owns(attemptRef.current.generation)) return;
    outcomeRef.current = "review";
    invalidateAttempt();
    onFaceFallback(reviewContext(reviewReasonRef.current));
  };
  const retryOrReview = (
    <>
      <Button
        type="button"
        variant="secondary"
        label="Retry face scan"
        onClick={() => {
          if (!owns(attemptRef.current.generation)) return;
          invalidateAttempt();
          // A live handle can still have no decodable preview. Retrying
          // that same handle repeats the timeout instead of reopening it.
          if (["preview_failed", "camera_unavailable"].includes(reviewReasonRef.current)) {
            cameraSession.releaseVideo(localStreamRef.current ?? stream ?? undefined);
          }
          onRetry();
        }}
        style={wayOnStyle}
      />
      {onFaceFallback && (
        <Button
          type="button"
          variant="secondary"
          label="Continue and ask for an invigilator review"
          onClick={askForReview}
          style={wayOnStyle}
        />
      )}
    </>
  );

  // Nothing is wrong and there is nothing to scan. The same way on, with the same record.
  if (stopped && onFaceFallback && endedWithoutCamera(permitted, stopReason)) {
    return (
      <VStack gap={4} width="100%">
        <StageHeader label="Position your face" />
        <VStack ref={stoppedRef} role="status" gap={3} hAlign="start">
          <Text>{WITHOUT_CAMERA}</Text>
          <Button type="button" variant="primary" label="Continue" onClick={askForReview} />
        </VStack>
      </VStack>
    );
  }

  // What to do now. Under the preview it is out of sight in a short window.
  const advice = (
    <>
      <Text
        style={{
          fontSize: "var(--font-size-base)",
          fontFamily: "var(--font-family-body)",
          color: qualityOk
            ? "var(--color-text-primary)"
            : lostTracking
              ? "var(--color-error)"
              : facePresent
                ? "var(--color-text-primary)"
                : "var(--color-text-secondary)",

          textAlign: "center",
          minHeight: "var(--spacing-5)",
          transition: "color var(--transition-standard)",
          lineHeight: 1.5,
        }}
      >
        {guidance}
      </Text>

      {runtimeNote && (
        <Text
          style={{
            fontSize: "var(--font-size-sm)",
            fontFamily: "var(--font-family-body)",
            color: "var(--color-warning)",

            textAlign: "center",
            maxWidth: "100%",
            lineHeight: 1.6,
          }}
        >
          {runtimeNote}
        </Text>
      )}
    </>
  );

  return (
    <VStack gap={4} width="100%">
      <StageHeader label="Position your face">
        <Text color="secondary">
          Face the camera in good light. Hold still when the guide is centered to capture a clear
          reference image. Your face position is checked on this device.
        </Text>
      </StageHeader>

      {/* A scan that stopped says so once, in place of everything that reports a
          running one. */}
      {stopped && (
        <VStack ref={stoppedRef} role="alert" gap={3} hAlign="start">
          <Text style={{ color: "var(--color-error)" }}>
            {`${WHY_STOPPED[stopReason] ?? "Face detection is not working. Try again"}${
              onFaceFallback ? ", or continue and ask for an invigilator review." : "."
            }`}
          </Text>
          <HStack gap={3} align="center" wrap="wrap">
            {retryOrReview}
          </HStack>
        </VStack>
      )}

      {/* Above the preview, not under it.
          Below the video it needs a scroll to reach, and a candidate looking
          at a grey rectangle and "Please come back into frame" has no reason
          to think scrolling would help. By the time the equity fallback
          appears they have already spent a minute being told to move, and
          the answer was never their position -- it was that the app opened a
          sensor that cannot see them. */}
      {cameras.length > 1 && !done && (
        <VStack gap={2} style={{ width: "100%", maxWidth: "22rem", alignSelf: "center" }}>
          <Text
            style={{
              fontSize: "var(--font-size-sm)",
              fontFamily: "var(--font-family-body)",
              color: "var(--color-text-secondary)",
              textAlign: "center",
            }}
          >
            Camera
          </Text>
          <Selector
            label="Choose a camera"
            value={chosenCamera}
            isDisabled={switchingCamera}
            disabledMessage={switchingCamera ? "Switching cameras…" : undefined}
            onChange={(deviceId) => void chooseCamera(deviceId)}
            options={[
              { value: "", label: "System default" },
              ...cameras.map((camera, index) => ({
                value: camera.deviceId,
                label: camera.label || `Camera ${index + 1}`,
              })),
            ]}
          />
        </VStack>
      )}

      {!stopped && adviceFirst && advice}
      <VStack
        width="100%"
        maxWidth={320}
        style={{ position: "relative", aspectRatio: "4 / 3", alignSelf: "center" }}
      >
        {flash && (
          <VStack
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 2,
              background: "var(--color-background-body)",
              borderRadius: "var(--radius-lg)",
              opacity: 0.6,
            }}
          />
        )}

        {/* Crosshair pulse overlay when face tracked and quality ok */}
        {facePresent && !done && qualityOk && (
          <VStack
            style={{
              position: "absolute",
              left: "50%",
              top: "50%",
              transform: "translate(-50%, -50%)",
              width: "var(--spacing-8)",
              height: "var(--spacing-8)",
              zIndex: 1,
              pointerEvents: "none",

              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <VStack
              style={{
                width: "var(--spacing-5)",
                height: "var(--spacing-5)",
                border: "var(--border-width) solid var(--color-border-green)",
                borderRadius: "50%",
              }}
            />
          </VStack>
        )}
        <CameraVideo ref={videoRef} style={{ borderRadius: "var(--radius-sm)" }} />

        <canvas
          ref={overlayCanvasRef}
          width={320}
          height={240}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            borderRadius: "var(--radius-sm)",
            pointerEvents: "none",
          }}
        />

        <canvas ref={captureCanvasRef} width={320} height={240} style={{ display: "none" }} />

        {/* Rigid border corner elements */}
        <VStack
          style={{
            position: "absolute",
            inset: "calc(var(--border-width) * -1)",
            borderRadius: "var(--radius-sm)",
            border: `var(--border-width) solid ${done ? "var(--color-border-green)" : qualityOk ? "var(--color-border-green)" : lostTracking ? "var(--color-border-red)" : facePresent ? "var(--color-border)" : "var(--color-border)"}`,
            pointerEvents: "none",
            transition: "border-color var(--transition-standard)",
          }}
        />
      </VStack>

      {/* Keep face-check status outside the live preview. A model failure
          must not hide a camera that is already delivering frames. */}
      {!detectorReady && !stopped && (
        <VStack role="status" aria-live="polite">
          <Text color="secondary" justify="center">
            Preparing face check
          </Text>
        </VStack>
      )}
      {!stopped && (
        <>
          {/* Two-up tracking/progress grid */}
          <VStack
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "var(--spacing-3) var(--spacing-4)",
              width: "100%",

              fontFamily: "var(--font-family-body)",
            }}
          >
            <Text style={{ fontSize: "var(--text-base)", color: "var(--color-text-secondary)" }}>
              Tracking
            </Text>
            <Text
              style={{
                fontSize: "var(--font-size-base)",
                fontWeight: 700,
                color: qualityOk
                  ? "var(--color-success)"
                  : lostTracking
                    ? "var(--color-error)"
                    : facePresent
                      ? "var(--color-indicator-warn)"
                      : "var(--color-text-secondary)",
              }}
            >
              {scanState === "validating"
                ? "Capture ready"
                : lostTracking
                  ? "Face not centered"
                  : poseLabel}
            </Text>
            <Text style={{ fontSize: "var(--text-base)", color: "var(--color-text-secondary)" }}>
              Progress
            </Text>
            <Text
              style={{
                fontSize: "var(--font-size-base)",
                fontWeight: 700,
                color:
                  displayedLockPct >= 100 ? "var(--color-success)" : "var(--color-text-secondary)",
              }}
            >
              {displayedLockPct}%
            </Text>
          </VStack>
          {!adviceFirst && advice}
        </>
      )}

      {/* Equity fallback: repeated rejections shouldn't trap a real candidate. A
          detector that can't load at all has the same way on, at the top. */}
      {!done && !stopped && captureRejections >= FACE_FALLBACK_AFTER && (
        <VStack
          style={{
            maxWidth: "100%",
            textAlign: "center",

            display: "flex",
            flexDirection: "column",
            gap: "var(--spacing-3)",
          }}
        >
          <Text
            style={{
              fontSize: "var(--font-size-base)",
              color: "var(--color-text-secondary)",
              lineHeight: 1.6,
              fontFamily: "var(--font-family-body)",
            }}
          >
            Your face capture has not been verified. Retry the scan or request a manual invigilator
            review. The remaining contest entry checks still apply.
          </Text>
          {retryOrReview}
        </VStack>
      )}

      {/* Lock progress bar */}
      {(facePresent || scanState === "validating") && !done && (
        <ProgressBar
          label="Face capture progress"
          isLabelHidden
          value={displayedLockPct}
          variant="accent"
        />
      )}
    </VStack>
  );
}
