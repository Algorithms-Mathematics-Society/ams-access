"use client";

import { Mic, MicOff } from "lucide-react";
import { useVoiceEndedNotice } from "./VoiceEndedNotice";
import { LeaveTeamVoice } from "./LeaveTeamVoice";
import { TeamVoicePresentation } from "./TeamVoicePresentation";
import { acquireOrdinaryEscape } from "../escape-ownership";
import {
  outputRetryFailure,
  voiceStatusText,
  voiceErrorAdvice,
  voiceNoticeText,
} from "@/lib/team-voice-presentation";
import { supportsTeamDesktopWebView } from "@/lib/team-platform";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { List, ListItem } from "@astryxdesign/core/List";
import { voiceMemberRows } from "@/lib/team-voice-members";
import { VoiceMemberStatus } from "./VoiceMemberStatus";
import { Slider } from "@astryxdesign/core/Slider";
import { Selector } from "@astryxdesign/core/Selector";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { authGeneration, subscribeAuthChanges } from "@/lib/proctor-api";
import { cameraSession } from "@/lib/camera-session";
import { resolveApiBase } from "@/lib/api-base";
import {
  acquireVoiceMicrophone,
  namedVoiceInputSupported,
  readVoiceCredentials,
  voiceProjectionDecision,
  type VoiceTeam,
} from "@/lib/team-voice-api";
import {
  createTeamVoiceSession,
  type TeamVoiceSession,
  type TeamVoiceSnapshot,
} from "@/lib/team-voice-engine";
import { createLinuxVoiceBackend, probeLinuxVoice } from "@/lib/team-voice-native";

/** One voice session consumes the room’s shared team projection across lobby and workspace. */
export function TeamVoiceControls({
  contestUid,
  enabled,
  suspended = false,
  projection,
  compact = false,
  toolbarTarget = null,
  cameraTarget = null,
  lobbyTarget = null,
  membersTarget = null,
  renderMembers,
  onMembersReady,
}: {
  onMembersReady?: (ready: boolean) => void;
  membersTarget?: HTMLElement | null;
  renderMembers?: (
    snapshot: TeamVoiceSnapshot | null,
    onVolume: (uid: string, volume: number) => void
  ) => ReactNode;
  compact?: boolean;
  toolbarTarget?: HTMLElement | null;
  cameraTarget?: HTMLElement | null;
  lobbyTarget?: HTMLElement | null;
  contestUid: string;
  enabled: boolean;
  suspended?: boolean;
  projection: { board: VoiceTeam | null; status: string; error: string | null };
}) {
  const hasMembersRenderer = Boolean(renderMembers);
  useEffect(() => {
    if (!membersTarget || !hasMembersRenderer) return;
    onMembersReady?.(true);
    return () => onMembersReady?.(false);
  }, [membersTarget, hasMembersRenderer, onMembersReady]);
  const team = projection.board;
  const endedNotice = useVoiceEndedNotice({
    contestUid,
    enabled,
    status: projection.status,
    voiceOpen: Boolean(team?.phase.voice_open),
    compact,
    toolbarTarget,
  });
  const linuxNative = typeof navigator !== "undefined" && navigator.platform === "Linux x86_64";
  const [nativeSupported, setNativeSupported] = useState(false);
  const nativeProbe = useRef<Promise<boolean | string> | null>(null);
  const [nativeCheck, setNativeCheck] = useState<string | false | null>("Checking voice…");
  const retryVoiceCheck = useRef<() => void>(() => {});
  // Bumped by every sign-in change so the voice check re-runs for the new token.
  const [authRevision, setAuthRevision] = useState(0);
  // The revision the voice check last ran for, and whether a sign-in change
  // during an overlay is waiting for it to close.
  const voiceCheckRevision = useRef(0);
  const voiceCheckDeferred = useRef(false);
  const connectPending = useRef(false);
  const supportsRtc = linuxNative ? nativeSupported : typeof RTCPeerConnection === "function";
  const capabilityNotice =
    linuxNative && typeof nativeCheck === "string" ? nativeCheck : "Voice unavailable in this app";
  const [snapshot, setSnapshot] = useState<TeamVoiceSnapshot | null>(null);
  // The last action result, with the engine error showing when it was set, so
  // the status line can tell which of the two is newer.
  const [messageState, setMessageState] = useState<{ text: string | null; seen: string | null }>({
    text: null,
    seen: null,
  });
  const message = messageState.text;
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [confirmJoin, setConfirmJoin] = useState(false);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  useEffect(() => {
    if (suspended) setConfirmJoin(false);
  }, [suspended]);
  useEffect(() => {
    if (!confirmJoin || compact || suspended) return;
    const releaseEscape = acquireOrdinaryEscape();
    const cancelJoin = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || suspendedRef.current) return;
      event.preventDefault();
      setConfirmJoin(false);
    };
    window.addEventListener("keydown", cancelJoin, true);
    return () => {
      window.removeEventListener("keydown", cancelJoin, true);
      releaseEscape();
    };
  }, [confirmJoin, compact, suspended]);
  const session = useRef<TeamVoiceSession | null>(null);
  function setMessage(text: string | null) {
    setMessageState({ text, seen: session.current?.getSnapshot().error ?? null });
  }
  const current = useRef<() => boolean>(() => false);
  const unsubscribeSession = useRef<(() => void) | null>(null);
  const open = useRef(false);
  const lifecycleAbort = useRef<AbortController | null>(null);
  const resumeAfterPoll = useRef(false);
  // Render-visible mirrors: ref writes alone never re-render Join/Leave.
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [resumePending, setResumePending] = useState(false);
  const [settingsShown, setSettingsShown] = useState(false);
  const connectCurrent = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!linuxNative || !enabled) return;
    let alive = true;
    const generation = authGeneration();
    const token = participantToken();
    const authorized = () =>
      alive && generation === authGeneration() && token === participantToken();
    let pending = false;
    const check = (initial = false) => {
      if (!authorized() || !token || pending || (!initial && suspendedRef.current)) return;
      pending = true;
      setNativeSupported(false);
      setNativeCheck("Checking voice…");
      const probe = nativeProbe.current ?? probeLinuxVoice();
      nativeProbe.current = probe;
      void probe.then((available) => {
        pending = false;
        if (available !== true && nativeProbe.current === probe) nativeProbe.current = null;
        if (!authorized()) return;
        setNativeSupported(available === true);
        setNativeCheck(available === true ? null : available);
      });
    };
    retryVoiceCheck.current = check;
    // A check that began without a token, or whose result an auth change
    // discarded, otherwise stayed on "Checking voice…" with Retry disabled.
    const unsubscribeAuth = subscribeAuthChanges(() => setAuthRevision((value) => value + 1));
    // A sign-in change is not a mount: like Retry, it waits for the overlay.
    const authChanged = authRevision !== voiceCheckRevision.current;
    voiceCheckRevision.current = authRevision;
    voiceCheckDeferred.current = authChanged && suspendedRef.current;
    if (!voiceCheckDeferred.current) check(true);
    return () => {
      alive = false;
      unsubscribeAuth();
      retryVoiceCheck.current = () => {};
    };
  }, [linuxNative, contestUid, enabled, authRevision]);

  useEffect(() => {
    if (suspended || !voiceCheckDeferred.current) return;
    voiceCheckDeferred.current = false;
    retryVoiceCheck.current();
  }, [suspended]);

  useEffect(() => {
    setConfirmJoin(false);
    setSnapshot(null);
    setMessage(null);
    setOutputs([]);
    setInputs([]);
    if (
      !enabled ||
      !supportsTeamDesktopWebView(
        Boolean(window.__TAURI__),
        navigator.platform,
        navigator.userAgent
      )
    )
      return;
    const generation = authGeneration();
    const token = participantToken();
    if (!token) return;
    let alive = true;
    const lifecycle = new AbortController();
    lifecycleAbort.current = lifecycle;
    current.current = () =>
      alive && generation === authGeneration() && token === participantToken();
    const stopSession = () => {
      unsubscribeSession.current?.();
      unsubscribeSession.current = null;
      session.current?.stop();
      session.current = null;
      setSnapshot(null);
    };
    const terminate = () => {
      alive = false;
      resumeAfterPoll.current = false;
      setResumePending(false);
      lifecycle.abort();
      open.current = false;
      setVoiceOpen(false);
      stopSession();
      setMessage(null);
    };
    const unsubscribeAuth = subscribeAuthChanges(terminate);
    window.addEventListener("pagehide", terminate);
    window.addEventListener("beforeunload", terminate);
    return () => {
      terminate();
      unsubscribeAuth();
      window.removeEventListener("pagehide", terminate);
      window.removeEventListener("beforeunload", terminate);
    };
  }, [contestUid, enabled]);

  useEffect(() => {
    const decision = voiceProjectionDecision({
      enabled,
      status: projection.status,
      hasBoard: team !== null,
      voiceOpen: Boolean(team?.phase.voice_open),
    });
    if (decision === "keep") return;
    const available = decision === "open";
    open.current = available;
    setVoiceOpen(available);
    if (!available) {
      const status = session.current?.getSnapshot().status;
      if (projection.status === "error" && (status === "connected" || status === "reconnecting"))
        resumeAfterPoll.current = true;
      else if (projection.status !== "error") resumeAfterPoll.current = false;
      setResumePending(resumeAfterPoll.current);
      unsubscribeSession.current?.();
      unsubscribeSession.current = null;
      session.current?.stop();
      session.current = null;
      setSnapshot(null);
    } else if (resumeAfterPoll.current) {
      resumeAfterPoll.current = false;
      setResumePending(false);
      void connectCurrent.current();
    }
  }, [projection.status, team, enabled]);

  async function connect() {
    const authorized = current.current;
    const lifecycle = lifecycleAbort.current;
    if (!authorized() || !open.current || suspendedRef.current) return;
    if (connectPending.current) return;
    connectPending.current = true;
    const available = linuxNative ? await (nativeProbe.current ?? probeLinuxVoice()) : supportsRtc;
    if (!authorized() || !open.current || suspendedRef.current) {
      connectPending.current = false;
      return;
    }
    if (available !== true) {
      connectPending.current = false;
      setMessage(
        (typeof available === "string" && voiceErrorAdvice(available)) ||
          "Team voice is unavailable in this app. Ask your organizer for a supported app build or device."
      );
      return;
    }
    if (linuxNative) setNativeSupported(true);
    if (session.current?.getSnapshot().status === "connecting") {
      connectPending.current = false;
      return;
    }
    setMessage(null);
    unsubscribeSession.current?.();
    session.current?.stop();
    const active = createTeamVoiceSession({
      contestUid,
      apiBase: resolveApiBase(),
      getToken: () => {
        if (!authorized()) throw new Error("Voice session ended");
        return participantToken() ?? "";
      },
      acquireMicrophone: linuxNative
        ? undefined
        : (deviceId) => acquireVoiceMicrophone(cameraSession.current(), undefined, deviceId),
      nativeVoice: linuxNative ? createLinuxVoiceBackend : undefined,
      refreshCredentials: async () => {
        if (!authorized()) throw new Error("Voice session ended");
        // No AbortSignal.any/timeout: macOS 12 WebKit can predate both.
        const request = new AbortController();
        const abort = () => request.abort();
        const deadline = setTimeout(abort, 8_000);
        lifecycle!.signal.addEventListener("abort", abort);
        if (lifecycle!.signal.aborted) abort();
        try {
          const credentials = await readVoiceCredentials(
            resolveApiBase(),
            contestUid,
            authHeaders(),
            request.signal
          );
          if (!authorized()) throw new Error("Voice session ended");
          return credentials;
        } finally {
          clearTimeout(deadline);
          lifecycle!.signal.removeEventListener("abort", abort);
        }
      },
    });
    session.current = active;
    const update = () => {
      if (current.current() && session.current === active) setSnapshot(active.getSnapshot());
    };
    unsubscribeSession.current = active.subscribe(update);
    update();
    try {
      await active.start();
      if (!current.current() || session.current !== active) {
        active.stop();
        return;
      }
      if (!linuxNative) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          if (current.current() && session.current === active) {
            setInputs(devices.filter((device) => device.kind === "audioinput"));
            setOutputs(
              "setSinkId" in HTMLMediaElement.prototype
                ? devices.filter((device) => device.kind === "audiooutput")
                : []
            );
          }
        } catch {
          // Device choice is optional; the system default still carries the call.
          if (current.current() && session.current === active) {
            setInputs([]);
            setOutputs([]);
          }
        }
      }
    } catch {
      if (current.current() && session.current === active)
        setMessage("Voice could not start. Check your connection, then choose Retry voice.");
    } finally {
      connectPending.current = false;
    }
  }

  connectCurrent.current = connect;

  /** Run a device action and report it only while its session is still the
   *  live one: a switch that settles after Leave or a rejoin is old news, and
   *  must not replace the notice that is on screen now. */
  function report(
    action: (voice: TeamVoiceSession) => Promise<void>,
    failure: (error: unknown) => string
  ) {
    const active = session.current;
    if (!active) return;
    void action(active).then(
      () => {
        if (session.current === active) setMessage(null);
      },
      (error: unknown) => {
        if (session.current === active) setMessage(failure(error));
      }
    );
  }

  function toggleMute() {
    const active = session.current;
    const live = active?.getSnapshot();
    if (
      !suspended &&
      live &&
      !live.mutePending &&
      (live.status === "connected" || live.status === "reconnecting")
    )
      active?.setMuted(!live.muted);
  }

  useEffect(() => {
    function muteShortcut(event: KeyboardEvent) {
      const active = session.current;
      // The typed letter, so AZERTY and Dvorak use their M key; the physical
      // key only when the layout types no ASCII character there.
      const key = typeof event.key === "string" ? event.key : "";
      const letterM =
        key.toLowerCase() === "m" || (!/^[\x20-\x7e]$/.test(key) && event.code === "KeyM");
      if (
        !suspended &&
        Boolean(compact ? toolbarTarget : lobbyTarget) &&
        current.current() &&
        active &&
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        letterM
      ) {
        event.preventDefault();
        event.stopPropagation();
        // Never unmute before the Live/Muted control is visible.
        const { status, muted, mutePending } = active.getSnapshot();
        if (!event.repeat && !mutePending && (status === "connected" || status === "reconnecting"))
          active.setMuted(!muted);
      }
    }
    // Capture before the focused editor; one chord must never run both actions.
    window.addEventListener("keydown", muteShortcut, true);
    return () => window.removeEventListener("keydown", muteShortcut, true);
  }, [suspended, compact, toolbarTarget, lobbyTarget]);

  const connected = snapshot?.status === "connected" || snapshot?.status === "reconnecting";
  const busy = snapshot?.status === "connecting";
  // Plugging a headset in mid-contest must offer it, and unplugging one must
  // stop offering it. Enumerating once at connect left a stale list for the
  // rest of the round.
  //
  // Above the early return below, and it must stay there. Behind it, this was
  // the component's only conditional hook: the lobby mounts this component
  // before the team board has arrived, so the first render returned early with
  // one hook fewer, and the render that followed the board threw "rendered more
  // hooks than during the previous render" -- a crash with no message, on every
  // machine, for the whole of a live round.
  useEffect(() => {
    if (!connected || linuxNative || !navigator.mediaDevices?.addEventListener) return;
    let live = true;
    const refresh = () => {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((devices) => {
          if (!live) return;
          setInputs(devices.filter((device) => device.kind === "audioinput"));
          if ("setSinkId" in HTMLMediaElement.prototype)
            setOutputs(devices.filter((device) => device.kind === "audiooutput"));
        })
        .catch(() => {
          // A refusal leaves the known list alone rather than emptying the
          // controls under someone mid-call.
        });
    };
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, [connected, linuxNative]);

  // The level moves four times a second: only the open settings need to hear it.
  useEffect(() => {
    if (!settingsShown || !connected) return;
    return session.current?.watchInputLevel();
  }, [settingsShown, connected]);

  const projectionMessage =
    projection.status === "error"
      ? team
        ? "Team status is reconnecting. Your work is safe."
        : "Team status is unavailable."
      : null;
  // A Linux voice check result is already the header status; repeating it
  // here printed the same sentence twice.
  const footerNotice = !supportsRtc
    ? linuxNative && typeof nativeCheck === "string"
      ? null
      : "Ask your organizer for a supported app build or device. You can continue with team parts."
    : voiceNoticeText(snapshot?.error ?? null, messageState, projectionMessage);
  const members =
    membersTarget && renderMembers
      ? createPortal(
          <VStack gap={0} inert={suspended || undefined}>
            {renderMembers(enabled ? snapshot : null, (uid, volume) =>
              session.current?.setMemberVolume(uid, volume)
            )}
          </VStack>,
          membersTarget
        )
      : null;
  if (!enabled || (!team && !message && !projectionMessage))
    return (
      <>
        {endedNotice}
        {members}
      </>
    );
  return (
    <>
      {endedNotice}
      {members}
      <TeamVoicePresentation
        compact={compact}
        toolbarTarget={toolbarTarget}
        cameraTarget={cameraTarget}
        lobbyTarget={lobbyTarget}
        suspended={suspended}
        snapshot={snapshot}
        notice={!supportsRtc ? capabilityNotice : projectionMessage || message}
        onRequestJoin={() => setConfirmJoin(true)}
        onDismiss={() => setConfirmJoin(false)}
        onShown={setSettingsShown}
        canJoin={Boolean(team?.phase.voice_open && voiceOpen && supportsRtc)}
        onToggleMute={toggleMute}
      >
        <VStack
          gap={2}
          padding={4}
          as="section"
          aria-label="Team voice"
          // inert alone is ignored before WebKit 15.5 (macOS 12); disable controls too.
          inert={suspended || undefined}
          style={{
            background: "var(--color-background-surface)",
            maxHeight: compact ? "60vh" : undefined,
            overflow: compact ? "auto" : undefined,
            minWidth: 0,
            overflowWrap: "anywhere",
            borderRadius: "var(--radius-container)",
            flexShrink: 0,
          }}
        >
          <HStack gap={3} wrap="wrap" align="center">
            <Text weight="semibold">Team voice</Text>
            {snapshot?.status !== "connected" && (
              <Text role="status" aria-live="polite">
                {!supportsRtc
                  ? capabilityNotice
                  : snapshot
                    ? voiceStatusText(snapshot.status)
                    : team?.phase.voice_open
                      ? "Ready"
                      : "Voice has ended for this round"}
              </Text>
            )}
            {team?.phase.voice_open &&
              !connected &&
              !confirmJoin &&
              snapshot?.status !== "closed" && (
                <Button
                  label={
                    busy
                      ? "Connecting…"
                      : snapshot?.status === "replaced"
                        ? "Move voice back to this window"
                        : snapshot?.status === "unavailable"
                          ? "Retry voice"
                          : "Join voice"
                  }
                  isDisabled={!supportsRtc || busy || !voiceOpen || suspended}
                  onClick={() => setConfirmJoin(true)}
                />
              )}
            {linuxNative && typeof nativeCheck === "string" && (
              <Button
                label="Retry voice check"
                variant="secondary"
                isDisabled={suspended || nativeCheck === "Checking voice…"}
                onClick={() => {
                  // Like Confirm join: refuse here too, not only through isDisabled.
                  if (suspendedRef.current) return;
                  retryVoiceCheck.current();
                }}
              />
            )}
            {connected && !compact && (
              <Button
                label={
                  snapshot?.mutePending ? "Updating microphone" : snapshot?.muted ? "Muted" : "Live"
                }
                variant="secondary"
                aria-label={
                  snapshot?.mutePending
                    ? "Updating microphone"
                    : snapshot?.muted
                      ? "Muted: unmute team microphone"
                      : "Live: mute team microphone"
                }
                aria-pressed={!snapshot?.muted}
                aria-keyshortcuts="Control+Shift+M"
                tooltip={`${snapshot?.muted ? "Unmute" : "Mute"} team microphone (Ctrl+Shift+M)`}
                icon={snapshot?.muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
                isLoading={snapshot?.mutePending}
                isDisabled={suspended || snapshot?.mutePending}
                onClick={toggleMute}
              />
            )}
            {(connected || busy || resumePending) && (
              <LeaveTeamVoice
                isDisabled={suspended}
                onLeave={() => {
                  resumeAfterPoll.current = false;
                  setResumePending(false);
                  unsubscribeSession.current?.();
                  unsubscribeSession.current = null;
                  session.current?.stop();
                  session.current = null;
                  setSnapshot(null);
                  setMessage("You left team voice. Choose Join voice to reconnect.");
                }}
              />
            )}
            {/* Both retries also route a paused teammate: the failure says which part failed. */}
            {connected &&
              snapshot?.error === "Allow audio playback to hear your team." &&
              !linuxNative && (
                <Button
                  label="Retry audio playback"
                  isDisabled={suspended}
                  onClick={() => report((voice) => voice.retryPlayback(), outputRetryFailure)}
                />
              )}
            {/* Shown while output is paused, whichever message won the status line. */}
            {connected && snapshot?.outputPaused && !linuxNative && (
              <Button
                label="Retry audio output"
                isDisabled={suspended}
                onClick={() => report((voice) => voice.retryPlayback(), outputRetryFailure)}
              />
            )}
          </HStack>
          {confirmJoin && !connected && !busy && (
            <VStack gap={2}>
              <Text>Join team voice? Your microphone starts muted. You can unmute when ready.</Text>
              <HStack gap={2} wrap="wrap">
                <Button label="Cancel" onClick={() => setConfirmJoin(false)} />
                <Button
                  label="Confirm join voice"
                  variant="primary"
                  isDisabled={!supportsRtc || !voiceOpen || suspended}
                  onClick={() => {
                    if (suspendedRef.current) return;
                    setConfirmJoin(false);
                    void connect();
                  }}
                />
              </HStack>
            </VStack>
          )}
          {footerNotice && <Text role="status">{footerNotice}</Text>}
          {linuxNative && (
            <Text>
              Linux voice uses the system microphone and speakers. In-app device selection is
              unavailable.
            </Text>
          )}
          {connected && (
            <VStack gap={1}>
              {(!linuxNative || snapshot?.inputLevel != null) && (
                <Text aria-label="Microphone input level">
                  {snapshot?.inputLevel == null
                    ? "Input level unavailable. Enable the local meter to check your microphone."
                    : `Microphone input: ${Math.round(snapshot.inputLevel * 100)}%`}
                </Text>
              )}
              {!linuxNative && snapshot?.inputLevel == null && (
                <Button
                  label="Enable microphone meter"
                  variant="secondary"
                  isDisabled={suspended}
                  onClick={() => session.current?.resumeInputMeter()}
                />
              )}
              {snapshot?.muted && (snapshot.inputLevel ?? 0) > 0.02 && (
                <Text role="status">You are muted</Text>
              )}
            </VStack>
          )}
          {team && compact && (
            <VStack as="section" gap={2}>
              <List header="Team members" density="compact" hasDividers>
                {voiceMemberRows(team, snapshot).map(({ key, member, peer, status }) => (
                  <ListItem
                    key={key}
                    label={
                      <HStack gap={2} align="center">
                        <VoiceMemberStatus name={member.display_name} status={status} />
                        <Text>{`${member.display_name}${member.is_me ? " (you)" : ""}`}</Text>
                      </HStack>
                    }
                    description={
                      <VStack gap={1}>
                        {peer && (
                          <Slider
                            label={`${member.display_name} volume`}
                            value={peer.volume * 100}
                            min={0}
                            max={100}
                            formatValue={(value) => `${value}%`}
                            isDisabled={suspended}
                            onChange={(value: number) =>
                              session.current?.setMemberVolume(peer.memberUid, value / 100)
                            }
                          />
                        )}
                      </VStack>
                    }
                  />
                ))}
              </List>
            </VStack>
          )}
          {connected && !linuxNative && (
            <HStack gap={4} wrap="wrap" align="start">
              {[...inputs, ...outputs].some((device) => !device.label) && (
                <Text>
                  Device names appear once microphone access is granted. Until then, use System
                  default.
                </Text>
              )}
              {inputs.length > 1 && (
                <Selector
                  label="Microphone"
                  isDisabled={suspended}
                  value={snapshot?.inputDevice || "default"}
                  options={[
                    { value: "default", label: "System default" },
                    ...(namedVoiceInputSupported() ? inputs : [])
                      .filter((device) => device.deviceId !== "default")
                      .map((device, index) => ({
                        value: device.deviceId,
                        label: device.label || `Microphone ${index + 1}`,
                      })),
                  ]}
                  onChange={(value) =>
                    // A device that works clears the complaint about the one
                    // that did not; otherwise the status line keeps blaming a
                    // microphone nobody is using any more.
                    report(
                      (voice) => voice.setInputDevice(value === "default" ? "" : value),
                      (error) =>
                        error instanceof Error
                          ? error.message
                          : "That microphone could not be used."
                    )
                  }
                />
              )}
              {outputs.length > 0 && (
                <Selector
                  label="Speakers"
                  isDisabled={suspended}
                  value={snapshot?.outputDevice || "default"}
                  options={[
                    { value: "default", label: "System default" },
                    ...outputs
                      .filter((device) => device.deviceId !== "default")
                      .map((device, index) => ({
                        value: device.deviceId,
                        label: device.label || `Audio output ${index + 1}`,
                      })),
                  ]}
                  onChange={(value) =>
                    report(
                      (voice) => voice.setOutputDevice(value === "default" ? "" : value),
                      // The engine's own text says whether playback continues or is paused.
                      (error) =>
                        error instanceof Error && error.message.startsWith("Audio output")
                          ? error.message
                          : "Audio output could not be changed. Choose another output or retry."
                    )
                  }
                />
              )}
            </HStack>
          )}
        </VStack>
      </TeamVoicePresentation>
    </>
  );
}
