import { useEffect, useRef, useState } from "react";
import { CheckLine, StageHeader } from "../ui";
import { Button } from "@astryxdesign/core/Button";
import { HStack } from "@astryxdesign/core/Stack";
import { SetupPermissionInfo } from "../SetupPermissionInfo";
import { VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { invoke, invokeStrict, stopMediaStream } from "../../support";

export function Stage10_AudioVerification({
  onPass,
  onWarn,
  onQuitAndReopen,
}: {
  onPass(): void;
  onWarn?(detail: string): void;
  onQuitAndReopen?(): void;
}) {
  // Advisory everywhere. macOS gets its own wording because a newly granted
  // permission only takes effect after the app is reopened.
  const [isMac, setIsMac] = useState(false);
  const [missing, setMissing] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  // macOS: the native wait ended while the system prompt was still open.
  const [unanswered, setUnanswered] = useState(false);
  const [level, setLevel] = useState(0);
  const [phase, setPhase] = useState<"checking" | "pass" | "fail">("checking");
  const [retryKey, setRetryKey] = useState(0);
  const [waitingForPermission, setWaitingForPermission] = useState(false);
  const cancelAttemptRef = useRef<(() => void) | null>(null);
  const completedRef = useRef(false);
  const retryQueuedRef = useRef(true);
  const pendingWarning =
    "Microphone access has not been confirmed. Continuing records this warning; contest entry requirements still apply.";
  const warning = missing
    ? "No microphone was found. Connect a microphone and try again, or continue without it."
    : "Microphone access is unavailable. Allow microphone access in your system or browser settings, close other apps using it, then try again. If access remains unavailable, ask an invigilator. Continuing keeps this warning; contest entry requirements still apply.";
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number>(0);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  function continueWithWarning(detail: string) {
    if (completedRef.current) return;
    completedRef.current = true;
    cancelAttemptRef.current?.();
    if (onWarn) onWarn(detail);
    else onPass();
  }

  useEffect(() => {
    invoke<{ os: string }>("get_platform")
      .then((p) => setIsMac(p?.os?.toLowerCase().startsWith("mac") ?? false))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    let passTimer: ReturnType<typeof setTimeout> | null = null;
    completedRef.current = false;
    setWaitingForPermission(false);
    // Presentation only: keep the original request owned while the prompt is open.
    // Never start another capture just because the user needs time to answer it.
    const waitTimer = setTimeout(() => {
      if (!cancelled) setWaitingForPermission(true);
    }, 15_000);
    const cancelAttempt = () => {
      cancelled = true;
      clearTimeout(waitTimer);
      if (passTimer) clearTimeout(passTimer);
      cancelAnimationFrame(rafRef.current);
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      audioCtxRef.current?.close().catch(() => {});
      audioCtxRef.current = null;
      analyserRef.current = null;
    };
    cancelAttemptRef.current = cancelAttempt;

    async function init() {
      let promptOpen = false;
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("unavailable");
        // WKWebView needs a native TCC request. Wait for the user's decision;
        // requesting audio immediately can fail while the system prompt is open.
        const platform = await invoke<{ os: string }>("get_platform").catch(() => null);
        if (cancelled) return;
        if (platform?.os === "macos") {
          // Strict: the native answer tells denied apart from an unanswered prompt.
          await invokeStrict("request_macos_microphone_permission").catch((error) => {
            promptOpen = String(error).includes("unanswered");
            throw error;
          });
          if (cancelled) return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          stopMediaStream(stream);
          return;
        }
        // getUserMedia resolving is not the same as a microphone working. A
        // device already held by another application, or one unplugged between
        // the grant and now, hands back a track that is ended or muted at the
        // source and produces silence for the whole contest. Passing on that
        // is the one outcome this check must never produce.
        const input = stream.getAudioTracks()[0];
        // A track can report muted for a moment right after capture starts, so
        // a mute is judged at the deadline below, not here.
        if (!input || input.readyState === "ended") {
          stopMediaStream(stream);
          throw new DOMException("no usable microphone", "NotFoundError");
        }
        streamRef.current = stream;
        const ctx = new AudioContext();
        if (cancelled) {
          stopMediaStream(stream);
          ctx.close().catch(() => {});
          return;
        }
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyserRef.current = analyser;

        const data = new Uint8Array(analyser.frequencyBinCount);
        let lastUiUpdate = 0;
        function tick(now: number) {
          if (cancelled) return;
          if (now - lastUiUpdate >= 125) {
            lastUiUpdate = now;
            analyser.getByteFrequencyData(data);
            const avg = data.reduce((a, b) => a + b, 0) / data.length;
            setLevel((prev) => {
              const next = Math.min(100, avg * 2.5);
              return Math.abs(next - prev) < 2 ? prev : next;
            });
          }
          rafRef.current = requestAnimationFrame(tick);
        }
        rafRef.current = requestAnimationFrame(tick);

        clearTimeout(waitTimer);
        setWaitingForPermission(false);
        setPhase("pass");
        // The device can still go away inside the window the candidate spends
        // reading the result. Losing it before the pass is recorded fails the
        // check rather than letting a stale "pass" through.
        const fail = (gone: boolean) => {
          if (cancelled || completedRef.current) return;
          if (passTimer) clearTimeout(passTimer);
          cancelAttempt();
          // Let "Try microphone again" start a fresh attempt after a loss.
          retryQueuedRef.current = false;
          setLevel(0);
          // Muted to the end: it is there, and another app may hold it.
          setMissing(gone);
          setUnanswered(false);
          setPermissionDenied(false);
          setPhase("fail");
        };
        const lost = () => fail(true);
        // Webviews fire "mute" for brief capture interruptions, so only an ended
        // track fails at once; a mute that lasts to the deadline fails there.
        input.addEventListener("ended", lost);
        passTimer = setTimeout(() => {
          input.removeEventListener("ended", lost);
          if (cancelled || completedRef.current) return;
          if (input.readyState !== "live" || input.muted) return fail(input.readyState !== "live");
          completedRef.current = true;
          onPass();
        }, 3500);
      } catch (err) {
        if (cancelled) return;
        clearTimeout(waitTimer);
        setWaitingForPermission(false);
        retryQueuedRef.current = false;
        setMissing(err instanceof DOMException && err.name === "NotFoundError");
        setUnanswered(promptOpen);
        setPermissionDenied(
          !promptOpen &&
            (err instanceof DOMException
              ? err.name === "NotAllowedError" || err.name === "SecurityError"
              : String(err).includes("Microphone access was not granted"))
        );
        // A failed analyser must not keep the microphone open while the
        // candidate reads a persistent warning or decides whether to retry.
        cancelAnimationFrame(rafRef.current);
        stopMediaStream(streamRef.current);
        streamRef.current = null;
        audioCtxRef.current?.close().catch(() => {});
        audioCtxRef.current = null;
        analyserRef.current = null;
        setLevel(0);
        setPhase("fail");
      }
    }
    void init();
    return () => {
      cancelAttempt();
      if (cancelAttemptRef.current === cancelAttempt) cancelAttemptRef.current = null;
    };
  }, [onPass, retryKey]);

  return (
    <VStack gap={5} style={{ width: "100%", minWidth: 0 }}>
      <StageHeader label="Microphone check">
        <Text color="secondary">
          We’re checking access to your microphone. Allow it when prompted, then speak briefly to
          see input activity.
        </Text>
      </StageHeader>
      <SetupPermissionInfo kind="microphone" />
      <Text type="supporting" color="secondary">
        Microphone input activity
      </Text>
      <ProgressBar
        label="Microphone input activity"
        isLabelHidden
        value={level}
        max={100}
        variant="accent"
        isDisabled={phase !== "pass"}
      />
      <Text type="supporting" color="secondary">
        The meter shows live input activity, not a sound-quality score.
      </Text>
      {phase === "checking" && (
        <VStack gap={3}>
          <CheckLine
            label={
              waitingForPermission
                ? "Still waiting for microphone access"
                : "Requesting microphone access…"
            }
            status="checking"
          />
          {waitingForPermission && (
            <>
              <Text color="secondary" role="status">
                Answer the microphone permission prompt if one is open. You can keep waiting, or
                continue with a warning if access cannot be confirmed. Contest entry requirements
                still apply.
              </Text>
              <Button
                label="Continue with warning"
                variant="primary"
                onClick={() => continueWithWarning(pendingWarning)}
              />
            </>
          )}
        </VStack>
      )}
      {phase === "pass" && <CheckLine label="Microphone access granted" status="pass" />}
      {phase === "fail" && (
        <VStack gap={3}>
          <CheckLine label="Microphone access unavailable" status="warn" />
          <Text color="secondary">
            {isMac && !missing
              ? unanswered
                ? "Answer the macOS microphone prompt, then choose Try microphone again."
                : permissionDenied
                  ? "Microphone access is unavailable. Allow microphone access in System Settings and try again, or continue without it."
                  : warning
              : warning}
          </Text>
          {isMac && permissionDenied && !missing && !unanswered && (
            <Text color="secondary">
              After allowing microphone access, macOS requires AMS Access to be quit and reopened
              before the change takes effect. Relaunch the app, then continue setup.
            </Text>
          )}
          <HStack gap={3} wrap="wrap">
            <Button
              label="Try microphone again"
              variant="secondary"
              onClick={() => {
                if (retryQueuedRef.current || completedRef.current) return;
                retryQueuedRef.current = true;
                cancelAttemptRef.current?.();
                setWaitingForPermission(false);
                setPhase("checking");
                setLevel(0);
                setRetryKey((key) => key + 1);
              }}
            />
            {isMac && permissionDenied && !missing && !unanswered && (
              <Button
                label="Open System Settings"
                variant="primary"
                onClick={() =>
                  void invoke("open_privacy_settings", { section: "microphone" }).catch(() => {})
                }
              />
            )}
            {isMac && permissionDenied && !missing && !unanswered && onQuitAndReopen && (
              <Button
                label="Quit & reopen AMS Access"
                variant="secondary"
                onClick={() => {
                  cancelAttemptRef.current?.();
                  onQuitAndReopen();
                }}
              />
            )}
            <Button
              label="Continue with warning"
              variant="primary"
              onClick={() => continueWithWarning(warning)}
            />
          </HStack>
        </VStack>
      )}
    </VStack>
  );
}
