/** Minimal published-team projection: GET /team owns the voice window. */
export type VoiceTeam = {
  team: { uid: string; name: string };
  members: { member_uid?: string; display_name: string; is_me: boolean }[];
  phase: { voice_open: boolean; name: string };
};
export type TeamVoiceRead =
  | { kind: "team"; team: VoiceTeam; etag: string | null }
  | { kind: "unchanged" }
  | { kind: "solo" }
  | { kind: "unpublished" };

export class TeamVoiceApiError extends Error {
  status: number;
  constructor(status: number) {
    super(`Team voice status unavailable (${status})`);
    this.status = status;
  }
}

export async function readVoiceTeam(
  apiBase: string,
  contestUid: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  etag?: string | null,
  request: typeof fetch = fetch
): Promise<TeamVoiceRead> {
  const response = await request(
    `${apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(contestUid)}/team`,
    {
      headers: { ...headers, ...(etag ? { "If-None-Match": etag } : {}) },
      signal,
      cache: "no-store",
    }
  );
  if (response.status === 304) return { kind: "unchanged" };
  if (response.status === 404) {
    const body = await response.json().catch(() => null);
    // Both are currently 404. Never mistake an unpublished team for a solo contest.
    if (body?.detail === "this contest is not a team round") return { kind: "solo" };
    if (body?.detail === "teams have not been published yet") return { kind: "unpublished" };
  }
  if (!response.ok) throw new TeamVoiceApiError(response.status);
  const team = (await response.json()) as VoiceTeam;
  if (
    typeof team?.phase?.voice_open !== "boolean" ||
    !Array.isArray(team.members) ||
    !team.team?.uid
  )
    throw new Error("Team voice status unavailable");
  return { kind: "team", team, etag: response.headers.get("ETag") };
}

export function voicePollDelay(hidden: boolean, random = Math.random): number {
  return hidden ? 15_000 : 3_000 + Math.floor(Math.max(0, Math.min(1, random())) * 2_000);
}

/** Completion-scheduled polling: no overlapping requests, one deadline per request. */
export function pollVoiceTeam(options: {
  read: (signal: AbortSignal, etag: string | null) => Promise<TeamVoiceRead>;
  onRead: (result: TeamVoiceRead) => void;
  onError: (error: unknown) => void;
  hidden: () => boolean;
  random?: () => number;
}) {
  let stopped = false;
  let etag: string | null = null;
  // A CORS preflight that rejects If-None-Match fails as a TypeError. Retry
  // once unconditionally and stop sending it for this poller's life.
  let conditional = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  async function tick() {
    pending = new AbortController();
    const deadline = setTimeout(() => pending?.abort(), 8_000);
    let terminal = false;
    try {
      const signal = pending.signal;
      let result: TeamVoiceRead;
      try {
        result = await options.read(signal, conditional ? etag : null);
      } catch (error) {
        if (!(error instanceof TypeError) || !conditional || !etag || signal.aborted) throw error;
        conditional = false;
        result = await options.read(signal, null);
      }
      if (stopped) return;
      if (result.kind === "team") etag = result.etag;
      terminal = result.kind === "solo";
      options.onRead(result);
    } catch (error) {
      etag = null;
      terminal =
        error instanceof TeamVoiceApiError && (error.status === 401 || error.status === 403);
      if (!stopped) options.onError(error);
    } finally {
      clearTimeout(deadline);
      pending = undefined;
      if (!stopped && !terminal)
        timer = setTimeout(tick, voicePollDelay(options.hidden(), options.random));
    }
  }
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    pending?.abort();
  };
}

/**
 * macOS app only: wait for the native TCC answer before WKWebView opens audio,
 * as setup does; capture while the system prompt is open fails. Denied or
 * unanswered becomes NotAllowedError so voice shows the permission advice.
 */
async function requestMacMicrophonePermission(): Promise<void> {
  const native = typeof window === "undefined" ? undefined : window.__TAURI__;
  if (!native || navigator.platform !== "MacIntel") return;
  try {
    await native.core.invoke("request_macos_microphone_permission");
  } catch {
    throw Object.assign(new Error("Microphone access was not granted."), {
      name: "NotAllowedError",
    });
  }
}

/**
 * Whether team voice may open a named microphone (not the system default).
 *
 * False on macOS for now. WKWebView captures through one shared CoreAudio unit
 * and has historically allowed one microphone device at a time, so opening a
 * second device for voice could mute or retarget the proctoring microphone.
 * Lift this gate only after a real Mac shows, mid-contest, that picking a
 * non-default voice microphone leaves the proctoring audio track `live`,
 * unmuted and still delivering a level.
 */
export function namedVoiceInputSupported(
  platform = typeof navigator === "undefined" ? "" : navigator.platform
): boolean {
  return platform !== "MacIntel";
}

/** Clone shared proctoring audio; release of the returned stream cannot stop it.
 *
 * `deviceId` names a microphone the candidate picked. The shared proctoring
 * clone is whatever the system calls default, so a named device never reuses
 * it -- otherwise choosing a headset would silently keep the built-in mic.
 * Where named input is gated off (macOS), the request falls back to the default.
 */
export async function acquireVoiceMicrophone(
  shared: MediaStream | null,
  requestPermission: () => Promise<void> = requestMacMicrophonePermission,
  requestedDeviceId?: string
): Promise<MediaStream> {
  const deviceId = namedVoiceInputSupported() ? requestedDeviceId : undefined;
  if (!deviceId) {
    const track = shared?.getAudioTracks().find((item) => item.readyState === "live");
    if (track) return new MediaStream([track.clone()]);
  }
  await requestPermission();
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      // `exact`: silently falling back to another microphone would make the
      // control a lie. An unplugged device fails, and the caller keeps the old one.
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    },
    video: false,
  });
}

export async function readVoiceCredentials(
  apiBase: string,
  contestUid: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  request: typeof fetch = fetch
): Promise<{ ice_servers: RTCIceServer[]; expires_at: number; ttl_seconds?: number }> {
  const response = await request(
    `${apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(contestUid)}/team/voice/credentials`,
    { headers, signal, cache: "no-store" }
  );
  if (!response.ok) throw new Error("Voice relay credentials unavailable");
  return response.json();
}

export function resumeVoiceAfterPollFailure(
  previous: boolean,
  status: string | undefined,
  error: unknown
): boolean {
  if (error instanceof TeamVoiceApiError && (error.status === 401 || error.status === 403))
    return false;
  return previous || status === "connected" || status === "connecting" || status === "reconnecting";
}

export type VoiceProjectionDecision = "keep" | "open" | "close";

/**
 * Decides what the voice effect does for a team projection. A transient poll
 * error that still has the last good board must not touch a running session;
 * a terminal 401/403 clears the board and therefore closes.
 */
export function voiceProjectionDecision(input: {
  enabled: boolean;
  status: string;
  hasBoard: boolean;
  voiceOpen: boolean;
}): VoiceProjectionDecision {
  if (!input.enabled) return "close";
  if (input.status === "error" && input.hasBoard) return "keep";
  return input.status === "team" && input.voiceOpen ? "open" : "close";
}
