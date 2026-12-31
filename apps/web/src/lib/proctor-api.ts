import { clearSetupHandoff } from "../app/session/onboarding/setup-handoff.ts";
import { clearSetupAttempt } from "../app/session/onboarding/setup-authorization.ts";
/**
 * The proctor's client for ams-api.
 *
 * Two things this module exists to enforce.
 *
 * **The server owns the clock.** Every session response carries `server_time`.
 * A proctored exam whose remaining time is computed from `Date.now()` can be
 * extended by changing the system clock, which a candidate can do. We record
 * the offset between server and local time on every response and expose
 * `serverNow()`, and the countdown must be driven from that.
 *
 * **The token is not the internal secret.** This app runs on a machine the
 * candidate controls, so it holds only a participant bearer token: signed by
 * the server, scoped to one user, and useless for staff endpoints.
 */

import { resolveApiBase } from "./api-base.ts";
import { jitteredDelayMs, retryAfterSeconds } from "./retry-jitter.ts";
import { STORAGE_KEYS } from "../constants/storage-keys.ts";
import type { LockdownConfig } from "@ams/api-client";

const API = resolveApiBase();

/** Sent on every call. The server refuses builds older than its minimum with
 * a 426 naming the download, so a candidate on a stale installer gets a
 * sentence telling them what to do rather than a login that fails silently. */
export const CLIENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "2.0.0";

// Long enough for a slow network at an exam centre; short enough that a dead
// connection surfaces rather than hanging the UI.
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Entry is allowed to be slow. It must not be allowed to look broken.
 *
 * Opening a session is the one request that queues behind everybody else:
 * a thousand candidates pressing Enter at the same second were measured at
 * 11s on average and 27s at the worst, because every sync route holds a
 * pooled connection for its whole request. At the 20s default the client
 * aborted first and showed "Unable to load contest. Check connection and
 * retry." -- a connection error for a server that was working and about to
 * answer. The candidate then retried, which added load to the queue that
 * was already the problem.
 *
 * Sized above the measured worst case with room to spare. The waiting is
 * made honest in the UI rather than hidden: see the boot screen's phases.
 */
export const ENTRY_TIMEOUT_MS = 75_000;

export class ProctorApiError extends Error {
  // Declared and assigned rather than written as constructor parameter
  // properties. Node's `--experimental-strip-types`, which is how this
  // repo's tests run, rejects parameter properties outright, so using them
  // here made every module that imports this one impossible to test. That is
  // how `candidate-auth` came to have a passing suite for a token key nothing
  // wrote. Same trap documented in `violation-queue-core.ts`.
  readonly status: number;
  readonly code: string;
  readonly detail: Record<string, unknown> | null;

  constructor(
    message: string,
    status: number,
    code = "",
    detail: Record<string, unknown> | null = null
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }

  /** The installed build is older than the server accepts. */
  get needsUpgrade(): boolean {
    return this.status === 426;
  }

  /** Seconds to wait before retrying, when the server said. */
  get retryAfterSeconds(): number {
    const value = this.detail?.retry_after;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  }

  /** Retrying will not help: the server rejected the request itself. */
  get isPermanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}

// ── clock ────────────────────────────────────────────────────────────────

let serverOffsetMs = 0;
let haveServerTime = false;
// The last server time we were told, pinned to the monotonic clock. Elapsed
// time is measured with `performance.now()`, which a wall-clock correction
// (NTP, or the candidate) cannot move, `Date.now() + offset` jumped with the
// system clock until the next heartbeat, long enough to ring the bell early.
let serverAnchorMs: number | null = null;
let monoAnchorMs = 0;

function noteServerTime(iso: string | undefined): void {
  if (!iso) return;
  const server = Date.parse(iso);
  if (Number.isNaN(server)) return;
  serverOffsetMs = server - Date.now();
  serverAnchorMs = server;
  monoAnchorMs = performance.now();
  haveServerTime = true;
}

/** Best estimate of the server's current time, in epoch ms.
 *
 * The monotonic clock pauses while the machine sleeps, so after a wake this
 * runs behind until the next server response re-anchors it. Behind is the safe
 * direction: it never takes time away, and the server's `phase` still ends the
 * exam on the next heartbeat. */
export function serverNow(): number {
  if (serverAnchorMs === null) return Date.now();
  return serverAnchorMs + (performance.now() - monoAnchorMs);
}

/** False until the first successful call, the UI should not start a timed
 * exam while the only clock available is the candidate's own. */
export function clockIsSynchronised(): boolean {
  return haveServerTime;
}

export function clockSkewMs(): number {
  return serverOffsetMs;
}

// ── token ────────────────────────────────────────────────────────────────

// Persisted, not just held in memory. The app restarting mid-exam is a
// normal event: that is the whole reason the resume flow exists, and an
// in-memory-only token turned every restart into a re-login *and* an
// invigilator-approved resume, when the session itself was still perfectly
// valid.
// v5 never restores pre-v5 bearer tokens. Later v5 restarts keep normal resume.
const TOKEN_KEY = "ams_participant_token_v5";
const TOKEN_EXPIRY_KEY = "ams_participant_token_expires_at_v5";

let token: string | null = null;
let signedOut = false;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // Private mode, or a locked-down profile. In-memory still works.
    return null;
  }
}

export function storedDeviceId(): string | null {
  try {
    return storage()?.getItem(STORAGE_KEYS.DEVICE_ID) || null;
  } catch {
    return null;
  }
}

let authenticationGeneration = 0;
const authChangeListeners = new Set<() => void>();
export const authGeneration = () => authenticationGeneration;
/** A local recovery namespace, never an authorization decision. The API still validates the bearer. */
export function currentParticipantUid(): string | null {
  try {
    const encoded = currentToken()?.split(".")[0];
    if (!encoded) return null;
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)));
    return typeof claims.sub === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(claims.sub)
      ? claims.sub
      : null;
  } catch {
    return null;
  }
}

export function subscribeAuthChanges(listener: () => void): () => void {
  authChangeListeners.add(listener);
  return () => {
    authChangeListeners.delete(listener);
  };
}

function clearSignedInSupportReceipt(): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(STORAGE_KEYS.SUPPORT_CONVERSATION);
    }
  } catch {
    // Auth changes must remain effective if session storage is blocked.
  }
}

// What this device remembers about one participant's sittings. Not the device
// id or theme (the machine's), and not draft buffers (work that may exist
// nowhere else).
export const PARTICIPANT_RECORD_KEYS: readonly string[] = [
  STORAGE_KEYS.ACTIVE_SESSION,
  STORAGE_KEYS.LAST_SESSION,
  STORAGE_KEYS.ACTIVE_CONTEST,
  STORAGE_KEYS.ACTIVE_CONTEST_TITLE,
  STORAGE_KEYS.DISPLAY_NAME,
  STORAGE_KEYS.UNLOCKED_CONTESTS,
];
// Whose resume record an expired sign-in left behind.
export const RESUME_OWNER_KEY = "ams_resume_owner";
// The session records an expired sign-in keeps for the same participant.
export const SESSION_RECORD_KEYS: readonly string[] = [
  STORAGE_KEYS.ACTIVE_SESSION,
  STORAGE_KEYS.LAST_SESSION,
];

/** A resume record survives a sign-in only for the participant it was kept for. */
function claimResumeRecord(): void {
  const store = storage();
  if (!store) return;
  try {
    const owner = store.getItem(RESUME_OWNER_KEY);
    store.removeItem(RESUME_OWNER_KEY);
    if (owner && owner === currentParticipantUid()) return;
    store.removeItem(STORAGE_KEYS.ACTIVE_SESSION);
    store.removeItem(STORAGE_KEYS.LAST_SESSION);
  } catch {
    // Home verifies a stored session with the server before offering it.
  }
}

export function setToken(value: string | null, expiresInSeconds?: number): void {
  const store = storage();
  // `setToken` is used for successful sign-in and sign-out. Either boundary
  // invalidates the previous participant's local chat capability, even when
  // localStorage is unavailable and the prior identity cannot be compared.
  clearSignedInSupportReceipt();
  try {
    clearSetupHandoff(sessionStorage);
    clearSetupAttempt(sessionStorage);
  } catch {
    // The in-memory invalidation still prevents reuse; new setup must persist a fresh attempt.
  }
  token = value;
  authenticationGeneration += 1;
  for (const listener of authChangeListeners) listener();
  if (value !== null) signedOut = false;
  if (!store) return;
  try {
    if (value === null) {
      store.removeItem(TOKEN_KEY);
      store.removeItem(TOKEN_EXPIRY_KEY);
      return;
    }
    store.setItem(TOKEN_KEY, value);
    // Older installations used these names; never leave a usable old session behind.
    for (const key of [
      "ams_participant_token",
      "ams_participant_token_expires_at",
      "ams_candidate_token",
    ]) {
      try {
        store.removeItem(key);
      } catch {
        /* This build cannot restore these keys. */
      }
    }
    if (expiresInSeconds) {
      store.setItem(TOKEN_EXPIRY_KEY, String(Date.now() + expiresInSeconds * 1000));
    }
  } catch {
    // A full or unavailable store must not stop the exam.
  }
}

/** Restore persisted credentials if needed. Returns whether a token is available. */
export function restoreToken(): boolean {
  if (signedOut) return false;
  // A live identity takes precedence: persisting a fresh sign-in may have failed,
  // leaving an older token or expiry in storage.
  if (token !== null) return true;
  const store = storage();
  if (!store) return false;
  try {
    const saved = store.getItem(TOKEN_KEY);
    if (!saved) {
      // Clear identity/session metadata, not draft buffers or device preferences.
      // Failed removals cannot restore an old token: v5 never reads its key.
      for (const key of [
        "ams_participant_token",
        "ams_participant_token_expires_at",
        "ams_candidate_token",
        ...PARTICIPANT_RECORD_KEYS,
      ]) {
        try {
          store.removeItem(key);
        } catch {
          /* Best-effort legacy cleanup. */
        }
      }
      clearSignedInSupportReceipt();
      return false;
    }

    // The stored expiry was computed from the device clock. On a hard reload
    // there is no server clock yet, so let the server accept or reject it.
    token = saved;
    return true;
  } catch {
    // Storage may deny reads even after the storage object was obtained.
    return false;
  }
}

export function hasToken(): boolean {
  return token !== null;
}

/** The participant token, restoring it from storage on first reach.
 *
 * This module is the only owner of the token. `candidate-auth.ts` used to
 * keep its own copy under a different key, one that nothing had written
 * since sign-in moved to printed slips, so every `authHeaders()` call went
 * out unauthenticated and every authenticated route answered 401. Two
 * modules storing one secret is how that happened, so there is now one.
 *
 * Restores lazily because a hard reload of a deep route (the crash case the
 * resume flow exists for) starts with empty module state.
 */
export function currentToken(): string | null {
  if (token === null) restoreToken();
  return token;
}

// ── transport ────────────────────────────────────────────────────────────

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  /** `no-cache` lets the webview keep the reply and ask the server whether it
   * changed (`If-None-Match`); a server that sends no ETag answers in full. */
  cache: "no-store" | "no-cache" = "no-store"
): Promise<T> {
  const headers: Record<string, string> = { "X-AMS-Client-Version": CLIENT_VERSION };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  // `currentToken()`, not the module variable: after a hard reload of a deep
  // route the variable is null but the token is still in storage, and reading
  // it directly would send this request unauthenticated.
  const bearer = currentToken();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (bearer && path.startsWith("/participant/sessions/")) {
    const deviceId = storedDeviceId();
    if (deviceId) headers["X-Device-Id"] = deviceId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  let text: string;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache,
    });
    // Headers do not complete the request. A stalled body must release callers
    // such as the single-flight resume poller within the same deadline.
    text = await res.text();
    if (controller.signal.aborted) throw new Error("Response body timed out");
  } catch (err) {
    // A timeout and an unreachable host are different problems for a
    // candidate mid-exam: one is "wait", the other is "get an invigilator".
    const aborted = controller.signal.aborted;
    throw new ProctorApiError(
      aborted ? "The server did not respond in time." : "Cannot reach the exam server.",
      0,
      aborted ? "TIMEOUT" : "UNREACHABLE",
      // WHICH host, and how long we waited. Without this the UI can only say
      // "cannot reach the exam server", which is true of a wrong host, a dead
      // resolver, a stale firewall allowlist and a real outage alike. It cost
      // a full investigation to discover the app was calling
      // http://localhost:8080 on a machine whose network was perfect.
      // See `network-error.ts` for what is done with it.
      { api_base: API, path, timeout_ms: timeoutMs }
    );
  } finally {
    clearTimeout(timer);
  }

  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // A success that is not JSON is not ours: a Wi-Fi sign-in page answers
      // everything with 200, and a cut answer cannot be read. What became of
      // the request is not known, as when the server was not reached.
      if (res.ok)
        throw new ProctorApiError(
          "The answer did not come from the exam server.",
          0,
          "BAD_RESPONSE",
          {
            api_base: API,
            path,
            timeout_ms: timeoutMs,
          }
        );
      data = text;
    }
  }

  if (!res.ok) {
    // The login overload response carries its wait in Retry-After while its
    // JSON detail is a sentence. Keep that wait available to the UI.
    const headerWait = retryAfterSeconds(res.headers);
    const retryDetail = headerWait > 0 ? { retry_after: headerWait } : null;
    // `detail` is a string for most errors and an object for the ones the
    // client has to act on, 426 (too old, here is the download) and 429
    // (cooling down, here is how long).
    const raw = (data as { detail?: unknown; error?: unknown } | null)?.detail ?? null;
    // FastAPI's validation errors: a list of `{loc, msg, type}`. The first
    // `msg` is the readable part; "Request failed (422)" told nobody anything.
    if (Array.isArray(raw)) {
      const first = raw[0] as { msg?: unknown } | undefined;
      throw new ProctorApiError(
        typeof first?.msg === "string" ? first.msg : `Request failed (${res.status}).`,
        res.status,
        "VALIDATION"
      );
    }
    // The server's unhandled-error body. Its request id is the only thing
    // that ties what the candidate saw to the server log, so keep it.
    const requestId = (data as { request_id?: unknown } | null)?.request_id;
    if (res.status >= 500 && typeof requestId === "string") {
      throw new ProctorApiError(
        `Something went wrong on the server (ref ${requestId.slice(0, 8)}).`,
        res.status,
        "",
        { request_id: requestId, ...retryDetail }
      );
    }
    if (raw && typeof raw === "object") {
      const structured = raw as { error?: string; code?: string; retry_after?: number };
      const detail =
        retryDetail &&
        !(
          typeof structured.retry_after === "number" &&
          Number.isFinite(structured.retry_after) &&
          structured.retry_after > 0
        )
          ? { ...structured, ...retryDetail }
          : structured;
      throw new ProctorApiError(
        structured.error ?? `Request failed (${res.status}).`,
        res.status,
        structured.code ?? "",
        detail
      );
    }
    const detail =
      (raw as string | null) ??
      ((data as { error?: string } | null)?.error as string | undefined) ??
      `Request failed (${res.status}).`;
    throw new ProctorApiError(String(detail), res.status, "", retryDetail);
  }

  // A revalidated reply can be the kept copy, whose time is the first read's.
  if (cache === "no-cache") return data as T;
  noteServerTime(
    (data as { server_time?: string } | null)?.server_time ?? res.headers?.get("Date") ?? undefined
  );
  return data as T;
}

// ── types ────────────────────────────────────────────────────────────────

export type Participant = {
  uid: string;
  display_name: string;
  username: string;
};

export type LoginContest = {
  uid: string;
  title: string;
  starts_at: string;
  ends_at: string;
  status: string;
  freeze_minutes_before_end: number;
};

export type LoginResult = {
  token: string;
  expires_in: number;
  user: Participant;
  server_time: string;
  /** Credentials are contest-scoped, so the server already knows which
   * contest this is. This is what removes the "now type the session code"
   * step, one more thing to mistype under exam pressure, for no security. */
  contest: LoginContest | null;
};

export type SessionStatus = "pending" | "active" | "submitted" | "terminated" | "abandoned";

export type SessionPhase = "before_window" | "verification" | "running" | "ended";

export type ProctorSession = {
  /** Echoed only by a successful entry authorization POST, never a GET. */
  entry_attempt_id?: string | null;
  uid: string;
  contest_uid: string;
  status: SessionStatus;
  started_at: string | null;
  ended_at: string | null;
  violation_count: number;
  resume_count: number;
  server_time: string;
  /** Drive the countdown from these. Never from `Date.now()`, the candidate
   * controls that clock, and the whole point of `serverNow()` is to close
   * that as a way of extending your own exam.
   *
   * Both are null for a practice contest, which has no deadline. `session-clock`
   * already renders no timer for a null deadline rather than inventing one,
   * which is exactly the behaviour practice needs. */
  remaining_ms: number | null;
  ends_at: string | null;
  phase: SessionPhase;
  /** Bumped when staff publish an announcement. Optional so a server that
   *  predates the feature simply never reports one, rather than breaking
   *  the heartbeat the whole exam depends on. */
  announcement_revision?: number;
  /** Bumped whenever a statement bound to this contest changes. The workspace
   * reads a paper once and would otherwise never see a correction: a fix
   * published mid-round reached nobody, and the only way to pick it up was to
   * exit, which ends the session and needs an invigilator to reopen it. */
  statement_revision?: number;
  /** Absent until the reference-revision API is deployed; 0 means unpublished. */
  reference_revision?: number;
};

export type SymbolicRule = {
  kind: "must_include" | "must_not_include";
  pattern: string;
  message: string;
};

export type ProblemFamilies = {
  io: { graded: boolean; weight: number; count: number };
  behavior: { graded: boolean; weight: number; count: number; present: boolean };
  /** Not graded, and a gate: one violation zeroes this problem's partial
   * credit however well the code runs. The rules are shown to the candidate
   * because being marked against an unstated instruction is indefensible. */
  symbolic: { graded: false; gate: true; rules: SymbolicRule[]; count: number };
};

export type ProblemProjection = {
  label: string;
  title: string;
  score: number;
  schema_version: number;
  language: string;
  standard: string;
  limits: { cpu_time_ms: number; wall_time_ms: number; memory_mb: number };
  statement: { markdown: string; sha256: string; size_bytes: number };
  starter?: { filename: string; source: string; sha256: string; size_bytes: number };
  /** Published source workspace and in-pack reading material. */
  multi_file_enabled?: boolean;
  starter_files?: { path: string; content: string; sha256: string; size_bytes: number }[];
  reference_docs?: { path: string; content: string; sha256: string; size_bytes: number }[];
  entrypoint?: string;
  compilation_units?: string[];
  samples: { label?: string; input: string; output: string }[];
  families: ProblemFamilies;
  /** Images the statement embeds, as metadata only. The bytes are fetched
   * separately by hash, see `fetchProblemAsset`. `path` is relative to the
   * problem root ("statement/figure.png"), which is what the markdown
   * references and what the resolver matches against. */
  assets: StatementAsset[];
  /** True when the projection was reconstructed from the old columns rather
   * than extracted from the pack, the families are unknown, not empty. */
  backfilled?: boolean;
  /** "cp" for a Polygon problem judged by cp-judge; absent for cxxprobe. */
  judge?: string;
  cp?: import("@/app/session/contest/components/questions").CpQuestionInfo;
};

export type StatementAsset = {
  path: string;
  content_type: string;
  sha256: string;
  size_bytes: number;
};

/** A contest as it appears in this participant's list. Mirrors the API's
 * `ContestOut`, minus the invite code, a proctored candidate has no use for
 * one, and it would let them admit somebody else. */
export type ContestSummary = {
  uid: string;
  title: string;
  description: string;
  status: string;
  starts_at: string;
  ends_at: string;
  is_practice: boolean;
  frozen: boolean;
  organization_name: string;
  verification_window_minutes: number;
  /** "ams", "icpc", "ioi" or "bench". Absent from older servers. */
  scoring_mode?: string;
  penalty_minutes?: number;
  problems: { uid: string; label: string; title: string; score: number }[];
};

export type ContestIndex = {
  /** Optional published guidance, loaded once with the paper. Never draft content. */
  reference_sheet?: import("@/app/session/contest/reference-sheet").ReferenceSheet | null;
  uid: string;
  title: string;
  starts_at: string;
  /** Null for a practice contest: it has no end. */
  ends_at: string | null;
  server_time: string;
  remaining_ms: number | null;
  phase: SessionPhase;
  verification_window_minutes: number;
  /** Whether this contest measures the candidate's code, true in an
   *  individual benchmarking round, which is what makes the Judge panel
   *  appear. Absent from older servers, where no such round can exist. */
  benchmarked?: boolean;
  /** Not sent by ams-api yet; the room reads the contest list until it is. */
  scoring_mode?: string;
  penalty_minutes?: number;
  /** Per-contest desktop lockdown settings. Absent from older servers, in
   *  which case the desktop applies the full default lockdown. */
  lockdown?: LockdownConfig | null;
  problems: {
    label: string;
    title: string;
    score: number;
    time_limit_ms: number;
    memory_limit_mb: number;
  }[];
};

export type Draft = {
  problem_label: string;
  source: string;
  source_files?: { path: string; content: string }[] | null;
  entrypoint?: string | null;
  compilation_units?: string[] | null;
  language: string;
  client_revision: number;
  updated_at: string;
};

export type TestcaseResult = {
  kind: string;
  testcase_no: number;
  label: string;
  verdict: string;
  runtime_ms: number;
  memory_kb: number;
  checker_message: string;
  /** What the program printed. Present only for a case the candidate
   *  supplied themselves; null on every ordinary testcase, samples
   *  included, so a hidden test's output can never arrive here. */
  stdout_text?: string | null;
  stderr_text?: string | null;
};

export type SubmissionResult = {
  uid: string;
  problem_label: string;
  language: string;
  status: string;
  created_at: string;
  verdict: string | null;
  score: number;
  passed_count: number;
  total_count: number;
  max_runtime_ms: number;
  max_memory_kb: number;
  compile_output: string;
  testcases: TestcaseResult[];
  /** Set only when judging failed: what the candidate should do about it.
   * Optional because older API builds don't send it. */
  error_message?: string | null;
};

export type ResumeRequest = {
  uid: string;
  status: "pending" | "approved" | "rejected" | "expired" | "consumed";
  reason: string;
  review_note: string;
  expires_at: string | null;
  consumed_at: string | null;
  created_at: string;
};

export type ViolationKind =
  | "vm_detected"
  | "screen_share_detected"
  | "process_detected"
  | "focus_lost"
  | "fullscreen_exited"
  | "keyboard_intercept_failed"
  | "capture_protection_failed"
  | "network_lost"
  | "clock_skew"
  | "face_absent"
  | "multiple_faces"
  | "device_changed";

export type ViolationEvent = {
  kind: ViolationKind | string;
  severity?: "info" | "warning" | "critical";
  detail?: string;
  evidence?: Record<string, unknown>;
  occurred_at?: string;
};

// ── calls ────────────────────────────────────────────────────────────────

/** Exchange the printed login id and password for a session token. */
export async function studentLogin(loginId: string, password: string): Promise<LoginResult> {
  const result = await request<LoginResult>("POST", "/participant/login", {
    // The server normalises case and the supported full-handle suffixes.
    // Preserve internal characters so a typo cannot select another identity.
    login_id: loginId.trim(),
    password: password.trim(),
  });
  return acceptSignIn(result);
}

/** Every sign-in ends here, so none can skip the previous person's cleanup. */
export function acceptSignIn(result: LoginResult): LoginResult {
  // JSON, but not a sign-in: something between here and the server answered. Kept, it
  // would be stored as one, and the next start would ask whether to go on with it.
  if (typeof result?.token !== "string" || !result.user)
    throw new ProctorApiError("The answer did not come from the exam server.", 0, "BAD_RESPONSE", {
      api_base: API,
    });
  setToken(result.token, result.expires_in);
  claimResumeRecord();
  noteServerTime(result.server_time);
  return result;
}

export function logout(): void {
  signedOut = true;
  setToken(null);
}

/** Start or resume this participant's session. Resuming is the normal path
 * after a crash, so callers must not treat an existing session as an error. */
export async function startSession(input: {
  contestUid: string;
  entryAttemptId: string;
  deviceFingerprint?: string;
  osName?: string;
  appVersion?: string;
}): Promise<ProctorSession> {
  return request<ProctorSession>(
    "POST",
    "/participant/sessions",
    {
      contest_uid: input.contestUid,
      entry_attempt_id: input.entryAttemptId,
      device_fingerprint: input.deviceFingerprint ?? "",
      os_name: input.osName ?? "",
      app_version: input.appVersion ?? "",
    },
    ENTRY_TIMEOUT_MS
  );
}

export async function getSession(
  sessionUid: string,
  timeoutMs = ENTRY_TIMEOUT_MS
): Promise<ProctorSession> {
  return request<ProctorSession>(
    "GET",
    `/participant/sessions/${encodeURIComponent(sessionUid)}`,
    undefined,
    timeoutMs
  );
}

/** Liveness, and a clock resync. Also how the app learns it was terminated. */
export async function heartbeat(sessionUid: string): Promise<ProctorSession> {
  return request<ProctorSession>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/heartbeat`,
    {},
    // Shorter than the default: a heartbeat that hangs is itself the signal.
    8_000
  );
}

/** Report violations. Batched because a minute offline must not need sixty
 * round trips to catch up. */
export async function reportEvents(
  sessionUid: string,
  events: ViolationEvent[]
): Promise<{ recorded: number; total: number }> {
  if (events.length === 0) return { recorded: 0, total: 0 };
  return request("POST", `/participant/sessions/${encodeURIComponent(sessionUid)}/events`, {
    events,
  });
}

/**
 * One identity frame, at the start of the exam and at the end.
 *
 * Never throws. A failed upload must not interrupt a contest: the candidate
 * has done nothing wrong, and the gap shows up on the invigilation roster
 * where a human can act on it. Returns whether it landed, for the caller's
 * own retry, not for anything the candidate sees.
 */
export async function uploadIdentityPhoto(
  sessionUid: string,
  kind: "entry" | "interval" | "exit",
  imageBase64: string,
  sequence: number
): Promise<boolean> {
  try {
    await request(
      "POST",
      `/participant/sessions/${encodeURIComponent(sessionUid)}/identity-photo`,
      {
        kind,
        sequence,
        image_base64: imageBase64,
        taken_at: new Date(serverNow()).toISOString(),
      },
      // Generous: this is tens of kilobytes on a contest-hall connection
      // that a thousand people are sharing, and it is not on any path the
      // candidate is waiting behind.
      20_000
    );
    return true;
  } catch {
    return false;
  }
}

/** End the exam. Idempotent, a retry after a dropped response is safe. */
export async function finishSession(sessionUid: string): Promise<ProctorSession> {
  return request<ProctorSession>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/finish`,
    {}
  );
}

// ── the paper ─────────────────────────────────────────────────────────────

/** Every contest this participant is registered for.
 *
 * Usually one: credentials are contest-scoped, so a candidate normally holds
 * a slip for the round they are about to sit. The list exists because one
 * student can sit several rounds over a term. */
export async function listContests(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ContestSummary[]> {
  return request<ContestSummary[]>("GET", "/participant/contests", undefined, timeoutMs);
}

/** Title, window, server clock and the problem list, in one call.
 *
 * One call rather than the old pair: the client needs all of it before it can
 * render anything, and two calls meant two chances to disagree about what
 * time it was. */
export async function getContest(
  contestUid: string,
  options: { includeReference?: boolean } = {}
): Promise<ContestIndex> {
  // Metadata-only screens do not need to download the reference sheet. Keep
  // the default inclusive so workspace callers retain their one-call preload.
  const query = options.includeReference === false ? "?include_reference=false" : "";
  return request<ContestIndex>(
    "GET",
    `/participant/contests/${encodeURIComponent(contestUid)}${query}`,
    undefined,
    ENTRY_TIMEOUT_MS
  );
}

export type PublishedReferenceResponse = {
  revision: number;
  reference_sheet: import("@/app/session/contest/reference-sheet").ReferenceSheet | null;
};

export async function getPublishedReferenceSheet(
  contestUid: string
): Promise<PublishedReferenceResponse> {
  return request<PublishedReferenceResponse>(
    "GET",
    `/participant/contests/${encodeURIComponent(contestUid)}/reference-sheet`
  );
}

/** Everything the organizers have told this contest, newest first.
 *
 * Fetched only when `announcement_revision` moves on the heartbeat, so the
 * cost in the steady state is zero. The caller validates: see
 * `app/session/contest/announcements.ts`. */
export async function listAnnouncements(contestUid: string): Promise<unknown> {
  return request<unknown>(
    "GET",
    `/participant/contests/${encodeURIComponent(contestUid)}/announcements`
  );
}

/** Record that this candidate read one. Never throws.
 *
 * A failed acknowledgement must not interrupt an exam. "refused" is a clear no, which
 * asking again does not change; "later" is no answer, or a server that is busy. */
export async function acknowledgeAnnouncement(
  contestUid: string,
  announcementUid: string
): Promise<"stored" | "refused" | "later"> {
  try {
    await request<void>(
      "POST",
      `/participant/contests/${encodeURIComponent(contestUid)}/announcements/` +
        `${encodeURIComponent(announcementUid)}/ack`,
      {}
    );
    return "stored";
  } catch (caught) {
    const status = caught instanceof ProctorApiError ? caught.status : 0;
    const clearNo = status >= 400 && status < 500 && ![401, 408, 429].includes(status);
    return clearNo ? "refused" : "later";
  }
}

/** The statement, samples, limits and marking scheme for one problem.
 *
 * 409 until the contest is actually running, during the verification window
 * the proctor is arming itself but the paper is not open. */
export async function getProblem(contestUid: string, label: string): Promise<ProblemProjection> {
  const body = await request<{ problem: ProblemProjection }>(
    "GET",
    `/participant/contests/${encodeURIComponent(contestUid)}/problems/${encodeURIComponent(label)}`,
    undefined,
    ENTRY_TIMEOUT_MS,
    "no-cache"
  );
  return body.problem;
}

// Drafts live on the device first: written on every change and read back on
// restart (see contest/answer-buffer.ts). The server copy is a background
// backup so work can follow the candidate to a spare machine; nothing waits
// on it and its failures are never shown.

export async function listDrafts(sessionUid: string): Promise<Draft[]> {
  return request<Draft[]>(
    "GET",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/drafts`,
    undefined,
    // Short: the room is loading, and the device copy does not need this.
    8_000
  );
}

/** A `clientRevision` at or below the server's is a no-op that returns the
 * stored copy, so a retried save can never reinstate older code. */
export async function saveDraft(
  sessionUid: string,
  label: string,
  draft: {
    source: string;
    language: string;
    clientRevision: number;
    sourceFiles?: { path: string; content: string }[];
    entrypoint?: string;
    compilationUnits?: string[];
  }
): Promise<Draft> {
  return request<Draft>(
    "PUT",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/drafts/${encodeURIComponent(label)}`,
    {
      ...(draft.sourceFiles ? {} : { source: draft.source }),
      language: draft.language,
      client_revision: draft.clientRevision,
      ...(draft.sourceFiles
        ? {
            source_files: draft.sourceFiles,
            entrypoint: draft.entrypoint,
            compilation_units: draft.compilationUnits,
          }
        : {}),
    },
    8_000
  );
}

// ── running and submitting ────────────────────────────────────────────────

/** Compile and run against the samples. Unscored, rate-limited.
 *
 * Throws `ProctorApiError` with status 429 and `retryAfterSeconds` when the
 * candidate is going too fast. */
/** One case the candidate typed themselves.
 *
 * `expected` is optional: without it the case is run and its output shown
 * but no verdict given, which is the common "what does my code print" use.
 */
export type CustomCase = { label?: string; input: string; expected?: string | null };

export async function run(
  sessionUid: string,
  input: {
    problemLabel: string;
    language: string;
    source?: string;
    sourceFiles?: { path: string; content: string }[];
    entrypoint?: string;
    compilationUnits?: string[];
    customCases?: CustomCase[] | null;
  }
): Promise<SubmissionResult> {
  return request<SubmissionResult>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/runs`,
    {
      problem_label: input.problemLabel,
      language: input.language,
      ...(input.sourceFiles ? {} : { source: input.source }),
      ...(input.sourceFiles
        ? {
            source_files: input.sourceFiles,
            entrypoint: input.entrypoint,
            compilation_units: input.compilationUnits,
          }
        : {}),
      // Omitted entirely when absent: the API reads a present key as "run
      // only these", and an empty array is refused rather than quietly
      // falling back to the samples.
      ...(input.customCases && input.customCases.length > 0
        ? { custom_cases: input.customCases }
        : {}),
    }
  );
}

export async function getRun(sessionUid: string, runUid: string): Promise<SubmissionResult> {
  return request<SubmissionResult>(
    "GET",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/runs/${encodeURIComponent(runUid)}`
  );
}

/** The scored attempt.
 *
 * `idempotencyKey` identifies one submit *click*. A submit that times out
 * after the server accepted it leaves the candidate no way to know, so they
 * press it again -- a second attempt against the same problem, and on a
 * wrong answer a second penalty. A retry carrying the same key gets the
 * original submission back instead.
 *
 * The caller owns the key, not this function: it has to survive the retry,
 * so generating one here would defeat the point. */
export async function submit(
  sessionUid: string,
  input: {
    problemLabel: string;
    language: string;
    source?: string;
    sourceFiles?: { path: string; content: string }[];
    entrypoint?: string;
    compilationUnits?: string[];
    idempotencyKey?: string;
  }
): Promise<SubmissionResult> {
  return request<SubmissionResult>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/submissions`,
    {
      problem_label: input.problemLabel,
      language: input.language,
      ...(input.sourceFiles ? {} : { source: input.source }),
      ...(input.sourceFiles
        ? {
            source_files: input.sourceFiles,
            entrypoint: input.entrypoint,
            compilation_units: input.compilationUnits,
          }
        : {}),
      ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
    }
  );
}

/** A fresh key for one submit click. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return (crypto as { randomUUID(): string }).randomUUID();
  }
  return `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The most rows one history request can return: ams-api answers the newest
 * `min(limit, 200)`, and only 100 when `limit` is not sent. There is no
 * offset or cursor; `problem_label` is the only other way to narrow it. */
export const SUBMISSION_HISTORY_LIMIT = 200;

/** This candidate's own attempts. There is no leaderboard endpoint, by
 * design, candidates see their own results and nobody else's. */
export async function listMySubmissions(
  sessionUid: string,
  problemLabel?: string,
  limit: number = SUBMISSION_HISTORY_LIMIT
): Promise<SubmissionResult[]> {
  const label = problemLabel ? `&problem_label=${encodeURIComponent(problemLabel)}` : "";
  return request<SubmissionResult[]>(
    "GET",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/submissions?limit=${limit}${label}`
  );
}

// ── resume ────────────────────────────────────────────────────────────────

/** Ask an invigilator to reopen a finished session. Idempotent while one is
 * pending, a crash-looping app must not fill their queue. */
/**
 * One statement image, as bytes.
 *
 * Its own fetch rather than `request()`, which is JSON-only. Addressed by
 * content hash: the server checks the hash is one *this* problem declares, so
 * the URL carries nothing a setter typed and there is no path to traverse.
 *
 * Returns null rather than throwing. A missing diagram should leave a gap in
 * a statement the candidate can still read and still solve, failing the
 * whole paper load over one image would turn a cosmetic problem into an
 * exam-stopping one. A busy server is asked again first: at the start of a
 * contest that is the ordinary reason, and the gap would stay for the round.
 * `onLost` is told when no answer came at all or the server stayed busy, so it
 * is worth asking again later. A picture that is not there is not.
 *
 * The webview's own cache is used: the API marks the bytes immutable, and a
 * reload then costs no request.
 */
export async function fetchProblemAsset(
  contestUid: string,
  label: string,
  sha256: string,
  onLost?: () => void
): Promise<Blob | null> {
  for (let attempt = 0; ; attempt++) {
    const bearer = currentToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    let serverWait = 0;
    try {
      const res = await fetch(
        `${API}/participant/contests/${encodeURIComponent(contestUid)}/problems/` +
          `${encodeURIComponent(label)}/assets/${encodeURIComponent(sha256)}`,
        {
          headers: {
            "X-AMS-Client-Version": CLIENT_VERSION,
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          signal: controller.signal,
        }
      );
      if (res.ok) return await res.blob();
      if (res.status !== 429 && res.status < 500) return null;
      if (attempt >= 3) {
        onLost?.();
        return null;
      }
      serverWait = Math.min(retryAfterSeconds(res.headers), 30) * 1000;
    } catch {
      // Unreachable or too slow: once more, not for as long as a busy server.
      if (attempt >= 1) {
        onLost?.();
        return null;
      }
    } finally {
      clearTimeout(timer);
    }
    const wait = jitteredDelayMs(attempt, {
      baseMs: 1000,
      capMs: 8000,
      floorMs: 500,
      random: Math.random,
    });
    await new Promise((resume) => setTimeout(resume, serverWait + wait));
  }
}

export async function requestResume(
  sessionUid: string,
  input: { deviceFingerprint?: string; reason?: string } = {}
): Promise<ResumeRequest> {
  return request<ResumeRequest>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/resume-request`,
    { device_fingerprint: input.deviceFingerprint ?? "", reason: input.reason ?? "" }
  );
}

export async function latestResumeRequest(sessionUid: string): Promise<ResumeRequest | null> {
  return request<ResumeRequest | null>(
    "GET",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/resume-request`
  );
}

/** Spend an approved grant and re-enter. Separate from the approval so the
 * candidate comes back deliberately, rather than being dropped into a live
 * exam by a background poll. */
export async function consumeResume(sessionUid: string): Promise<ProctorSession> {
  return request<ProctorSession>(
    "POST",
    `/participant/sessions/${encodeURIComponent(sessionUid)}/resume-consume`,
    {}
  );
}

/** Anchor the clock from the contest list, and say whether it could.
 *
 * `request` reads `server_time` off the response body, and this body is an
 * array, so a copy carried by each item never reaches it. Today's server
 * sends none at all, which is why the caller has a fallback. */
export function noteListServerTime(items: readonly object[]): boolean {
  const iso = (items[0] as { server_time?: string } | undefined)?.server_time;
  noteServerTime(iso);
  return Boolean(iso && !Number.isNaN(Date.parse(iso)));
}

/** This participant's most recent session for a contest, or null when the
 * server has none. Results use it when this device kept no record (another
 * Mac, or after sign-out). A server without the route answers 404 or 405,
 * which means the same thing to the caller. */
export async function getMyContestSession(contestUid: string): Promise<{
  uid: string;
  contest_uid: string;
  status: SessionStatus;
  started_at: string | null;
  ended_at: string | null;
} | null> {
  try {
    return await request("GET", `/participant/contests/${encodeURIComponent(contestUid)}/session`);
  } catch (error) {
    if (error instanceof ProctorApiError && (error.status === 404 || error.status === 405)) {
      return null;
    }
    throw error;
  }
}

// ── documentation assistant ──────────────────────────────────────────────

export type DocsReference = { source: string; title: string; url: string };
export type DocsOutcome = "answered" | "no_docs" | "declined" | "withheld" | "refused" | "error";
export type DocsAnswer = {
  outcome: DocsOutcome;
  text: string | null;
  reference: DocsReference | null;

  /** Present on new API responses; legacy exchanges do not carry image proof. */
  images?: string[] | null;
  example: string | null;
  exchange_uid: string;
};
export type DocsMessage = Omit<DocsAnswer, "exchange_uid"> & {
  exchange_uid: string;
  asked_at: string;
  question: string;
};

/** One question to the documentation assistant. Each participant has one
 * chat per contest; the server sends its latest exchanges as context. The
 * model call happens on the server, so this waits longer than ordinary requests. */
export async function askDocsAssistant(contestUid: string, question: string): Promise<DocsAnswer> {
  return request<DocsAnswer>(
    "POST",
    `/participant/contests/${encodeURIComponent(contestUid)}/docs-assistant`,
    { question },
    45_000
  );
}

/** The whole chat in this contest, oldest first. */
export async function listDocsMessages(contestUid: string): Promise<DocsMessage[]> {
  return request<DocsMessage[]>(
    "GET",
    `/participant/contests/${encodeURIComponent(contestUid)}/docs-assistant/messages`
  );
}
