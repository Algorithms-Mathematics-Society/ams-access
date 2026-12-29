import { signInFailureMessage } from "./auth-expired-message.ts";
import { jitteredDelayMs } from "./retry-jitter.ts";
import { createVoiceInputMeter } from "./team-voice-input.ts";
import type { NativeVoiceBackend, NativeVoiceEvent } from "./team-voice-native.ts";
/** Bounded, relay-only team audio. This module owns only microphone clones. */
export type TeamVoiceCredentials = {
  ice_servers: RTCIceServer[];
  expires_at: number;
  ttl_seconds?: number;
};
export type TeamVoicePeer = {
  memberUid: string;
  displayName: string;
  muted: boolean;
  speaking: boolean;
  stream: MediaStream | null;
  volume: number;
  link?: "connecting" | "reconnecting" | "unavailable";
};
export type TeamVoiceSnapshot = {
  status:
    | "idle"
    | "connecting"
    | "connected"
    | "reconnecting"
    | "unavailable"
    | "closed"
    | "replaced";
  muted: boolean;
  mutePending: boolean;
  inputLevel?: number | null;
  volume: number;
  inputDevice: string;
  outputDevice: string;
  /** A teammate's output did not respond and is paused until Retry audio
   *  output routes it. Kept apart from `error`, which a higher-ranked message
   *  can take over. */
  outputPaused?: boolean;
  error: string | null;
  peers: TeamVoicePeer[];
};
export type TeamVoiceOptions = {
  contestUid: string;
  apiBase: string;
  token?: string;
  getToken?: () => string | Promise<string>;
  /** Must return an OWNED clone, never the proctor's original stream.
   *  A `deviceId` asks for that microphone exactly. */
  acquireMicrophone?: (deviceId?: string) => Promise<MediaStream>;
  nativeVoice?: () => NativeVoiceBackend;
  refreshCredentials?: () => Promise<TeamVoiceCredentials>;
  deps?: Partial<TeamVoiceDeps>;
};
export type TeamVoiceDeps = {
  inputMeter: typeof createVoiceInputMeter;
  socket: (url: string) => WebSocket;
  rtc: (configuration: RTCConfiguration) => RTCPeerConnection;
  audio: () => HTMLAudioElement;
  stream: (tracks: MediaStreamTrack[]) => MediaStream;
  now: () => number;
  random: () => number;
  timeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  fetch: typeof fetch;
};
export type TeamVoiceSession = {
  start(): Promise<void>;
  stop(): void;
  setMuted(muted: boolean): void;
  setVolume(volume: number, memberUid?: string): void;
  setMemberVolume(memberUid: string, volume: number): void;
  retryPlayback(): Promise<void>;
  /** Start the local microphone meter after a user gesture. Never touches playback. */
  resumeInputMeter(): void;
  setInputDevice(deviceId: string): Promise<void>;
  setOutputDevice(deviceId: string): Promise<void>;
  /** While held, the listeners hear of a microphone level that reads differently. */
  watchInputLevel(): () => void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): TeamVoiceSnapshot;
};
type PeerBase = {
  view: TeamVoicePeer;
  making: boolean;
  ignore: boolean;
  answering: boolean;
  candidates: RTCIceCandidateInit[];
  sent: number;
  received: number;
  descriptions: number;
  statsPending: boolean;
  chain: Promise<void>;
};
type BrowserPeer = PeerBase & {
  kind: "browser";
  pc: RTCPeerConnection;
  audio: HTMLAudioElement;
  outputReady: boolean;
  /** setSinkId calls on one element run in order, each bounded by OUTPUT_SWITCH_MS. */
  sinkTail?: Promise<void>;
  /** The device this element is meant to end on; a late answer to another is undone. */
  sinkWanted?: string;
  /** Bumped by every route of this element: an older route's answer is ignored. */
  route: number;
  /** A user's speaker switch is moving this element; it plays when that settles. */
  held: boolean;
  /** This element alone could not be routed and stays paused. */
  routeFailed?: boolean;
  /** The Retry audio output route still pending on this element, shared by
   *  further clicks while it is the element's latest route. */
  retryRoute?: { route: number; run: Promise<void> };
  playPending?: Promise<void>;
  playAgain?: boolean;
  playbackRefused?: boolean;
  deadline?: ReturnType<typeof setTimeout>;
};
type NativePeer = PeerBase & {
  kind: "native";
  remoteSet: boolean;
  signalingState: "stable" | "have-local-offer" | "have-remote-offer";
  restarts: number;
  watching: boolean;
  recoveryToken: number;
  connectionState: string;
  volumeBusy: boolean;
  volumeWanted?: number;
  volumeAcknowledged?: number;
  /** A level the user chose, now or remembered: only that is reported as pending or refused. */
  volumeTouched: boolean;
  /** The helper refused the last level: it is sent again when the peer connects. */
  volumeRefused: boolean;
};
type Peer = BrowserPeer | NativePeer;
const MAX_PEERS = 4,
  // Fixed lifetime budget for initial negotiation plus three ICE retries.
  MAX_ICE = 24 * 4,
  MAX_SDP = 48_000,
  MAX_RETRIES = 6,
  MAX_ICE_RESTARTS = 3,
  ICE_CONNECT_MS = 20_000,
  ICE_RETRY_MS = 15_000,
  // A link that used up its ICE restarts is rebuilt from scratch while the
  // teammate is still in voice: a long relay outage ends without a rejoin.
  REBUILD_FIRST_MS = 15_000,
  REBUILD_MAX_MS = 120_000,
  // A speaker switch that never answers must not hold the call. Chromium
  // answers in well under a second for a present device; 5 s also covers a
  // Bluetooth headset waking up. Past it the call counts as failed, whether it
  // was the switch or its rollback.
  OUTPUT_SWITCH_MS = 5_000;
// The selector already shows the confirmed output and choosing it again does
// nothing, so a paused output names the button that retries it.
const OUTPUT_PAUSED =
  "Audio output did not respond. Playback is paused; choose Retry audio output.";
const OUTPUT_CHANGE_FAILED =
  "Audio output could not be changed. The previous output is still in use; choose another output to try again.";
function nativeTurnServers(servers: RTCIceServer[]): RTCIceServer[] {
  return servers.flatMap((server) => {
    if (
      typeof server.username !== "string" ||
      !server.username ||
      typeof server.credential !== "string" ||
      !server.credential
    )
      return [];
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(
      (url): url is string => typeof url === "string" && /^turns?:/.test(url)
    );
    return urls.length ? [{ ...server, urls }] : [];
  });
}
export function createTeamVoiceSession(options: TeamVoiceOptions): TeamVoiceSession {
  const d: TeamVoiceDeps = {
    inputMeter: createVoiceInputMeter,
    socket: (url) => new WebSocket(url),
    rtc: (config) => new RTCPeerConnection(config),
    // WebKit (macOS WKWebView) decodes a remote track played by a detached
    // <audio> but never outputs it; the element must be in the document.
    audio: () => {
      const element = new Audio();
      element.setAttribute("playsinline", "");
      element.hidden = true;
      document.body.append(element);
      return element;
    },
    stream: (tracks) => new MediaStream(tracks),
    now: Date.now,
    random: Math.random,
    // Browser timer methods must not receive our dependency object as `this`.
    timeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (timer) => globalThis.clearTimeout(timer),
    fetch: (...args) => fetch(...args),
    ...options.deps,
  };
  let snapshot: TeamVoiceSnapshot = {
    status: "idle",
    muted: true,
    mutePending: false,
    volume: 1,
    inputDevice: "",
    outputDevice: "",
    error: null,
    peers: [],
  };
  const listeners = new Set<() => void>(),
    peers = new Map<string, Peer>(),
    failedPeers = new Map<string, TeamVoicePeer>(),
    rebuilds = new Map<string, { attempt: number; info: Record<string, unknown> }>(),
    timers = new Set<ReturnType<typeof setTimeout>>();
  // A teammate's chosen volume belongs to the voice session, not to one link:
  // a rebuilt link, a rejoin or our own reconnect starts at the level picked.
  const memberVolumes = new Map<string, number>();
  let error: string | null = null;
  let microphoneError: string | null = null;
  let outputError: string | null = null;
  let generation = 0,
    socket: WebSocket | null = null,
    microphone: MediaStream | null = null;
  let nativeBackend: NativeVoiceBackend | null = null;
  let nativeSession = "";
  let pendingNativeEnd: NativeVoiceEvent | null = null;
  let inputMeter: ReturnType<typeof createVoiceInputMeter> | null = null;
  // Microphone swaps run one at a time, and a queued pick that a newer one
  // replaced is skipped, so the last choice is the one that lands.
  let micSwaps: Promise<void> = Promise.resolve();
  let micPick = 0;
  let micEpoch = 0;
  type OutputChoice = {
    device: string;
    resolve: () => void;
    reject: (error: Error) => void;
  };
  let outputEpoch = 0;
  let outputBusy = false;
  // The transaction holding the queue. A reconnect detaches it: the queue is
  // free at once, and the detached one may only land while nothing newer started.
  let outputHeld: { detached: boolean } | null = null;
  let outputStarted = 0;
  // Each pending setSinkId's timer, with how to give it up at Leave.
  const outputTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
  let outputPick = 0;
  let outputQueued: OutputChoice | null = null;
  let me = "",
    credentials: TeamVoiceCredentials | null = null,
    retries = 0,
    unwelcomed = 0,
    active = false,
    welcomed = false;
  let pongs = 0,
    muteSent = true,
    muteTimer = false;
  const outgoing: { raw: string; peer?: Peer }[] = [];
  let sending = false;
  function drain() {
    if (!outgoing.length) {
      sending = false;
      return;
    }
    sending = true;
    const entry = outgoing.shift()!;
    if (
      (!entry.peer || peers.get(entry.peer.view.memberUid) === entry.peer) &&
      socket?.readyState === 1 &&
      socket.bufferedAmount < 128_000
    )
      socket.send(entry.raw);
    later(drain, 100);
  }
  function nativeVolumeAdvice(): string | null {
    let pending = false;
    for (const peer of peers.values()) {
      if (peer.kind !== "native" || !peer.volumeTouched) continue;
      if (peer.volumeBusy) pending = true;
      else if (peer.volumeRefused)
        return "Volume change was refused. Sliders show requested levels; playback is not yet confirmed. Adjust volume to retry.";
      else if (peer.volumeAcknowledged !== snapshot.volume * peer.view.volume) pending = true;
    }
    return pending
      ? "Volume change is pending. Sliders show requested levels; playback is not yet confirmed."
      : null;
  }
  let levelWatchers = 0;
  /** What the settings panel shows for a level: the percentage, and "You are muted". */
  const levelReads = (level: number | null | undefined) =>
    level == null ? null : Math.round(level * 100) * 2 + Number(level > 0.02);
  function noteInputLevel(inputLevel: number | null) {
    const before = snapshot.inputLevel ?? null;
    if (before === inputLevel) return;
    const tell =
      (before === null) !== (inputLevel === null) ||
      (levelWatchers > 0 && levelReads(before) !== levelReads(inputLevel));
    if (tell) emit({ inputLevel });
    else snapshot = { ...snapshot, inputLevel };
  }
  function emit(patch: Partial<TeamVoiceSnapshot> = {}) {
    if (patch.error !== undefined) error = patch.error;
    const outputPaused = [...peers.values()].some(
      (peer) => peer.kind === "browser" && peer.routeFailed
    );
    snapshot = {
      ...snapshot,
      ...patch,
      outputPaused,
      error:
        microphoneError ??
        (outputPaused ? OUTPUT_PAUSED : null) ??
        outputError ??
        ([...peers.values()].some((peer) => peer.kind === "browser" && peer.playbackRefused)
          ? "Allow audio playback to hear your team."
          : null) ??
        error ??
        (failedPeers.size ? "A teammate audio connection failed." : null) ??
        // Last: an unavailable output or a dropped teammate is the more useful advice.
        nativeVolumeAdvice(),
      peers: [...peers.values()].map((p) => ({ ...p.view })).concat([...failedPeers.values()]),
    };
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* isolate UI */
      }
    }
  }
  function later(callback: () => void, ms: number) {
    const g = generation;
    const timer = d.timeout(() => {
      timers.delete(timer);
      if (g === generation && active) callback();
    }, ms);
    timers.add(timer);
    return timer;
  }
  async function swapMicrophone(inputDevice: string, pick: number, epoch: number): Promise<void> {
    const current = () => active && epoch === micEpoch && pick === micPick;
    if (!current() || inputDevice === snapshot.inputDevice) return;
    let owned: MediaStream;
    try {
      owned = await options.acquireMicrophone!(inputDevice || undefined);
    } catch (error) {
      if (!current()) return;
      const name = error instanceof Error ? error.name : "";
      throw new Error(
        name === "NotAllowedError" || name === "PermissionDeniedError"
          ? "Microphone access was denied."
          : name === "NotFoundError" || name === "OverconstrainedError"
            ? "That microphone is no longer available."
            : "That microphone could not be opened."
      );
    }
    const track = owned.getAudioTracks()[0];
    if (!current() || !track) {
      owned.getTracks().forEach((t) => t.stop());
      if (current() && !track) throw new Error("That microphone produced no audio.");
      return;
    }
    track.enabled = !snapshot.muted;
    const senders = [...peers.values()]
      .filter((p): p is BrowserPeer => p.kind === "browser")
      .flatMap((peer) =>
        peer.pc
          .getSenders()
          .filter((sender) => sender.track?.kind === "audio")
          .map((sender) => ({ peer, sender, before: sender.track }))
      );
    const live = (entry: (typeof senders)[number]) =>
      peers.get(entry.peer.view.memberUid) === entry.peer;
    const swapped = await Promise.allSettled(
      senders.map(({ sender }) => sender.replaceTrack(track))
    );
    const refused = swapped.some((result, i) => result.status === "rejected" && live(senders[i]));
    if (!current() || refused) {
      // Retired peers do not veto a choice made across reconnect. Roll back only
      // surviving senders, and never touch a new session's replacements.
      await Promise.allSettled(
        senders.map((entry, i) =>
          epoch === micEpoch && live(entry) && swapped[i].status === "fulfilled"
            ? entry.sender.replaceTrack(entry.before)
            : undefined
        )
      );
      owned.getTracks().forEach((t) => t.stop());
      if (current()) throw new Error("The call would not take that microphone.");
      return;
    }
    const g = generation;
    const previous = microphone;
    microphone = owned;
    // A teammate who joined while the swap was awaited was built on the old
    // track, which stops below: move that link over, or rebuild it alone.
    for (const p of peers.values()) {
      if (p.kind !== "browser") continue;
      for (const sender of p.pc.getSenders())
        if (sender.track?.kind === "audio" && sender.track !== track)
          void sender.replaceTrack(track).catch(() => {
            if (valid(g, p)) failPeer(p);
          });
    }
    // The meter reads the live track, so it follows the swap or stays silent.
    try {
      inputMeter?.stop();
    } catch {
      /* a meter that will not stop must not block the swap */
    }
    try {
      inputMeter = d.inputMeter(owned);
    } catch {
      inputMeter = null;
    }
    track.onended = () => {
      if (active && epoch === micEpoch && microphone === owned)
        finish("unavailable", "Microphone disconnected.");
    };
    previous?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    // Mute may have been toggled on the old track while the swap was awaited.
    track.enabled = !snapshot.muted;
    emit({ inputDevice, error: null });
  }

  function valid(g: number, p?: Peer) {
    return active && g === generation && (!p || peers.get(p.view.memberUid) === p);
  }
  function send(message: unknown, peer?: Peer) {
    const raw = JSON.stringify(message);
    if (socket?.readyState === 1 && raw.length <= 60_000 && outgoing.length < 128) {
      outgoing.push({ raw, peer });
      if (!sending) drain();
    }
  }
  function announceMute() {
    if (welcomed && !muteTimer) {
      muteTimer = true;
      later(() => {
        muteTimer = false;
        if (muteSent !== snapshot.muted) {
          muteSent = snapshot.muted;
          send({ type: muteSent ? "mute" : "unmute" });
        }
      }, 500);
    }
  }
  function clearPeerDeadline(p: BrowserPeer) {
    if (p.deadline === undefined) return;
    d.clearTimeout(p.deadline);
    timers.delete(p.deadline);
    p.deadline = undefined;
  }
  function remove(uid: string) {
    failedPeers.delete(uid);
    const p = peers.get(uid);
    if (!p) return;
    peers.delete(uid);
    if (p.kind === "browser") {
      clearPeerDeadline(p);
      p.pc.onicecandidate =
        p.pc.ontrack =
        p.pc.onnegotiationneeded =
        p.pc.onconnectionstatechange =
          null;
      p.pc.close();
      p.audio.pause();
      p.audio.srcObject = null;
      p.audio.remove?.();
      p.view.stream?.getTracks().forEach((t) => t.stop());
    } else if (nativeSession) {
      const session = nativeSession;
      const g = generation;
      void nativeBackend?.call({ op: "peer_close", session, peer: uid }).catch(() => {
        if (valid(g) && nativeSession === session)
          finish("unavailable", "Native peer could not be closed.");
      });
    }
  }
  function failPeer(p: Peer) {
    const uid = p.view.memberUid;
    remove(uid);
    failedPeers.set(uid, { ...p.view, speaking: false, stream: null, link: "unavailable" });
    const attempt = (rebuilds.get(uid)?.attempt ?? 0) + 1;
    rebuilds.set(uid, {
      attempt,
      info: { member_uid: uid, display_name: p.view.displayName, muted: p.view.muted },
    });
    later(() => rebuild(uid), Math.min(REBUILD_FIRST_MS * 2 ** (attempt - 1), REBUILD_MAX_MS));
    emit();
  }
  /** Re-create a failed teammate link; failing again backs off up to two minutes. */
  function rebuild(uid: string) {
    const failed = failedPeers.get(uid),
      pending = rebuilds.get(uid);
    if (!failed || !pending || peers.has(uid)) return;
    failedPeers.delete(uid);
    add(pending.info);
    if (peers.has(uid)) emit();
    else failedPeers.set(uid, failed);
  }
  function forget(uid: string) {
    rebuilds.delete(uid);
    remove(uid);
  }
  function releaseMicrophone() {
    inputMeter?.stop();
    inputMeter = null;
    microphone?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    microphone = null;
  }
  /** A reconnect keeps the owned clone, so a retry never reopens the microphone. */
  function cleanup(keepMicrophone = false) {
    for (const timer of timers) d.clearTimeout(timer);
    timers.clear();
    outgoing.length = 0;
    sending = false;
    muteTimer = false;
    for (const uid of peers.keys()) remove(uid);
    failedPeers.clear();
    rebuilds.clear();
    const old = socket;
    socket = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      old.close();
    }
    if (!keepMicrophone) {
      micEpoch++;
      micPick++;
      micSwaps = Promise.resolve();
      releaseMicrophone();
      outputEpoch++;
      outputQueued?.resolve();
      outputQueued = null;
      outputBusy = false;
      outputHeld = null;
      // A switch still waiting on its output is given up, so its choice
      // settles (resolved, as the epoch bump resolves a queued one).
      const pending = [...outputTimers];
      outputTimers.clear();
      for (const [timer, giveUp] of pending) {
        d.clearTimeout(timer);
        giveUp();
      }
      outputError = null;
    } else if (outputHeld) {
      // Every peer it was switching is gone: a switch that never answers must
      // not hold the rebuilt call, nor the next choice.
      outputHeld.detached = true;
      outputHeld = null;
      outputBusy = false;
    }
    microphoneError = null;
    snapshot = {
      ...snapshot,
      inputLevel: null,
      mutePending: false,
      ...(options.nativeVoice ? { muted: true } : {}),
    };
    nativeSession = "";
    pendingNativeEnd = null;
    nativeBackend?.stop();
    nativeBackend = null;
    welcomed = false;
  }
  function finish(status: TeamVoiceSnapshot["status"], error: string | null = null) {
    active = false;
    generation++;
    cleanup();
    emit({ status, error });
  }
  /** `atLeast` honours a server back-off, e.g. the admission limiter's 10 s refill. */
  function disconnected(atLeast = 0) {
    if (!active) return;
    const restoreNativeMic = !snapshot.muted && !snapshot.mutePending;
    generation++;
    cleanup(true);
    if (retries >= MAX_RETRIES)
      return finish("unavailable", "Voice connection could not be restored.");
    emit({ status: "reconnecting", error: null, mutePending: Boolean(options.nativeVoice) });
    // Full jitter after a 2 s floor: a server restart closes every socket at
    // once, and heartbeats and draft saves should land before voice returns.
    const delay = jitteredDelayMs(retries++, {
      baseMs: 2000,
      capMs: 30_000,
      floorMs: Math.max(atLeast, 2000),
      random: d.random,
    });
    later(() => {
      void connect(restoreNativeMic);
    }, delay);
  }
  function signal(p: Peer, kind: string, data: unknown) {
    if (peers.get(p.view.memberUid) === p)
      send({ type: "signal", to: p.view.memberUid, kind, data }, p);
  }
  function work(p: Peer, task: () => Promise<void>) {
    const g = generation;
    p.chain = p.chain
      .then(async () => {
        if (valid(g, p)) await task();
      })
      .catch(() => {
        if (valid(g, p)) failPeer(p);
      });
  }
  function addNative(raw: Record<string, unknown>, uid: string) {
    const p: NativePeer = {
      kind: "native",
      view: {
        memberUid: uid,
        displayName: String(raw.display_name ?? "").slice(0, 160),
        muted: raw.muted === true,
        speaking: false,
        stream: null,
        volume: memberVolumes.get(uid) ?? 1,
      },
      making: false,
      ignore: false,
      answering: false,
      candidates: [],
      sent: 0,
      received: 0,
      descriptions: 0,
      statsPending: false,
      chain: Promise.resolve(),
      remoteSet: false,
      signalingState: "stable",
      restarts: 0,
      watching: false,
      recoveryToken: 0,
      connectionState: "new",
      volumeBusy: false,
      volumeRefused: false,
      // The default level is not a choice; a remembered or master level is.
      volumeTouched: snapshot.volume * (memberVolumes.get(uid) ?? 1) !== 1,
    };
    peers.set(uid, p);
    const session = nativeSession;
    const credential = credentials!;
    work(p, async () => {
      await nativeBackend!.call({
        op: "peer_create",
        session,
        peer: uid,
        ice_servers: nativeTurnServers(credential.ice_servers),
        expires_at: credential.expires_at,
      });
      // Not awaited and never fatal: a refused level must not cost the link.
      if (valid(generation, p)) applyNativeVolume(p, snapshot.volume * p.view.volume);
    });
    emit();
  }
  function nativeOffer(p: NativePeer, iceRestart = false) {
    const g = generation;
    work(p, async () => {
      if (p.making || p.signalingState !== "stable") return;
      p.making = true;
      try {
        const description = await nativeBackend!.call<RTCSessionDescriptionInit>({
          op: "local_description",
          session: nativeSession,
          peer: p.view.memberUid,
          type: "offer",
          ice_restart: iceRestart,
        });
        if (
          valid(g, p) &&
          description.type === "offer" &&
          typeof description.sdp === "string" &&
          description.sdp.length <= MAX_SDP
        ) {
          p.signalingState = "have-local-offer";
          signal(p, "offer", description);
        }
      } finally {
        p.making = false;
      }
    });
  }
  function handleNativeEvent(g: number, event: NativeVoiceEvent) {
    if (!valid(g)) return;
    if (!nativeSession && nativeBackend && event.event === "ended") {
      pendingNativeEnd = event;
      return;
    }
    if (event.session !== nativeSession) return;
    if (event.event === "level") {
      const inputLevel =
        typeof event.level === "number" && event.level >= 0 ? Math.min(event.level, 1) : null;
      noteInputLevel(inputLevel);
      return;
    }
    if (event.event === "ended" && !event.peer)
      return finish(
        "unavailable",
        event.reason === "no-source" ? "Microphone disconnected." : "Native audio stopped."
      );
    if (!event.peer) return;
    const p = peers.get(event.peer);
    if (!p || p.kind !== "native") return;
    if (event.event === "ended") {
      // One teammate's helper link closed; the rest of the session keeps its audio.
      failPeer(p);
      if (event.reason === "sink") emit({ error: "Audio output is unavailable." });
      return;
    }
    if (event.event === "ice" && event.candidate) {
      if (event.candidate.candidate.length <= 4096 && p.sent++ < MAX_ICE)
        signal(p, "ice", event.candidate);
    } else if (event.event === "negotiation") {
      // The higher UID offers. Browser peers may offer independently; their
      // lower UID endpoint is polite, so the native endpoint never needs glare rollback.
      if (me > p.view.memberUid) nativeOffer(p);
    } else if (event.event === "state") {
      p.connectionState = event.state ?? "unknown";
      if (event.state === "connected") {
        // The helper resets its renegotiation budget on connect; mirror it.
        p.descriptions = 0;
        if (error === "Audio output is unavailable.") emit({ error: null });
        p.restarts = 0;
        rebuilds.delete(p.view.memberUid);
        p.watching = false;
        p.recoveryToken++;
        // One more send per connect, never a loop: a refusal must not leave the
        // helper at its default while the slider shows the remembered level.
        if (p.volumeRefused) applyNativeVolume(p, snapshot.volume * p.view.volume);
      } else if (event.state === "failed" && !p.watching) {
        const token = ++p.recoveryToken;
        const recover = () => {
          if (!valid(g, p) || p.recoveryToken !== token || p.connectionState === "connected")
            return;
          if (
            p.restarts >= MAX_ICE_RESTARTS ||
            (me > p.view.memberUid && p.signalingState !== "stable")
          ) {
            p.watching = false;
            failPeer(p);
            return;
          }
          p.restarts++;
          p.watching = true;
          if (me > p.view.memberUid) nativeOffer(p, true);
          later(recover, 15_000);
        };
        recover();
      }
    }
  }
  function relayNative(p: NativePeer, raw: Record<string, unknown>) {
    const data = raw.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    const g = generation;
    if (raw.kind === "ice") {
      if (
        typeof data.candidate !== "string" ||
        data.candidate.length > 4096 ||
        !Number.isInteger(data.sdpMLineIndex) ||
        Number(data.sdpMLineIndex) < 0 ||
        ++p.received > MAX_ICE
      )
        return;
      const candidate: RTCIceCandidateInit = {
        candidate: data.candidate,
        sdpMid: typeof data.sdpMid === "string" ? data.sdpMid.slice(0, 64) : null,
        sdpMLineIndex: Number(data.sdpMLineIndex),
      };
      work(p, async () => {
        if (p.ignore) return;
        if (!p.remoteSet) p.candidates.push(candidate);
        else
          await nativeBackend!.call({
            op: "ice",
            session: nativeSession,
            peer: p.view.memberUid,
            candidate,
          });
      });
    } else if (
      (raw.kind === "offer" || raw.kind === "answer") &&
      data.type === raw.kind &&
      typeof data.sdp === "string" &&
      data.sdp.length <= MAX_SDP &&
      data.sdp.match(/^m=/gm)?.length === 1 &&
      /^m=audio\s/m.test(data.sdp)
    ) {
      if (++p.descriptions > 16) return;
      work(p, async () => {
        const collision = data.type === "offer" && (p.making || p.signalingState !== "stable");
        p.ignore = me > p.view.memberUid && collision;
        if (p.ignore) return;
        if (collision) {
          await nativeBackend!.call({
            op: "remote_description",
            session: nativeSession,
            peer: p.view.memberUid,
            description: { type: "rollback" },
          });
          p.signalingState = "stable";
        }
        await nativeBackend!.call({
          op: "remote_description",
          session: nativeSession,
          peer: p.view.memberUid,
          description: { type: data.type as RTCSdpType, sdp: data.sdp as string },
        });
        if (!valid(g, p)) return;
        p.remoteSet = true;
        p.signalingState = data.type === "offer" ? "have-remote-offer" : "stable";
        for (const candidate of p.candidates.splice(0)) {
          await nativeBackend!.call({
            op: "ice",
            session: nativeSession,
            peer: p.view.memberUid,
            candidate,
          });
          if (!valid(g, p)) return;
        }
        if (data.type === "offer") {
          const answer = await nativeBackend!.call<RTCSessionDescriptionInit>({
            op: "local_description",
            session: nativeSession,
            peer: p.view.memberUid,
            type: "answer",
          });
          if (
            valid(g, p) &&
            answer.type === "answer" &&
            typeof answer.sdp === "string" &&
            answer.sdp.length <= MAX_SDP
          ) {
            p.signalingState = "stable";
            signal(p, "answer", answer);
          }
        }
      });
    }
  }
  function add(raw: Record<string, unknown>) {
    const uid = raw.member_uid;
    if (
      typeof uid !== "string" ||
      uid.length > 128 ||
      uid === me ||
      peers.has(uid) ||
      peers.size + failedPeers.size >= MAX_PEERS ||
      !credentials ||
      (!options.nativeVoice && !microphone)
    )
      return;
    if (options.nativeVoice) return addNative(raw, uid);
    const mic = microphone;
    if (!mic) return;
    const pc = d.rtc({ iceServers: credentials.ice_servers, iceTransportPolicy: "relay" });
    const audio = d.audio();
    // No remote track may autoplay before its selected output is confirmed.
    audio.autoplay = false;
    const volume = memberVolumes.get(uid) ?? 1;
    audio.volume = snapshot.volume * volume;
    const p: BrowserPeer = {
      kind: "browser",
      pc,
      audio,
      outputReady: false,
      route: 0,
      held: false,
      view: {
        memberUid: uid,
        displayName: String(raw.display_name ?? "").slice(0, 160),
        muted: raw.muted === true,
        speaking: false,
        stream: null,
        volume,
        link: "connecting",
      },
      making: false,
      ignore: false,
      answering: false,
      candidates: [],
      sent: 0,
      received: 0,
      descriptions: 0,
      statsPending: false,
      chain: Promise.resolve(),
    };
    peers.set(uid, p);
    const g = generation;
    for (const track of mic.getAudioTracks()) {
      const sender = pc.addTrack(track, mic);
      work(p, async () => {
        // Best effort: WebKit rejects adding encodings, and a refused cap must not drop the peer.
        try {
          const params = sender.getParameters();
          if (!params.encodings?.length) return;
          for (const encoding of params.encodings) encoding.maxBitrate = 32_000;
          await sender.setParameters(params);
        } catch {
          /* keep the default bitrate */
        }
      });
    }
    pc.onicecandidate = (event) => {
      if (valid(g, p) && event.candidate && p.sent++ < MAX_ICE)
        signal(p, "ice", event.candidate.toJSON());
    };
    pc.ontrack = (event) => {
      if (!valid(g, p) || event.track.kind !== "audio") return;
      const stream = event.streams[0] ?? d.stream([event.track]);
      p.view.stream = stream;
      audio.srcObject = stream;
      startPeer(p);
      emit();
    };
    let restarts = 0;
    pc.onnegotiationneeded = () => {
      // The higher UID sends the initial offer so a reload cannot cause early glare.
      if (me < uid && !pc.remoteDescription && restarts === 0) return;
      work(p, async () => {
        p.making = true;
        try {
          await pc.setLocalDescription();
          if (
            valid(g, p) &&
            pc.localDescription &&
            (pc.localDescription.sdp?.length ?? 0) <= MAX_SDP
          )
            signal(p, pc.localDescription.type, pc.localDescription.toJSON());
        } finally {
          p.making = false;
        }
      });
    };
    // A failed relay path is restarted on the same connection: restartIce() fires
    // negotiationneeded and perfect negotiation re-offers. Bounded per failure run.
    const recover = () => {
      clearPeerDeadline(p);
      if (!valid(g, p) || pc.connectionState === "connected") return;
      if (restarts >= MAX_ICE_RESTARTS || typeof pc.restartIce !== "function") return failPeer(p);
      restarts++;
      // Keep lifetime ICE/description limits: remote restarts use the same allowance.
      p.view.link = "reconnecting";
      p.view.speaking = false;
      p.deadline = later(recover, ICE_RETRY_MS);
      emit();
      try {
        pc.restartIce();
      } catch {
        failPeer(p);
      }
    };
    p.deadline = later(recover, ICE_CONNECT_MS);
    pc.onconnectionstatechange = () => {
      if (!valid(g, p)) return;
      if (pc.connectionState === "connected") {
        clearPeerDeadline(p);
        restarts = 0;
        rebuilds.delete(uid);
        p.view.link = undefined;
        emit();
      } else if (pc.connectionState === "failed" && restarts === 0) {
        recover();
      } else if (pc.connectionState === "disconnected" && p.deadline === undefined) {
        p.view.link = "reconnecting";
        p.view.speaking = false;
        p.deadline = later(recover, ICE_CONNECT_MS);
        emit();
      }
    };
    emit();
  }
  function relay(raw: Record<string, unknown>) {
    const from = String(raw.from);
    // The teammate rebuilt its side first: answer now rather than at our backoff.
    if (!peers.has(from) && raw.kind === "offer") rebuild(from);
    const p = peers.get(from);
    if (!p) return;
    if (p.kind === "native") return relayNative(p, raw);
    const data = raw.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    const g = generation;
    if (raw.kind === "ice") {
      if (
        typeof data.candidate !== "string" ||
        data.candidate.length > 4096 ||
        ++p.received > MAX_ICE
      )
        return;
      const candidate: RTCIceCandidateInit = {
        candidate: data.candidate,
        sdpMid: typeof data.sdpMid === "string" ? data.sdpMid.slice(0, 64) : null,
        sdpMLineIndex: Number.isInteger(data.sdpMLineIndex) ? Number(data.sdpMLineIndex) : null,
      };
      work(p, async () => {
        if (p.ignore) return;
        if (!p.pc.remoteDescription) p.candidates.push(candidate);
        else await p.pc.addIceCandidate(candidate);
      });
    } else if (
      (raw.kind === "offer" || raw.kind === "answer") &&
      data.type === raw.kind &&
      typeof data.sdp === "string" &&
      data.sdp.length <= MAX_SDP &&
      data.sdp.match(/^m=/gm)?.length === 1 &&
      /^m=audio\s/m.test(data.sdp)
    ) {
      // Bound queued descriptions too: an untrusted teammate cannot grow the promise chain.
      if (++p.descriptions > 16) return;
      work(p, async () => {
        const collision =
          data.type === "offer" && (p.making || (p.pc.signalingState !== "stable" && !p.answering));
        p.ignore = me > p.view.memberUid && collision;
        if (p.ignore) return;
        p.answering = data.type === "answer";
        try {
          await p.pc.setRemoteDescription({
            type: data.type as RTCSdpType,
            sdp: data.sdp as string,
          });
        } finally {
          p.answering = false;
        }
        if (!valid(g, p)) return;
        for (const candidate of p.candidates.splice(0)) {
          await p.pc.addIceCandidate(candidate);
          if (!valid(g, p)) return;
        }
        if (data.type === "offer") {
          await p.pc.setLocalDescription();
          if (valid(g, p) && p.pc.localDescription)
            signal(p, "answer", p.pc.localDescription.toJSON());
        }
      });
    }
  }
  function applyCredentials(value: TeamVoiceCredentials) {
    if (
      !Array.isArray(value.ice_servers) ||
      value.ice_servers.length > 8 ||
      !value.ice_servers.some(
        (s) =>
          s.username &&
          s.credential &&
          (Array.isArray(s.urls) ? s.urls : [s.urls]).some(
            (u) => typeof u === "string" && /^turns?:/.test(u)
          )
      ) ||
      !Number.isFinite(value.expires_at) ||
      value.expires_at * 1000 <= d.now()
    )
      throw new Error("Team voice requires an available TURN relay.");
    credentials = value;
    for (const p of peers.values()) {
      if (p.kind === "browser")
        p.pc.setConfiguration({ iceServers: value.ice_servers, iceTransportPolicy: "relay" });
      else if (nativeSession)
        work(p, () =>
          nativeBackend!.call({
            op: "configure",
            session: nativeSession,
            peer: p.view.memberUid,
            ice_servers: nativeTurnServers(value.ice_servers),
            expires_at: value.expires_at,
          })
        );
    }
    const g = generation;
    const deadline = value.expires_at * 1000;
    let capped = false,
      renewing = false;
    // Judged against the wall clock on a short local check, not one long timer:
    // timers stop while a Mac sleeps, so a 4 h timer fired after the credentials
    // had expired and later teammates could not reach the relay.
    function check() {
      if (credentials !== value) return;
      const now = d.now();
      if (now >= deadline) {
        if (!capped) return finish("unavailable", "Voice relay credentials expired.");
        // The round is ending: give the server's closed/4410 a moment, then end as closed.
        later(() => {
          if (credentials === value) finish("closed");
        }, 5_000);
        return;
      }
      if (!renewing && !capped && now >= deadline - 60_000) {
        renewing = true;
        void (async () => {
          try {
            const next = options.refreshCredentials
              ? await options.refreshCredentials()
              : await fetchCredentials();
            if (!valid(g)) return;
            if (next.expires_at < value.expires_at) throw new Error("Voice credentials expired.");
            if (next.expires_at > value.expires_at) applyCredentials(next);
            // Same expiry: the server capped it at the end of the round.
            else capped = true;
          } catch {
            if (valid(g)) finish("unavailable", "Voice relay credentials could not be renewed.");
          } finally {
            renewing = false;
          }
        })();
      }
      const next = now < deadline - 60_000 ? deadline - 60_000 : deadline;
      later(check, Math.max(1000, Math.min(15_000, next - now)));
    }
    check();
  }
  async function credentialsResponse() {
    const token = (await options.getToken?.()) ?? options.token ?? "";
    return d.fetch(
      `${options.apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(options.contestUid)}/team/voice/credentials`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
  }
  async function fetchCredentials() {
    const response = await credentialsResponse();
    if (!response.ok) throw new Error("Voice credentials unavailable.");
    return (await response.json()) as TeamVoiceCredentials;
  }
  /**
   * The server refuses a join before the WebSocket handshake, so the browser
   * sees 1006, the same as a network drop. The credentials endpoint runs the
   * same checks over HTTP: an HTTP refusal means a denial, while a network
   * failure, 429 or 5xx stays an ordinary drop.
   */
  async function refusal(): Promise<string | null> {
    try {
      const response = await credentialsResponse();
      const { status } = response;
      if (status === 401) {
        const body = await response.json().catch(() => null);
        return signInFailureMessage(body?.detail);
      }
      if (status === 403 || status === 404 || status === 409 || status === 410)
        return "Team voice is not available to you.";
    } catch {
      /* unreachable: retry as usual */
    }
    return null;
  }
  function heartbeat() {
    // Ping first, then judge that ping on its own deadline: a throttled (App Nap,
    // hidden window) timer only delays a ping and is never read as a missed pong.
    later(() => {
      const seen = pongs;
      send({ type: "ping" });
      later(() => {
        if (pongs === seen) disconnected();
      }, 20_000);
      heartbeat();
    }, 25_000);
  }
  function levels() {
    later(() => {
      const g = generation;
      for (const p of peers.values()) {
        if (p.statsPending) continue;
        p.statsPending = true;
        const reading =
          p.kind === "native"
            ? nativeBackend!.stats(p.view.memberUid).then((level) => level != null && level > 0.02)
            : p.pc.getStats().then((stats) => {
                let speaking = false;
                stats.forEach((report) => {
                  if (
                    report.type === "inbound-rtp" &&
                    report.kind === "audio" &&
                    report.audioLevel > 0.02
                  )
                    speaking = true;
                });
                return speaking;
              });
        void reading
          .then((speaking) => {
            if (!valid(g, p)) return;
            if (p.view.speaking !== speaking) {
              p.view.speaking = speaking;
              emit();
            }
          })
          .catch(() => {})
          .finally(() => {
            p.statsPending = false;
          });
      }
      levels();
    }, 1000);
  }
  async function connect(restoreNativeMic = false) {
    const g = generation;
    try {
      const token = (await options.getToken?.()) ?? options.token ?? "";
      if (!valid(g)) return;
      if (options.nativeVoice) {
        const backend = options.nativeVoice();
        nativeBackend = backend;
        const session = await backend.start((event) => handleNativeEvent(g, event));
        if (!valid(g) || nativeBackend !== backend) {
          backend.stop();
          return;
        }
        nativeSession = session;
        if (pendingNativeEnd?.session === session) {
          handleNativeEvent(g, pendingNativeEnd);
          return;
        }
        pendingNativeEnd = null;
        if (restoreNativeMic) await backend.call({ op: "mute", session, muted: false });
        if (!valid(g) || nativeBackend !== backend) return;
        emit({ muted: !restoreNativeMic, mutePending: false });
      } else {
        if (microphone?.getAudioTracks().some((t) => t.readyState === "ended")) releaseMicrophone();
        if (!microphone) {
          // Long enough for a first-run macOS microphone prompt to be read and answered.
          later(() => {
            if (!microphone) finish("unavailable", "Microphone request timed out.");
          }, 60_000);
          let owned: MediaStream;
          try {
            owned = await options.acquireMicrophone!(snapshot.inputDevice || undefined);
          } catch (error) {
            if (valid(g) && microphone) {
              owned = microphone;
            } else {
              const name = error instanceof Error ? error.name : "";
              if (valid(g))
                finish(
                  "unavailable",
                  name === "NotAllowedError" || name === "PermissionDeniedError"
                    ? "Microphone access was denied."
                    : name === "NotFoundError" || name === "DevicesNotFoundError"
                      ? "No microphone was found."
                      : "Microphone could not be opened."
                );
              return;
            }
          }
          if (!valid(g)) {
            owned.getTracks().forEach((t) => t.stop());
            return;
          }
          // A selected input may finish while initial capture is pending.
          // Keep that newer stream and release only this late default capture.
          if (microphone) {
            if (owned !== microphone) owned.getTracks().forEach((t) => t.stop());
          } else {
            microphone = owned;
            if (!owned.getAudioTracks().length) {
              finish("unavailable", "No microphone was found.");
              return;
            }
            owned.getTracks().forEach((t) => {
              if (t.kind !== "audio") t.stop();
            });
            try {
              inputMeter = d.inputMeter(owned);
            } catch {
              inputMeter = null;
            }
          }
        }
        for (const t of microphone.getAudioTracks()) {
          t.enabled = !snapshot.muted;
          t.onended = () => {
            if (valid(g)) finish("unavailable", "Microphone disconnected.");
          };
        }
        function sampleInput() {
          if (!valid(g)) return;
          noteInputLevel(inputMeter?.read() ?? null);
          later(sampleInput, 250);
        }
        if (inputMeter) sampleInput();
      }
      const url = new URL(
        `${options.apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(options.contestUid)}/team/voice`
      );
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("token", token);
      const ws = d.socket(url.toString());
      socket = ws;
      // The server sends {type:"error"} before closing a rate violation with 1000.
      let serverError = false;
      const closed = (code: number, reason = "") => {
        if (!valid(g)) return;
        // Only 4410 means the round is over; the other application codes stay retryable.
        if (code === 4411) finish("replaced");
        else if (code === 4410) finish("closed");
        else if (code === 4401) finish("unavailable", reason || signInFailureMessage());
        else if (code === 4403) finish("unavailable", "Team voice is not available to you.");
        else if (code === 4429) disconnected(10_000);
        else if (code >= 4400 && code < 4500)
          finish("unavailable", "Team voice relay is unavailable.");
        else if (!welcomed && ++unwelcomed >= 2)
          void refusal().then((reason) => {
            if (!valid(g)) return;
            if (reason) finish("unavailable", reason);
            else disconnected();
          });
        else disconnected(serverError ? 10_000 : 0);
      };
      // No onerror handler: browsers follow error with close, and only close carries the code.
      ws.onclose = (event) => closed(event.code, event.reason);
      later(() => {
        // A runtime that reports a refused handshake only as an error still lands here.
        if (welcomed) return;
        if (ws.readyState === 3) closed(1006);
        else disconnected();
      }, 15_000);
      ws.onmessage = (event) => {
        if (!valid(g) || typeof event.data !== "string" || event.data.length > 65_536) return;
        try {
          const raw = JSON.parse(event.data);
          if (!raw || typeof raw !== "object") return;
          if (raw.type === "replaced" || raw.type === "closed")
            return finish(raw.type === "replaced" ? "replaced" : "closed");
          if (raw.type === "welcome" && !welcomed) {
            if (typeof raw.me !== "string" || !Array.isArray(raw.peers))
              throw new Error("Invalid voice welcome.");
            applyCredentials(raw);
            me = raw.me;
            welcomed = true;
            unwelcomed = 0;
            muteSent = snapshot.muted;
            send({ type: snapshot.muted ? "mute" : "unmute" });
            for (const p of raw.peers.slice(0, MAX_PEERS)) add(p);
            emit({ status: "connected", error: null });
            heartbeat();
            levels();
          } else if (welcomed) {
            if (raw.type === "pong") pongs++;
            else if (raw.type === "error") serverError = true;
            else if (raw.type === "peer-joined") {
              forget(raw.member_uid);
              add(raw);
            } else if (raw.type === "peer-left") {
              forget(raw.member_uid);
              emit();
            } else if (raw.type === "peer-muted" || raw.type === "peer-unmuted") {
              const p = peers.get(raw.member_uid);
              if (p) {
                p.view.muted = raw.type === "peer-muted";
                emit();
              }
            } else if (raw.type === "signal") relay(raw);
          }
        } catch {
          finish("unavailable", "Team voice relay is unavailable.");
        }
      };
    } catch {
      if (valid(g)) finish("unavailable", "Voice connection could not be started.");
    }
  }
  /** Send a peer's volume to the helper, newest value only, one call at a time.
   *
   *  Dragging a slider produces a call per frame. Sent unthrottled they queue
   *  behind each other and arrive out of order, and the ones that lose the
   *  race fail. A volume is a single current value, so an older one that has
   *  not gone yet is simply replaced.
   *
   *  A failure here used to remove the peer, which is why a teammate could
   *  vanish from a call while someone adjusted their volume. Volume says
   *  nothing about whether media is flowing: a refused call leaves the peer
   *  where it was, and the next change supersedes it.
   */
  function applyNativeVolume(peer: NativePeer, volume: number) {
    peer.volumeWanted = volume;
    if (peer.volumeBusy) return;
    peer.volumeBusy = true;
    const g = generation;
    const uid = peer.view.memberUid;
    const session = nativeSession;
    const current = () => valid(g, peer) && nativeSession === session;
    const send = (): void => {
      const next = peer.volumeWanted;
      peer.volumeWanted = undefined;
      // The pending value lives on the peer: a replaced peer or an ended
      // helper session drops it, and a call the old helper never answered
      // cannot hold back the peer that took its place.
      if (next === undefined || !current() || !nativeBackend || !session) {
        peer.volumeBusy = false;
        if (current()) emit();
        return;
      }
      emit();
      void nativeBackend
        .call({ op: "volume", session, peer: uid, volume: next })
        .then(
          () => {
            if (!current()) return;
            peer.volumeAcknowledged = next;
            peer.volumeRefused = false;
          },
          () => {
            if (!current()) return;
            // The peer stays connected. A newer change carries the value that
            // matters; failing that, the next connect sends the level again.
            peer.volumeRefused = true;
          }
        )
        .finally(send);
    };
    send();
  }

  /** Point one element at a device. Calls on an element run in order; each
   *  one gives up after OUTPUT_SWITCH_MS. One that answers after it was given
   *  up on is not trusted: if the element is meant to be elsewhere by then, it
   *  is put back once. */
  function setPeerSink(peer: BrowserPeer, device: string): Promise<void> {
    peer.sinkWanted = device;
    const audio = peer.audio;
    if (!audio.setSinkId)
      return device
        ? Promise.reject(new Error("Output selection is unavailable."))
        : Promise.resolve();
    const g = generation;
    const start = () =>
      new Promise<void>((resolve, reject) => {
        let late = false;
        const giveUp = (reason: string) => {
          late = true;
          reject(new Error(reason));
        };
        const timer = d.timeout(() => {
          outputTimers.delete(timer);
          giveUp("Output selection timed out.");
        }, OUTPUT_SWITCH_MS);
        outputTimers.set(timer, () => giveUp("Output selection stopped."));
        const done = () => {
          d.clearTimeout(timer);
          outputTimers.delete(timer);
        };
        audio.setSinkId!(device).then(
          () => {
            if (!late) {
              done();
              return resolve();
            }
            const wanted = peer.sinkWanted;
            if (valid(g, peer) && wanted !== undefined && wanted !== device)
              void setPeerSink(peer, wanted).catch(() => {
                if (!valid(g, peer)) return;
                peer.outputReady = false;
                peer.routeFailed = true;
                peer.audio.pause();
                emit();
              });
          },
          (failure) => {
            if (late) return;
            done();
            reject(failure);
          }
        );
      });
    // An idle element is switched at once; a busy one after its last call settles.
    // A call queued behind one that Leave gave up never starts on the removed element.
    const run = peer.sinkTail
      ? peer.sinkTail.then(() =>
          valid(g, peer) ? start() : Promise.reject(new Error("Output selection stopped."))
        )
      : start();
    const tail = run.catch(() => {});
    peer.sinkTail = tail;
    void tail.then(() => {
      if (peer.sinkTail === tail) peer.sinkTail = undefined;
    });
    return run;
  }
  async function changeOutput(outputDevice: string, epoch: number, tx: { detached: boolean }) {
    const id = outputStarted;
    const targets = [...peers.values()]
      .filter((p): p is BrowserPeer => p.kind === "browser")
      .map((peer) => ({ peer, sink: peer.audio.sinkId ?? "", ready: peer.outputReady }));
    for (const { peer } of targets) {
      peer.audio.pause();
      peer.outputReady = false;
      peer.held = true;
      peer.route++;
    }
    const results = await Promise.allSettled(
      targets.map(({ peer }) => setPeerSink(peer, outputDevice))
    );
    // Leaving or ending voice discards late results.
    if (!active || epoch !== outputEpoch) return;
    const isCurrent = (peer: BrowserPeer) => peers.get(peer.view.memberUid) === peer;
    // A switch the reconnect let go of lands only if nothing newer started,
    // and only on evidence: a device that answered no peer at all is not kept.
    if (tx.detached && id !== outputStarted) return;
    if (
      targets.length &&
      !results.some((result) => result.status === "fulfilled") &&
      !targets.some(({ peer }) => isCurrent(peer))
    )
      return;
    if (
      results.some(
        (result, index) => result.status === "rejected" && isCurrent(targets[index].peer)
      )
    ) {
      const restored = await Promise.allSettled(
        targets.map(async ({ peer, sink, ready }, index) => {
          if (epoch !== outputEpoch || !isCurrent(peer)) return;
          // A peer whose switch was refused or timed out is still on its old device.
          if (results[index].status === "fulfilled") await setPeerSink(peer, sink);
          else peer.sinkWanted = sink;
          peer.outputReady = ready;
        })
      );
      // The rollback can outlast a reconnect and a newer choice that landed:
      // a stale transaction writes no error over it and is simply superseded.
      if (tx.detached && id !== outputStarted) return;
      const stranded = targets.filter(
        ({ peer }, index) => restored[index].status === "rejected" && isCurrent(peer)
      );
      for (const { peer } of targets) peer.held = false;
      if (active && epoch === outputEpoch) {
        // A teammate that could not be put back stays paused, alone, until
        // Retry audio output routes it; the rest play on the confirmed output.
        for (const { peer } of stranded) {
          peer.outputReady = false;
          peer.routeFailed = true;
        }
        // A teammate that was still being routed when the switch began goes
        // on to the output that is still confirmed.
        for (const { peer, ready } of targets)
          if (!ready && !peer.routeFailed && isCurrent(peer) && peer.view.stream)
            void routePeer(peer).catch(() => {});
        outputError = OUTPUT_CHANGE_FAILED;
        emit();
      }
      throw new Error(stranded.length ? OUTPUT_PAUSED : OUTPUT_CHANGE_FAILED);
    }
    // A reconnect rebuilds peers; the choice is kept for them.
    for (const { peer } of targets) {
      peer.held = false;
      if (isCurrent(peer)) {
        peer.outputReady = true;
        peer.routeFailed = false;
      }
    }
    outputError = null;
    emit({ outputDevice });
    // Teammates who joined during the switch were routed to the old device.
    const moved = new Set(targets.map(({ peer }) => peer));
    for (const peer of peers.values())
      if (peer.kind === "browser" && !moved.has(peer) && peer.view.stream)
        void routePeer(peer).catch(() => {});
  }
  /** Route one teammate to the confirmed output and start it, touching no one
   *  else. The confirmed output is snapshot.outputDevice, which only a switch
   *  that landed changes: what the selector shows is where joiners go. */
  function routePeer(peer: BrowserPeer): Promise<void> {
    const token = ++peer.route;
    const device = snapshot.outputDevice;
    const g = generation;
    const epoch = outputEpoch;
    const current = () => valid(g, peer) && epoch === outputEpoch && peer.route === token;
    return setPeerSink(peer, device).then(
      () => {
        if (!current()) return;
        peer.routeFailed = false;
        peer.outputReady = true;
        emit();
        return playPeer(peer, epoch);
      },
      () => {
        if (!current()) return;
        peer.outputReady = false;
        peer.routeFailed = true;
        peer.audio.pause();
        emit();
        throw new Error(OUTPUT_PAUSED);
      }
    );
  }
  /** Retry audio output on one teammate. Clicks while its route is pending
   *  reuse it: each click queuing its own call on a hung element held the next
   *  switch for one timeout per click. */
  function retryRoute(peer: BrowserPeer): Promise<void> {
    const pending = peer.retryRoute;
    if (pending && pending.route === peer.route) return pending.run;
    const run = routePeer(peer);
    const entry = { route: peer.route, run };
    peer.retryRoute = entry;
    const clear = () => {
      if (peer.retryRoute === entry) peer.retryRoute = undefined;
    };
    run.then(clear, clear);
    return run;
  }
  /** A new remote track: play it where this element is already routed, or route it alone. */
  function startPeer(peer: BrowserPeer) {
    // A user's switch is moving this element; it plays when that settles.
    if (peer.held) return;
    if (peer.outputReady && peer.sinkWanted === snapshot.outputDevice)
      void playPeer(peer, outputEpoch).catch(() => {});
    else void routePeer(peer).catch(() => {});
  }
  async function playPeer(peer: BrowserPeer, epoch: number) {
    if (!peer.outputReady || !peer.view.stream) return;
    if (peer.playPending) {
      peer.playAgain = true;
      return;
    }
    const g = generation;
    const pick = outputPick;
    let refused = false;
    peer.playPending = (async () => {
      try {
        await peer.audio.play();
      } catch {
        refused = true;
      }
    })();
    await peer.playPending;
    peer.playPending = undefined;
    const current = valid(g, peer) && epoch === outputEpoch;
    if (current && pick === outputPick) {
      peer.playbackRefused = refused;
      emit();
    }
    if (peer.playAgain) {
      peer.playAgain = false;
      if (current && !outputBusy && !outputQueued) void playPeer(peer, epoch).catch(() => {});
    }
    if (current && pick === outputPick && refused)
      throw new Error("Allow audio playback to hear your team.");
  }
  async function playRouted(epoch: number) {
    await Promise.all(
      [...peers.values()].map((peer) =>
        peer.kind === "browser" ? playPeer(peer, epoch) : undefined
      )
    );
  }
  function queueOutput(device: string): Promise<void> {
    if (!active) return Promise.resolve();
    outputPick++;
    for (const peer of peers.values()) if (peer.kind === "browser") peer.audio.pause();
    return new Promise<void>((resolve, reject) => {
      // At most one live transaction and one newest waiting choice.
      outputQueued?.resolve();
      outputQueued = { device, resolve, reject };
      drainOutput();
    });
  }
  function drainOutput() {
    if (outputBusy || !outputQueued) return;
    const choice = outputQueued;
    outputQueued = null;
    outputBusy = true;
    outputStarted++;
    const tx = { detached: false };
    outputHeld = tx;
    const epoch = outputEpoch;
    const settle = (failure?: Error) => {
      if (epoch !== outputEpoch) {
        choice.resolve();
        return;
      }
      if (!tx.detached) {
        outputBusy = false;
        outputHeld = null;
      }
      if (outputQueued) {
        if (failure) choice.reject(failure);
        else choice.resolve();
        drainOutput();
      } else if (failure) {
        choice.reject(failure);
        void playRouted(epoch).catch(() => {});
      } else {
        // The route is applied: the choice succeeded. A refused play() is
        // reported by the snapshot and its Retry audio playback button.
        choice.resolve();
        void playRouted(epoch).catch(() => {});
      }
    };
    void changeOutput(choice.device, epoch, tx).then(() => settle(), settle);
  }

  return {
    async start() {
      if (active || snapshot.status === "replaced" || snapshot.status === "closed") return;
      active = true;
      generation++;
      retries = unwelcomed = 0;
      emit({ status: "connecting", error: null });
      await connect();
    },
    stop() {
      send({ type: "leave" });
      active = false;
      generation++;
      cleanup();
      emit({ status: "idle", error: null });
    },
    setMuted(muted) {
      inputMeter?.resume();
      if (options.nativeVoice) {
        if (!nativeBackend || !nativeSession || snapshot.mutePending || snapshot.muted === muted)
          return;
        const g = generation;
        const session = nativeSession;
        const backend = nativeBackend;
        emit({ mutePending: true });
        void backend.call({ op: "mute", session, muted }).then(
          () => {
            if (!valid(g) || nativeSession !== session) return;
            microphoneError = null;
            emit({ muted, mutePending: false });
            announceMute();
          },
          () => {
            if (!valid(g) || nativeSession !== session) return;
            microphoneError = "Native microphone could not be changed.";
            emit({ mutePending: false });
          }
        );
        return;
      }
      microphone?.getAudioTracks().forEach((t) => {
        t.enabled = !muted;
      });
      emit({ muted });
      announceMute();
    },
    setVolume(volume, uid) {
      const safe = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
      if (uid) {
        const p = peers.get(uid),
          failed = failedPeers.get(uid);
        if (p || failed) {
          // Only a teammate who is here has a row to remember, so the map
          // stays as small as the team.
          memberVolumes.delete(uid);
          if (safe !== 1) memberVolumes.set(uid, safe);
          if (memberVolumes.size > 16)
            memberVolumes.delete(memberVolumes.keys().next().value as string);
        }
        if (p) p.view.volume = safe;
        // Snapshots share the failed row, so it is replaced, never mutated.
        if (failed) failedPeers.set(uid, { ...failed, volume: safe });
      } else snapshot = { ...snapshot, volume: safe };
      // A teammate's slider changes that teammate only; the master changes all.
      for (const p of uid ? [peers.get(uid)] : peers.values()) {
        if (!p) continue;
        const output = snapshot.volume * p.view.volume;
        if (p.kind === "browser") p.audio.volume = output;
        else {
          p.volumeTouched = true;
          if (nativeSession) applyNativeVolume(p, output);
        }
      }
      emit();
    },
    setMemberVolume(uid, volume) {
      this.setVolume(volume, uid);
    },
    resumeInputMeter() {
      inputMeter?.resume();
    },
    async retryPlayback() {
      inputMeter?.resume();
      if (options.nativeVoice) return;
      // Start what is routed; route alone, to the confirmed output, what is not.
      // A teammate a user's switch is moving is left to that switch.
      const epoch = outputEpoch;
      const results = await Promise.allSettled(
        [...peers.values()].map((peer) => {
          if (peer.kind !== "browser" || peer.held) return undefined;
          if (peer.outputReady) return playPeer(peer, epoch);
          // A paused teammate is routed even before its media arrives, so the
          // advice clears once its output answers.
          return peer.view.stream || peer.routeFailed ? retryRoute(peer) : undefined;
        })
      );
      // An output that still does not respond is the cause to report; a
      // refused play() alone is a playback problem.
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );
      if (failures.length)
        throw (
          failures.find(
            (failure) => failure instanceof Error && failure.message === OUTPUT_PAUSED
          ) ?? failures[0]
        );
    },
    /** Swap the microphone on a live call without dropping it.
     *
     *  The new track replaces the old one on every sender, so peers keep their
     *  connection and nobody rejoins. If the device cannot be opened the old
     *  microphone is still the one in use, so the session stays up and only
     *  the error is reported.
     */
    setInputDevice(inputDevice) {
      if (options.nativeVoice)
        return Promise.reject(new Error("Use the system microphone setting."));
      const pick = ++micPick;
      const epoch = micEpoch;
      const run = micSwaps.then(() => swapMicrophone(inputDevice, pick, epoch));
      micSwaps = run.catch(() => {});
      return run;
    },
    setOutputDevice(device) {
      if (options.nativeVoice)
        return Promise.reject(new Error("Use the system audio output setting."));
      return queueOutput(device);
    },
    watchInputLevel() {
      levelWatchers++;
      emit();
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        levelWatchers--;
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
  };
}
