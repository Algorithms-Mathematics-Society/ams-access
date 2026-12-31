import { AUTH_RECHECK_MS, onUnauthorized } from "../app/session/contest/auth-loss.ts";
import { signInFailureMessage } from "./auth-expired-message.ts";
import { jitteredDelayMs, retryAfterSeconds } from "./retry-jitter.ts";
import { parseTeamVote, voteRemainingMs, type TeamVote } from "./team-vote.ts";
/** Published participant projection only. Never infer allocation from local actions. */
export type TeamLobbyBoard = {
  team: {
    uid: string;
    name: string;
    number: number;
  };
  members: {
    member_uid?: string;
    display_name: string;
    is_me: boolean;
    part_label: string | null;
    assigned_by: string | null;
    absent?: boolean;
    ready?: boolean;
    ready_at?: string | null;
    /** Said their part is done on the revision the team is on. Absent on a
     *  server that predates per-member approvals; the count still shows. */
    approved?: boolean;
  }[];
  parts: {
    label: string;
    problem_label: string;
    title?: string;
    summary?: string;
    holder: string | null;
    holder_is_me: boolean;
    revision: number | null;
    submission_status: string | null;
    verdict: string | null;
    integration_verdict?: string;
  }[];
  phase: {
    name: "waiting" | "discussion" | "choosing" | "locked";
    starts_at?: string;
    voice_open: boolean;
    selection_opens_at: string;
    claims_open_at: string;
    prompt: string;
    /** What happens to someone who does not turn up, from the server.
     *  Optional: a server that predates it simply says nothing. */
    absence_notice?: string;
    discussion_seconds: number;
  };
  allocation: {
    locked: boolean;
    locks_at: string | null;
  };
  readiness_supported?: true;
  readiness?: { ready: number; needed: number; mine: boolean; can_ready: boolean };
  submission?: TeamVote;
  server_time: string;
};
export type LobbyState = {
  board: TeamLobbyBoard | null;
  status: "loading" | "team" | "solo" | "unpublished" | "error" | "wrong-contest" | "denied";
  pending: boolean;
  error: string | null;
  sampledAt: number;
  /** Date.now() at the same sample, so time a Mac spent asleep is counted. */
  sampledWallAt?: number;
  /** A poll got a 200 or 304: a team round, even if the body was unreadable. */
  teamConfirmed?: true;
};
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && [...v].length <= max;
const date = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
/** The server allows larger teams; this client (and voice, 4 peers) supports 5. */
const MAX_TEAM_SIZE = 5;
export function parseTeamLobby(v: unknown): TeamLobbyBoard {
  if (
    object(v) &&
    ((Array.isArray(v.members) && v.members.length > MAX_TEAM_SIZE) ||
      (Array.isArray(v.parts) && v.parts.length > MAX_TEAM_SIZE))
  )
    throw new Error(
      `This team has more than ${MAX_TEAM_SIZE} members or parts, which this app does not support. Contact your organizer.`
    );
  if (
    !object(v) ||
    !object(v.team) ||
    !string(v.team.uid, 64) ||
    !string(v.team.name, 200) ||
    !Number.isInteger(v.team.number) ||
    !Array.isArray(v.members) ||
    v.members.length < 1 ||
    v.members.length > MAX_TEAM_SIZE ||
    !Array.isArray(v.parts) ||
    v.parts.length < 1 ||
    v.parts.length > MAX_TEAM_SIZE ||
    !object(v.phase) ||
    !["waiting", "discussion", "choosing", "locked"].includes(String(v.phase.name)) ||
    typeof v.phase.voice_open !== "boolean" ||
    !date(v.phase.selection_opens_at) ||
    !date(v.phase.claims_open_at) ||
    !(v.phase.starts_at === undefined || date(v.phase.starts_at)) ||
    !string(v.phase.prompt, 1000) ||
    !(v.phase.absence_notice === undefined || string(v.phase.absence_notice, 1000)) ||
    !Number.isFinite(v.phase.discussion_seconds) ||
    !object(v.allocation) ||
    typeof v.allocation.locked !== "boolean" ||
    !(v.allocation.locks_at === null || date(v.allocation.locks_at)) ||
    !date(v.server_time)
  )
    throw new Error("Team status unavailable.");
  const nullable = (x: unknown, max: number) => x === null || string(x, max);
  if (
    !v.members.every(
      (m) =>
        object(m) &&
        string(m.display_name, 200) &&
        (m.member_uid === undefined || string(m.member_uid, 64)) &&
        typeof m.is_me === "boolean" &&
        (m.approved === undefined || typeof m.approved === "boolean") &&
        nullable(m.part_label, 64) &&
        nullable(m.assigned_by, 64)
    ) ||
    v.members.filter((m) => m.is_me).length !== 1 ||
    !v.parts.every(
      (p) =>
        object(p) &&
        string(p.label, 64) &&
        typeof p.problem_label === "string" &&
        p.problem_label.length <= 64 &&
        nullable(p.holder, 200) &&
        typeof p.holder_is_me === "boolean" &&
        (p.revision === null || Number.isInteger(p.revision)) &&
        nullable(p.submission_status, 64) &&
        nullable(p.verdict, 64)
    ) ||
    new Set(v.members.filter((m) => m.member_uid !== undefined).map((m) => m.member_uid)).size !==
      v.members.filter((m) => m.member_uid !== undefined).length ||
    new Set(v.parts.map((p) => p.label)).size !== v.parts.length
  )
    throw new Error("Team status unavailable.");
  if (
    v.readiness_supported === true &&
    (!object(v.readiness) ||
      !Number.isInteger(v.readiness.ready) ||
      !Number.isInteger(v.readiness.needed) ||
      v.readiness.needed !== v.members.length ||
      Number(v.readiness.ready) < 0 ||
      Number(v.readiness.ready) > v.members.length ||
      typeof v.readiness.mine !== "boolean" ||
      typeof v.readiness.can_ready !== "boolean" ||
      !v.members.every(
        (m) => typeof m.ready === "boolean" && (m.ready_at === null || date(m.ready_at))
      ) ||
      v.members.filter((m) => m.ready).length !== v.readiness.ready ||
      v.members.find((m) => m.is_me)?.ready !== v.readiness.mine)
  )
    throw new Error("Team readiness unavailable.");
  // Retain only the small lobby projection, never integration/history payloads.
  const source = v as TeamLobbyBoard;
  const submission = parseTeamVote(v);
  return {
    team: { uid: source.team.uid, name: source.team.name, number: source.team.number },
    members: source.members.map(
      ({
        member_uid,
        display_name,
        is_me,
        part_label,
        assigned_by,
        absent,
        ready,
        ready_at,
        approved,
      }) => ({
        ...(member_uid ? { member_uid } : {}),
        display_name,
        is_me,
        part_label,
        assigned_by,
        ...(absent === true ? { absent: true } : {}),
        ...(typeof approved === "boolean" ? { approved } : {}),
        ...(source.readiness_supported === true ? { ready, ready_at } : {}),
      })
    ),
    parts: source.parts.map(
      ({
        label,
        problem_label,
        title,
        summary,
        holder,
        holder_is_me,
        revision,
        submission_status,
        verdict,
        integration_verdict,
      }) => ({
        label,
        problem_label,
        ...(string(title, 300) && title.trim() ? { title } : {}),
        ...(string(summary, 400) && summary.trim() ? { summary } : {}),
        holder,
        holder_is_me,
        revision,
        submission_status,
        verdict,
        ...(string(integration_verdict, 64) ? { integration_verdict } : {}),
      })
    ),
    phase: {
      name: source.phase.name,
      voice_open: source.phase.voice_open,
      selection_opens_at: source.phase.selection_opens_at,
      claims_open_at: source.phase.claims_open_at,
      ...(source.phase.starts_at ? { starts_at: source.phase.starts_at } : {}),
      prompt: source.phase.prompt,
      ...(string(source.phase.absence_notice, 1000)
        ? { absence_notice: source.phase.absence_notice }
        : {}),
      discussion_seconds: source.phase.discussion_seconds,
    },
    allocation: { locked: source.allocation.locked, locks_at: source.allocation.locks_at },
    ...(source.readiness_supported === true
      ? {
          readiness_supported: true as const,
          readiness: {
            ready: source.readiness!.ready,
            needed: source.readiness!.needed,
            mine: source.readiness!.mine,
            can_ready: source.readiness!.can_ready,
          },
        }
      : {}),
    ...(submission ? { submission } : {}),
    server_time: source.server_time,
  };
}
export function nextDeadline(board: TeamLobbyBoard): string | null {
  return board.phase.name === "waiting"
    ? board.phase.selection_opens_at
    : board.phase.name === "discussion"
      ? board.phase.claims_open_at
      : board.phase.name === "choosing"
        ? board.allocation.locks_at
        : null;
}
export function countdownMs(
  board: TeamLobbyBoard,
  sampledAt: number,
  now = performance.now()
): number | null {
  const deadline = nextDeadline(board);
  return deadline
    ? Math.max(
        0,
        Date.parse(deadline) - Date.parse(board.server_time) - Math.max(0, now - sampledAt)
      )
    : null;
}
const STATUS_FAILED = "Team status unavailable. Please try again.";
const APPROVAL_FAILED = "Could not update your approval. Check the current revision and try again.";
const ALREADY_CHANGED =
  "The team revision or approval changed. Review the updated count before approving again.";
type TeamAction = "claim" | "release" | "ready" | "approve" | "withdraw";
/** A press that came while the lobby's own question was out, and what the student saw then. */
type Press = {
  action: TeamAction;
  label?: string;
  revision?: number;
  team?: string;
  own?: string;
  at: number;
};
/** One question takes 8 s at most. After a longer wait (the computer slept) nobody expects
 * the press to be sent any more. */
const PRESS_LIMIT_MS = 10_000;
/** One shared team/voice source per authorized identity. Owner must stop on auth changes.
 * Completion scheduled: 3–5s visible (~750 GET/s at 3,000 clients, 1,000/s
 * interval upper bound), 15s hidden (200/s), plus one wake per server deadline,
 * initial loads and explicit mutations/conflict refreshes. ETags save payload only.
 */
export function createTeamLobbyController(options: {
  apiBase: string;
  contestUid: string;
  headers: () => Record<string, string>;
  hidden: () => boolean;
  onState: (state: LobbyState) => void;
  request?: typeof fetch;
  now?: () => number;
  wallNow?: () => number;
  random?: () => number;
}) {
  const request = options.request ?? fetch,
    now = options.now ?? (() => performance.now()),
    wallNow = options.wallNow ?? (() => Date.now());
  const url = `${options.apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(options.contestUid)}/team`;
  let state: LobbyState = {
    board: null,
    status: "loading",
    pending: false,
    error: null,
    sampledAt: now(),
    sampledWallAt: wallNow(),
  };
  let stopped = false,
    busy = false,
    terminal = false,
    etag: string | null = null,
    // Cleared once a conditional GET fails at the network layer: a CORS
    // preflight that refuses If-None-Match must not fail every other poll.
    conditional = true,
    timer: ReturnType<typeof setTimeout> | undefined,
    active: AbortController | undefined,
    queued = false,
    forceRefresh = false,
    deadlineWoken: string | null = null,
    // Consecutive failed polls and the server's last Retry-After, for back-off.
    pollFailures = 0,
    serverWaitMs = 0,
    // When a 401 came that nothing has confirmed yet, and whether to ask again for it.
    refusedAt: number | null = null,
    recheck = false,
    waiting: Press | null = null;
  const emit = (patch: Partial<LobbyState>) => {
    if (!stopped) {
      state = { ...state, ...patch };
      options.onState(state);
    }
  };
  const schedule = () => {
    if (stopped || terminal) return;
    clearTimeout(timer);
    const random = options.random ?? Math.random;
    // After a failure the whole room failed together: spread the retries out
    // and widen the window each time, never sooner than the server asked.
    let delay = options.hidden()
      ? Math.max(15000, serverWaitMs)
      : pollFailures > 0
        ? jitteredDelayMs(pollFailures - 1, {
            baseMs: 3000,
            capMs: 30_000,
            floorMs: Math.max(3000, serverWaitMs),
            random,
          })
        : 3000 + Math.floor(Math.max(0, Math.min(1, random())) * 2000);
    // Still refused with a sentence: staff can put that right, so ask on, slowly.
    if (state.status === "denied") delay = Math.max(delay, 15_000 + Math.floor(random() * 5000));
    // The whole hall may have been refused in the same second: spread this too.
    if (recheck) delay = AUTH_RECHECK_MS + Math.floor(random() * AUTH_RECHECK_MS);
    recheck = false;
    const deadline = state.board && nextDeadline(state.board);
    if (deadline && deadline !== deadlineWoken) {
      const remaining = countdownMs(state.board!, state.sampledAt, now())!;
      if (remaining <= delay) {
        delay = Math.max(250, remaining + 100);
        deadlineWoken = deadline;
      }
    }
    timer = setTimeout(() => void run(), delay);
  };
  async function run(action?: TeamAction, label?: string, revision?: number) {
    if (stopped || terminal) return;
    if (busy) {
      if (!action) queued = true;
      return;
    }
    busy = true;
    if (!action && forceRefresh) {
      etag = null;
      forceRefresh = false;
    }
    clearTimeout(timer);
    active = new AbortController();
    const controller = active;
    const timeout = setTimeout(() => controller.abort(), 8000);
    const sentEtag = !action && conditional && etag !== null;
    if (action) emit({ pending: true, error: null });
    try {
      const voteAction = action === "approve" || action === "withdraw";
      const suffix = voteAction
        ? `/vote${action === "withdraw" ? `?revision=${revision}` : ""}`
        : action
          ? `/${action}`
          : "";
      const response = await request(url + suffix, {
        method: action === "withdraw" ? "DELETE" : action ? "POST" : "GET",
        headers: {
          ...options.headers(),
          ...(action
            ? { "Content-Type": "application/json" }
            : sentEtag
              ? { "If-None-Match": etag! }
              : {}),
        },
        ...(action === "claim" ? { body: JSON.stringify({ part_label: label }) } : {}),
        ...(action === "approve" ? { body: JSON.stringify({ revision }) } : {}),
        signal: controller.signal,
        cache: "no-store",
      });
      if (stopped) return;
      if (!action) {
        // Any answer but overload clears the back-off; overload keeps its wait.
        const overloaded = response.status === 429 || response.status >= 500;
        pollFailures = overloaded ? pollFailures : 0;
        serverWaitMs = overloaded ? retryAfterSeconds(response.headers) * 1000 : 0;
      }
      // Any 200 proves a team round (classifyTeamRoundProbe), readable or not.
      if (!action && (response.ok || response.status === 304) && !state.teamConfirmed)
        state = { ...state, teamConfirmed: true };
      // The server took the token, whatever else it says. A refusal is told apart below.
      const refused = response.status === 401 || response.status === 403;
      if (!refused && response.status < 500 && response.status !== 429) refusedAt = null;
      if (response.status === 304) return;
      const body: unknown = await response.json().catch(() => null);
      if (stopped) return;
      if (!response.ok) {
        etag = null;
        // The token names another contest: terminal, and only signing in
        // again can help, so no error text is shown here (#326).
        if (
          response.status === 403 &&
          object(body) &&
          body.detail === "this token is for another contest"
        ) {
          terminal = true;
          emit({ board: null, status: "wrong-contest", error: null });
          return;
        }
        const revoked =
          response.status === 401 && /revoked/i.test(String(object(body) ? body.detail : ""));
        if (response.status === 401 && !revoked) {
          // One 401 can be a brief fault of the server and may not end the room
          // (see auth-loss.ts): the last board stays until a second one confirms it.
          const step = onUnauthorized(refusedAt, now());
          refusedAt = step.firstAt;
          if (!step.signedOut) {
            recheck = true;
            emit(
              state.status === "denied"
                ? {}
                : action
                  ? { error: voteAction ? APPROVAL_FAILED : STATUS_FAILED }
                  : { status: "error", error: null }
            );
            return;
          }
        }
        // Without a sentence of our server a 403 comes from something in between,
        // and is a failed question like any other.
        if (response.status === 401 || (object(body) && string(body.detail, 500) && refused)) {
          terminal = response.status === 401;
          emit({
            board: null,
            status: "denied",
            error: revoked
              ? // Signing in again cannot help a revoked login; only an expired one.
                signInFailureMessage(object(body) ? body.detail : undefined)
              : response.status === 401
                ? `${signInFailureMessage()} Exit and sign in again.`
                : "You do not have access to this team in this contest. Use Help to contact your organizer, or exit.",
          });
          return;
        }
        if (!action && response.status === 404 && object(body)) {
          if (body.detail === "this contest is not a team round") {
            terminal = true;
            emit({ board: null, status: "solo", error: null });
            return;
          }
          if (body.detail === "teams have not been published yet") {
            emit({ board: null, status: "unpublished", error: null });
            return;
          }
        }
        const detail = object(body) && string(body.detail, 500) ? body.detail : STATUS_FAILED;
        if (action && response.status === 409) queued = true;
        throw new Error(
          voteAction
            ? response.status === 409 && /deadline has passed/.test(detail)
              ? "The team submission deadline has passed. Your team's current revision is submitted at the deadline."
              : response.status === 409 && /absent member/.test(detail)
                ? "You were marked absent, so you can't change the team's approval."
                : response.status === 409
                  ? ALREADY_CHANGED
                  : APPROVAL_FAILED
            : action === "ready" && response.status === 404
              ? "Ready is unavailable on this server. Your parts will lock when the selection timer ends."
              : detail
        );
      }
      const board = parseTeamLobby(body);
      etag = action ? null : response.headers.get("ETag");
      emit({
        board,
        status: "team",
        error: null,
        sampledAt: now(),
        sampledWallAt: wallNow(),
      });
    } catch (error) {
      etag = null;
      if (sentEtag && error instanceof TypeError) {
        // Retry at once without the conditional header instead of failing.
        conditional = false;
        queued = true;
        return;
      }
      if (!action) pollFailures++;
      // A failed question changes nothing about a refusal.
      if (state.status === "denied") return;
      emit({
        error:
          // fetch rejects with a TypeError when no HTTP response arrived; its
          // message is browser text ("Failed to fetch", "Load failed").
          error instanceof TypeError
            ? action
              ? "Cannot reach the exam server. Check the updated team status, then try again."
              : "Cannot reach the exam server."
            : error instanceof Error && error.name !== "AbortError"
              ? error.message
              : "Team request timed out. Please try again.",
        ...(action ? {} : { status: "error" as const }),
      });
    } finally {
      clearTimeout(timeout);
      active = undefined;
      busy = false;
      if (action) emit({ pending: false });
      if (queued && !stopped && !terminal) {
        queued = false;
        const message = state.error;
        await run();
        if (message && !state.pending) emit({ error: message });
      } else if (!sendWaiting()) schedule();
    }
  }
  const ownPart = () => state.board?.members.find((m) => m.is_me)?.part_label ?? undefined;
  /** Whether the board on the screen allows it. */
  function allowed({ action, label, revision }: Press): boolean {
    const board = state.board;
    if (state.status !== "team" || !board) return false;
    if (action === "approve" || action === "withdraw") {
      const submission = board.submission;
      return Boolean(
        submission &&
        board.allocation.locked &&
        revision === submission.revision &&
        revision !== 0 &&
        submission.submitted_revision !== revision &&
        voteRemainingMs(
          submission,
          board.server_time,
          state.sampledAt,
          now(),
          state.sampledWallAt,
          wallNow()
        ) > 0 &&
        (action === "approve" ? !submission.mine : submission.mine)
      );
    }
    if (board.phase.name !== "choosing" || board.allocation.locked) return false;
    if (action === "claim") return board.parts.some((p) => p.label === label && p.holder === null);
    if (action === "release") return Boolean(ownPart());
    return Boolean(
      board.readiness_supported === true &&
      board.readiness?.can_ready &&
      !board.readiness.mine &&
      ownPart() &&
      countdownMs(board, state.sampledAt, now()) !== 0
    );
  }
  /** While an ordinary question is out the board may be about to change: the press is
   * remembered, shown as pending like one that was sent, and sent after the answer. */
  function press(action: TeamAction, label?: string, revision?: number) {
    const next: Press = {
      action,
      label,
      revision,
      team: state.board?.team.uid,
      own: ownPart(),
      at: wallNow(),
    };
    if (stopped || terminal || state.pending || !allowed(next)) return;
    if (!busy) return void run(action, label, revision);
    waiting = next;
    emit({ pending: true, error: null });
  }
  /** Sends the remembered press, once and only if it still means what the student saw. */
  function sendWaiting(): boolean {
    const next = waiting;
    waiting = null;
    if (!next || stopped) return false;
    emit({ pending: false });
    const { action, label, revision } = next;
    const board = state.board;
    if (terminal || state.status !== "team" || !board) return false;
    // Moved to another team meanwhile: the press was not meant for this board.
    if (next.team !== board.team.uid) return false;
    const votes = action === "approve" || action === "withdraw";
    if (wallNow() - next.at > PRESS_LIMIT_MS) {
      emit({
        error: votes
          ? "Team status is updating. Review it and try your approval again."
          : "Team status is updating. Try again in a moment.",
      });
      return false;
    }
    const inTime = votes || countdownMs(board, state.sampledAt, now()) !== 0;
    if (inTime && next.own === ownPart() && allowed(next)) {
      void run(action, label, revision);
      return true;
    }
    if (votes && board.submission?.revision !== revision) emit({ error: ALREADY_CHANGED });
    // The sentence the server has for the same press.
    if (action === "claim" && board.parts.some((p) => p.label === label && p.holder !== null))
      emit({ error: `part '${label}' is already held by another member` });
    return false;
  }
  emit({});
  void run();
  return {
    refresh: () => {
      forceRefresh = true;
      etag = null;
      void run();
    },
    claim: (label: string) => press("claim", label),
    release: () => press("release"),
    ready: () => press("ready"),
    approve: (revision: number) => press("approve", undefined, revision),
    withdraw: (revision: number) => press("withdraw", undefined, revision),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      active?.abort();
    },
  };
}
/** What a client that cannot run team rooms must know before it loads a paper. */
export type TeamRoundProbe = "solo" | "team" | "defer" | "wrong-contest" | "error";
/** Shown when the probe proves the sign-in was issued for another contest. */
export const TEAM_WRONG_CONTEST_MESSAGE =
  "This sign-in is for a different contest. Sign in again with the details for this contest.";
/** The server's own words when a team round refuses the paper because the
 * allocation is still open. Matched, not compared: the detail is prose and may
 * gain a clause, but "choosing parts" is the claim it is making. */
export const TEAM_CHOOSING_DETAIL = /choosing parts/i;
/** Shown instead of "the contest has not started" when that 409 is really the
 * team allocation. The candidate can act on this one. */
export const TEAM_CHOOSING_MESSAGE =
  "Your team is still choosing parts. The paper opens once every teammate has locked in, or when the selection countdown ends. If someone has not arrived, ask an invigilator to mark them absent.";
/** Only the exact "not a team round" 404 proves a solo contest. A 200, an
 * unpublished-teams 404 and a not-on-a-team 403 all prove a team round. A 403
 * "this token is for another contest" is "wrong-contest": the token names a
 * different contest, so only signing in again can help. Any
 * other 4xx (a 401, another 403 or 404, a 400) is "defer": the probe proves
 * nothing, but the server gave a definite answer, so the caller lets its normal
 * load and its own error handling run; it never proves a solo contest. A
 * network failure, 408, 429, any 5xx or anything else is "error" and must be
 * retried, never treated as solo.
 */
export function classifyTeamRoundProbe(status: number, body: unknown): TeamRoundProbe {
  if (status === 200) return "team";
  const detail = object(body) ? body.detail : undefined;
  if (status === 404 && detail === "this contest is not a team round") return "solo";
  if (status === 404 && detail === "teams have not been published yet") return "team";
  if (status === 403 && detail === "you are not on a team in this round") return "team";
  if (status === 403 && detail === "this token is for another contest") return "wrong-contest";
  if (status === 408 || status === 429) return "error";
  if (status >= 400 && status < 500) return "defer";
  return "error";
}
/** One GET of the team endpoint, classified. Never throws: a network failure,
 * abort or timeout is "error". The caller owns the signal and any retry.
 */
export async function probeTeamRound(options: {
  apiBase: string;
  contestUid: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  request?: typeof fetch;
}): Promise<TeamRoundProbe> {
  const request = options.request ?? fetch;
  const url = `${options.apiBase.replace(/\/$/, "")}/participant/contests/${encodeURIComponent(options.contestUid)}/team`;
  try {
    const response = await request(url, {
      method: "GET",
      headers: options.headers,
      signal: options.signal,
      cache: "no-store",
    });
    if (response.status === 200) return "team";
    const body: unknown = await response.json().catch(() => null);
    return classifyTeamRoundProbe(response.status, body);
  } catch {
    return "error";
  }
}
/** Probes until the round is known, then reports it once. One request is in
 * flight at a time and each is aborted after 8 s. An "error" is retried after
 * 2 s, 4 s, 8 s, then every 15 s, each plus up to 1 s of jitter. A later round
 * (a re-probe after a non-solo pass) waits min(2000 * 2^(round-1), 15000) plus
 * jitter first, so a server that keeps refusing cannot drive a tight loop. A
 * result that arrives after stop() or once isCurrent() is false is dropped.
 * Returns stop(), which cancels any pending timer and aborts any request.
 */
export function startTeamRoundProbeLoop<Handle>(options: {
  probe: (signal: AbortSignal) => Promise<TeamRoundProbe>;
  round: number;
  isCurrent: () => boolean;
  onResult: (result: Exclude<TeamRoundProbe, "error">) => void;
  setTimeout: (fn: () => void, ms: number) => Handle;
  clearTimeout: (handle: Handle | undefined) => void;
  random: () => number;
}): () => void {
  const { probe, round, isCurrent, onResult, random } = options;
  const schedule = options.setTimeout;
  const cancel = options.clearTimeout;
  let stopped = false;
  let attempt = 0;
  let timer: Handle | undefined;
  let active: AbortController | undefined;
  const run = async () => {
    if (stopped || active) return;
    const controller = new AbortController();
    active = controller;
    const timeout = schedule(() => controller.abort(), 8000);
    const result = await probe(controller.signal);
    cancel(timeout);
    active = undefined;
    if (stopped || !isCurrent()) return;
    if (result === "error") {
      // Unknown is never solo: keep waiting and retry, bounded.
      const delay = attempt < 3 ? 2000 * 2 ** attempt : 15_000;
      attempt += 1;
      timer = schedule(() => void run(), delay + Math.floor(random() * 1000));
      return;
    }
    onResult(result);
  };
  if (round > 0)
    timer = schedule(
      () => void run(),
      Math.min(2000 * 2 ** (round - 1), 15_000) + Math.floor(random() * 1000)
    );
  else void run();
  return () => {
    stopped = true;
    cancel(timer);
    active?.abort();
  };
}

/** Start countdown uses the shared server sample and monotonic elapsed time. */
export function contestStartRemaining(
  startsAt: string | null,
  board: TeamLobbyBoard,
  sampledAt: number,
  now = performance.now()
): number | null {
  startsAt = board.phase.starts_at ?? startsAt;
  if (!startsAt || !Number.isFinite(Date.parse(startsAt))) return null;
  return Math.max(
    0,
    Date.parse(startsAt) - Date.parse(board.server_time) - Math.max(0, now - sampledAt)
  );
}

/** Single-flight schedule refresh while waiting. At most one request per 30–45s,
 * plus one jittered check at the start boundary; stops once the server confirms start.
 * 3,000 waiting clients add at most 100 requests/s averaged over 30 seconds.
 */
export function watchContestStart(options: {
  request: () => Promise<{ starts_at: string; server_time: string }>;
  onValue: (startsAt: string, started: boolean) => void;
  onError: () => void;
  random?: () => number;
  schedule?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = options.schedule ?? setTimeout;
  const cancel = options.cancel ?? clearTimeout;
  async function refresh() {
    try {
      const metadata = await options.request();
      if (stopped) return;
      const remaining = Date.parse(metadata.starts_at) - Date.parse(metadata.server_time);
      if (!Number.isFinite(remaining)) throw new Error("Invalid contest clock");
      options.onValue(metadata.starts_at, remaining <= 0);
      if (remaining > 0) {
        const jitter = Math.max(0, Math.min(1, (options.random ?? Math.random)()));
        timer = schedule(
          () => void refresh(),
          Math.min(30000 + jitter * 15000, remaining + 250 + jitter * 1000)
        );
      }
    } catch {
      if (!stopped) options.onError();
    }
  }
  void refresh();
  return () => {
    stopped = true;
    if (timer !== undefined) cancel(timer);
  };
}
