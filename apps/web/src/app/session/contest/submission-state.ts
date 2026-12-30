import { jitteredDelayMs } from "../../../lib/retry-jitter.ts";
import { sourceWorkspaceError, type SourceWorkspace } from "./source-workspace.ts";
import type { SubmitOutcome } from "./submit-button.ts";

export type RunVerdict =
  | "QUEUED"
  | "RUNNING"
  | "AC"
  | "WA"
  | "TLE"
  | "MLE"
  | "RE"
  | "CE"
  | "OLE"
  | "ILE"
  // The judge's name for "judging never completed". `IE` was this codebase's
  // own name for the same thing; kept so stored verdicts still render.
  | "SE"
  | "IE";

export type RunAttempt = {
  id: string;
  attempt_no: number;
  status: RunVerdict;
  runtime_ms?: number | null;
  memory_kb?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
};

export type SubmissionAttemptRecord = {
  id: string;
  problem_id: string;
  question_title?: string | null;
  attempt_no: number;
  language: string;
  status: string;
  final_verdict?: string | null;
  score: number;
  /** The problem's test count; the rows can be fewer (judging stops early). */
  total_count?: number;
  runtime_ms?: number | null;
  memory_kb?: number | null;
  error_message?: string | null;
  compile_output?: string | null;
  source_code?: string | null;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
};

export function isPendingSubmissionStatus(status: string | null | undefined): boolean {
  return status === "QUEUED" || status === "RUNNING";
}

/**
 * Max age for a pending submission to lock the Submit button ("Judging…").
 * Older pendings (stuck judge / orphaned row) must NOT trap the candidate in a
 * disabled button. This lock is the only thing between a second press and a
 * second attempt: ams-api has no "already pending" refusal. So `nowMs` must be
 * the server's clock (`serverNow()`), the same clock `created_at` was written
 * by. Measured on the device clock, a clock a few minutes fast removed the lock
 * at once and a slow one held it for the skew on top of the limit.
 */
export const JUDGING_LOCKOUT_MAX_MS = 3 * 60_000;

/** True when a submission should lock the Submit UI: pending AND recent. */
export function isUiBlockingPending(
  status: string | null | undefined,
  createdAt: string | null | undefined,
  nowMs: number,
  maxAgeMs: number = JUDGING_LOCKOUT_MAX_MS
): boolean {
  if (!isPendingSubmissionStatus(status)) return false;
  const created = Date.parse(createdAt ?? "");
  if (Number.isNaN(created)) return false; // unknown age → never trap; server backstops
  return nowMs - created < maxAgeMs;
}

/** How long pending attempts still lock the Submit UI, 0 when none does. */
export function judgingLockLeftMs(
  attempts: readonly { status: string; created_at: string }[],
  nowMs: number
): number {
  return attempts.reduce(
    (longest, { status, created_at }) =>
      isUiBlockingPending(status, created_at, nowMs)
        ? Math.max(longest, Date.parse(created_at) + JUDGING_LOCKOUT_MAX_MS - nowMs)
        : longest,
    0
  );
}

/** 20 percent either way, so clients that started together drift apart. */
export function jittered(ms: number, random: () => number = Math.random): number {
  return Math.round(ms * (0.8 + 0.4 * random()));
}

/**
 * How long until the next verdict read, in ms; 0 when nothing is pending.
 *
 * Most verdicts arrive within seconds, so a fresh submission on screen is read
 * about every 1.5 s. The longer one has waited, the less a second matters and
 * the more of the room is waiting with it: 3 s after 10 s, 5 s after 30 s, 15 s
 * after 3 minutes, when Submit unlocks. A pending row on another problem shows
 * in the rail only: 5 s at the fastest, but it is read until it settles (B-09).
 * `created_at` is the server's time, so `nowMs` must be `serverNow()`.
 */
export function verdictPollDelayMs(
  attempts: readonly SubmissionAttemptRecord[],
  activeProblemLabel: string,
  nowMs: number,
  /** Rows no history read can reach any more (`SubmissionHistory.unreachable`):
   * polling cannot change them, so they do not keep the poll running. */
  unreachable: ReadonlySet<string> = new Set(),
  random: () => number = Math.random
): number {
  let every = 0;
  for (const attempt of attempts) {
    if (!isPendingSubmissionStatus(attempt.status) || unreachable.has(attempt.id)) continue;
    const age = nowMs - Date.parse(attempt.created_at);
    const step =
      age < 10_000 ? 1500 : age < 30_000 ? 3000 : age < JUDGING_LOCKOUT_MAX_MS ? 5000 : 15_000;
    const wait = attempt.problem_id === activeProblemLabel ? step : Math.max(step, 5000);
    every = every ? Math.min(every, wait) : wait;
  }
  return every && jittered(every, random);
}

/** The wait after the nth failed verdict read in a row: 2 s plus a random part
 * of a window that doubles up to 30 s, and never before the Retry-After. */
export function failedPollDelayMs(
  failures: number,
  retryAfterSeconds: number,
  random: () => number = Math.random
): number {
  return Math.max(
    retryAfterSeconds * 1000,
    jitteredDelayMs(failures, { baseMs: 2000, capMs: 30_000, floorMs: 2000, random })
  );
}

/**
 * What a refused Submit POST means for the idempotency key it was sent with.
 *
 * The rule the key exists for: while the outcome is unknown, the same key is
 * sent again, so one press can never become two attempts. Once the server has
 * answered for that key and the answer is final, the key is retired and the
 * next press is a new attempt with the code then in the editor.
 *
 * ams-api (`api/routes/submissions.py`, `create_submission`) answers 503 for
 * three different things, told apart only by `detail.code`:
 *
 * - `submission_failed`: a row with this key exists and is FAILED. Final: every
 *   replay of the key gets this answer for ever, and a FAILED row has no result
 *   and is not counted. Keeping the key here is what made a problem impossible
 *   to submit again for the rest of the session.
 * - `submission_storage_unavailable`: the insert was rolled back with its
 *   savepoint. Final: nothing exists under this key.
 * - no code: either the row was committed as FAILED because it could not be
 *   queued, or the reply came from something in front of the API and the request
 *   may or may not have arrived. Unknown, so the key is kept, and one replay of
 *   the same key (`probe`) is safe and turns it into one of the final answers.
 *
 * None of the three means "your attempt was recorded and will be judged",
 * which is what all three used to be reported as.
 *
 * One rule for a key whose earlier send ended unknown (a timeout, a network
 * error, a bare 5xx, a garbled success reply: `earlierUnknown`): it is retired
 * only by a 202 for it, a `submission_failed` for it, or proof from history.
 * Any other refusal, `submission_storage_unavailable` and the 4xx list below
 * included, says nothing about that earlier send: the request may still be
 * queued in front of the API and store the row afterwards, and ams-api answers
 * 409 for a closed or abandoned session before its idempotency lookup, while
 * an abandoned session can be reactivated. Retiring the key there made the next
 * press a second counted submission. So the key is kept, the outcome is
 * reported as unknown, and `resolve` asks the caller to refresh history so a
 * row it may have made shows. Only an old key with no possible row in
 * history is retired (`keptKeyIsOld`, `uncertainRowPresent`).
 */
export type SubmitRefusal = {
  retireKey: boolean;
  probe: boolean;
  message: string;
  resolve?: boolean;
};

export const SUBMIT_NOT_COUNTED_MESSAGE =
  "The judge could not take that submission, and it was not counted. Press Submit to send your code again. If this repeats, contact an invigilator.";
export const SUBMIT_NOT_STORED_MESSAGE =
  "Your code could not be stored, so nothing was submitted. Press Submit to try again.";
export const SUBMIT_TOO_LATE_MESSAGE =
  "The contest ended before your code arrived. It was not counted.";
export const SUBMIT_UNKNOWN_MESSAGE =
  "The exam server did not confirm this submission. Press Submit again in a moment: it will not be counted twice.";

/** Shown, with nothing sent, before a kept key re-sends code that differs
 * from the editor's: a kept key always re-sends the code it was minted with. */
export const SUBMIT_STALE_CONFIRM_MESSAGE =
  "Your earlier submission of this problem was not confirmed. Press Submit again to send that earlier code once more: it cannot be counted twice. The code now in the editor is not sent until the earlier submission is settled.";

/** A kept key's replay the server refused: that request made no row, but an
 * earlier try of the key may still be recorded, so the key is held until the
 * settle window after the last uncertain send is over. Says for how long
 * rather than asking for more presses. */
export function heldKeyMessage(minutesLeft: number): string {
  const minutes = Math.max(1, Math.ceil(minutesLeft));
  return `The exam server refused this earlier submission now, but an earlier try of it may still be recorded. To avoid counting it twice, Submit checks that earlier try for about ${minutes} more minute${minutes === 1 ? "" : "s"}; after that, if it did not count, Submit sends the code in the editor.`;
}

/** A press abandoned because the candidate moved to another problem while
 * its earlier submission was being checked. Shown on the problem it was for. */
export const SUBMIT_SWITCHED_MESSAGE =
  "Nothing was sent: you moved to another problem while this submission was being checked. Press Submit again to send it.";

/** A press under "Send earlier code again" found the earlier submission
 * settled with no row: nothing was sent, and the next press sends the
 * editor's code. */
export const SUBMIT_EARLIER_SETTLED_MESSAGE =
  "Your earlier submission was not recorded, so it will not be sent again. Nothing was sent now: press Submit to send the code in the editor.";

/** A 401 on Submit or Run (D-07). The room rechecks the sign-in at once and,
 * if it has expired, signs out through its one exit, which keeps the drafts
 * and the submission's retry key for the same candidate signing back in.
 *
 * It promises only what is stored (supplemental S4): `unsavedIds` are the
 * problems whose latest code the device refused, so their editor code is
 * named as not saved. A Submit's own code is in its retry record. */
export function signInCheckMessage(
  action: "Submit" | "Run",
  problems: readonly { id: string; title: string }[],
  unsavedIds: readonly string[]
): string {
  const check =
    "The exam server did not accept your sign-in. Checking it again now: if it has expired, you will be asked to sign in again";
  const again = `If this screen stays open, press ${action} again.`;
  const unsaved = problems.filter((p) => unsavedIds.includes(p.id)).map((p) => p.title);
  if (unsavedIds.length === 0) return `${check}, and your code stays on this device. ${again}`;
  const which = unsaved.length
    ? `the code in the editor for ${unsaved.join(", ")}`
    : "some code in the editor";
  const kept =
    action === "Submit"
      ? `The code you submitted stays on this device, but ${which}`
      : `${which[0].toUpperCase()}${which.slice(1)}`;
  return `${check}. ${kept} is not saved on this device. ${again}`;
}

/** What a Submit press sends: the code and, for a multi-file problem, its files. */
export type SendableDraft = {
  language: string;
  source: string;
  sourceFiles?: { path: string; content: string }[];
  entrypoint?: string;
  compilationUnits?: string[];
};

export function sendableDraft(
  language: string,
  source: string,
  workspace: SourceWorkspace | null
): SendableDraft {
  return {
    source,
    language,
    ...(workspace
      ? {
          sourceFiles: workspace.source_files,
          entrypoint: workspace.entrypoint,
          compilationUnits: workspace.compilation_units,
        }
      : {}),
  };
}

/** A kept submission request: the retry record Submit replays. */
export type RetryRecord = SendableDraft & {
  sessionId: string;
  problemLabel: string;
  idempotencyKey: string;
  sentAt?: number;
  lastSentAt?: number;
  before?: string[];
};

/** The stored retry record of one problem, if it is usable and not already
 * acknowledged; null otherwise. */
export function readRetryRecord(
  raw: string | null,
  sessionId: string,
  qId: string,
  acknowledgedKey: string | undefined
): RetryRecord | null {
  try {
    const stored = JSON.parse(raw ?? "null");
    if (
      stored &&
      stored.sessionId === sessionId &&
      stored.problemLabel === qId &&
      typeof stored.language === "string" &&
      typeof stored.source === "string" &&
      (!stored.sourceFiles ||
        (Array.isArray(stored.sourceFiles) &&
          typeof stored.entrypoint === "string" &&
          Array.isArray(stored.compilationUnits) &&
          sourceWorkspaceError({
            source_files: stored.sourceFiles,
            entrypoint: stored.entrypoint,
            compilation_units: stored.compilationUnits,
          }) === null)) &&
      typeof stored.idempotencyKey === "string" &&
      stored.idempotencyKey.length > 0 &&
      stored.idempotencyKey.length <= 64 &&
      stored.idempotencyKey !== acknowledgedKey
    )
      return stored;
  } catch {
    // Malformed stored data has no usable retry identity.
  }
  return null;
}

/** The request a Submit press on `qId` would replay, chosen as the press
 * chooses it: the stored record, else this screen's own key for the problem.
 * The armed label is derived from this, so label and press read one record. */
export function keptRetryRecord(
  storage: Pick<Storage, "getItem"> | null | undefined,
  sessionId: string | null,
  qId: string,
  acknowledged: Record<string, string>,
  held: RetryRecord | null
): RetryRecord | null {
  if (!sessionId) return null;
  const key = `ams_pending_submission:${sessionId}:${qId}`;
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    // Unreadable: a press refuses to send, so nothing is armed either.
    return null;
  }
  const stored = readRetryRecord(raw, sessionId, qId, acknowledged[key]);
  if (stored) return stored;
  return held && held.sessionId === sessionId && held.problemLabel === qId ? held : null;
}

/** Whether a kept request's code differs from what the editor would send. */
export function replayDiffers(kept: SendableDraft, draft: SendableDraft): boolean {
  return (
    kept.language !== draft.language ||
    kept.source !== draft.source ||
    JSON.stringify(kept.sourceFiles ?? null) !== JSON.stringify(draft.sourceFiles ?? null) ||
    kept.entrypoint !== draft.entrypoint
  );
}

/** What a Submit message says about the code: `received` carries the code the
 * exam server has, which may not be the code in the editor. */
export type SubmitMessageOutcome = Exclude<SubmitOutcome, "received"> | { received: SendableDraft };

/** The outcome for the button. "Submitted" is only true of the code that was
 * received: with other code in the editor there is something left to submit. */
export function shownOutcome(
  outcome: SubmitMessageOutcome | undefined,
  editorDraft: () => SendableDraft
): SubmitOutcome {
  if (!outcome) return "failed";
  if (typeof outcome === "string") return outcome;
  return replayDiffers(outcome.received, editorDraft()) ? "notice" : "received";
}

/** The colour of the message above the editor. */
export function submitMessageStatus(outcome: SubmitMessageOutcome | undefined) {
  if (!outcome || outcome === "failed") return "error";
  return outcome === "again" ? "warning" : "info";
}

/** A last Submit that brought no attempt, for the window before "Finish and exit". */
export type FinishSubmitNote = { short: string; sentence: string };

/** `open`: something can still be submitted, so going back helps. */
export function finishSubmitNote(
  problem: string,
  outcome: SubmitMessageOutcome | undefined,
  open: boolean
): FinishSubmitNote | null {
  if (typeof outcome !== "string") return null;
  const last = `Your last Submit for problem ${problem}`;
  // Held back by this page: the server may have this very code already.
  if (outcome === "notice")
    return {
      short: "Nothing sent at the last Submit",
      sentence: `Nothing was sent at your last Submit for problem ${problem}.${open ? " Go back to see why." : ""}`,
    };
  return outcome === "again"
    ? {
        short: "Last Submit not confirmed",
        sentence: `${last} was not confirmed.${open ? " Go back and press Submit again." : ""}`,
      }
    : {
        short: "Last Submit did not go through",
        sentence: `${last} did not go through.${open ? " Go back to see why." : ""}`,
      };
}

/** Whether the next press replays `kept` once its announcement is on screen:
 * announced for this very key, and different from the editor's code. */
export function replayArmed(
  armedKey: string | undefined,
  kept: RetryRecord | null,
  draft: SendableDraft
): boolean {
  return Boolean(
    kept && armedKey && kept.idempotencyKey === armedKey && replayDiffers(kept, draft)
  );
}

/** Added to every outcome of a replay whose code differs from the editor's.
 * `kept`: the earlier key is still kept, so the next press replays it again. */
export function editorNote(kept: boolean): string {
  return kept
    ? " The code now in the editor was not submitted."
    : " The code now in the editor was not submitted. Press Submit to send it.";
}

/**
 * How long to wait before the one replay of a key after an unexplained 503.
 * Sent at once, it met the same overload or restart that refused the first.
 * The server's Retry-After (seconds, in `detail.retry_after`) is honoured up to
 * 5 s, so a press is never held long; without one, about 1.5 s.
 */
export function submitRetryDelayMs(error: { detail?: Record<string, unknown> | null }): number {
  const seconds = error.detail?.retry_after;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.min(5000, seconds * 1000)
    : 1500;
}

/** The submit rate limit, in words: the server's sentence, and how long to
 * wait if it did not say. */
export function rateLimitWait(error: {
  message?: string;
  detail?: Record<string, unknown> | null;
}): string {
  // "Request failed (429)." is this client's filler for a reply with no text.
  const said = error.message && !/^Request failed/.test(error.message) ? error.message : "";
  const seconds = error.detail?.retry_after;
  const wait = /\d/.test(said)
    ? ""
    : typeof seconds === "number" && seconds > 0
      ? ` Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`
      : said
        ? ""
        : " Wait a moment before you try again.";
  return `${said || "You are submitting too quickly."}${wait}`;
}

export function submitRefusal(
  error: {
    status?: number;
    code?: string;
    message?: string;
    detail?: Record<string, unknown> | null;
  },
  earlierUnknown = false,
  /** The contest is over by the room's clock (`endReached`). */
  ended = false
): SubmitRefusal {
  if (error.status === 503) {
    if (error.code === "submission_failed")
      return { retireKey: true, probe: false, message: SUBMIT_NOT_COUNTED_MESSAGE };
    if (error.code !== "submission_storage_unavailable")
      return { retireKey: false, probe: true, message: SUBMIT_UNKNOWN_MESSAGE };
  }
  // No answer, or one that does not say what became of the request.
  const unanswered = !error.status || error.status === 408 || error.status >= 500;
  const refusal =
    error.status === 503
      ? { retireKey: true, probe: false, message: SUBMIT_NOT_STORED_MESSAGE }
      : {
          // A definitive rejection did not create an attempt. Anything else (a
          // 500, a 502, a status this list does not know) is uncertain: keep
          // the key.
          retireKey: [400, 403, 404, 409, 413, 422, 429].includes(error.status ?? 0),
          probe: false,
          // 409 is a contest that is over, or a closed session with a sentence
          // written for a candidate, which is passed through. "Not running" is
          // also said of a contest that was moved or set back, so the clock decides.
          message:
            error.status === 429
              ? `${rateLimitWait(error)} Your code is still in the editor.`
              : unanswered
                ? SUBMIT_UNKNOWN_MESSAGE
                : ended &&
                    error.status === 409 &&
                    /contest (is not running|has ended)/.test(error.message ?? "")
                  ? SUBMIT_TOO_LATE_MESSAGE
                  : error.message || "The submission was not accepted.",
        };
  return refusal.retireKey && earlierUnknown
    ? { retireKey: false, probe: false, message: SUBMIT_UNKNOWN_MESSAGE, resolve: true }
    : refusal;
}

/** A 2xx reply to Submit that names the row it created. Anything else (no
 * body, a body without a uid or a status) leaves the outcome unknown. */
export function isSubmitReceipt(value: unknown): value is { uid: string; status: string } {
  const receipt = value as { uid?: unknown; status?: unknown } | null;
  return (
    typeof receipt?.uid === "string" && receipt.uid !== "" && typeof receipt.status === "string"
  );
}

/**
 * How long after the last send of a kept key an empty history counts as proof
 * that no send of it left a row.
 *
 * ams-api bounds most of what a submit request can wait on before its row
 * commits: 5 s for a database connection (`db_pool_timeout`), and the S3
 * write of the source at 3 s to connect and 5 s to read, two attempts
 * (`storage._S3_TIMEOUTS`), about 25 s in all. The queue send happens after
 * the commit. Two waits are not bounded: queueing for one of the worker's
 * 100 threads, and the session row lock (`with_for_update`, no lock or
 * statement timeout). Five minutes is a wide margin over the bounded part.
 * Measured from the LAST send, because any replay may be the one in flight.
 */
export const SUBMIT_SETTLE_MS = 5 * 60_000;

/** A kept key's sends, as recorded with it. */
export type KeptSends = {
  problemLabel: string;
  language: string;
  /** Server time of the first send; rows older than it are not this key's. */
  sentAt?: number;
  /** Server time of the latest send, set before every POST of the key. */
  lastSentAt?: number;
  /** The problem's rows when the key was minted. */
  before?: unknown;
};

/** Whether every send of this key is older than the settle window. */
export function keptKeyIsOld(request: Partial<KeptSends>, nowMs: number): boolean {
  const last = request.lastSentAt ?? request.sentAt;
  // Strictly after: a request committing at exactly the end of the window is
  // still in it (`uncertainRowPresent` covers the closed interval).
  return typeof last === "number" && nowMs - last > SUBMIT_SETTLE_MS;
}

/** Whether a row stored as `row` may have been sent as `sent`. The room sends C++23
 * as "cpp", and the server may store the C++ standard it chose for that. */
function isSentLanguage(row: string, sent: string): boolean {
  return row === sent || (sent === "cpp" && /^cpp\d+$/.test(row));
}

/**
 * Whether history holds a row that one of this key's sends may have made: the
 * same problem and language, created from the first send (2 s of clock slack)
 * to the end of the settle window after the last one, and not a row the
 * problem already had. Used only to rule a row OUT. The list carries no
 * idempotency key or source, so a row found here cannot be told apart from
 * one another device made, and is never claimed as this send's; keeping the
 * key is what makes a replay safe. Without a recorded send time nothing can
 * be ruled out.
 */
export function uncertainRowPresent(
  rows: readonly { uid: string; problem_label: string; language: string; created_at: string }[],
  request: KeptSends
): boolean {
  const { sentAt } = request;
  if (typeof sentAt !== "number") return true;
  const last = typeof request.lastSentAt === "number" ? request.lastSentAt : sentAt;
  const before = new Set(
    Array.isArray(request.before)
      ? request.before.filter((uid): uid is string => typeof uid === "string")
      : []
  );
  return rows.some((row) => {
    const created = Date.parse(row.created_at);
    return (
      row.problem_label === request.problemLabel &&
      isSentLanguage(row.language, request.language) &&
      !before.has(row.uid) &&
      created >= sentAt - 2000 &&
      created <= last + SUBMIT_SETTLE_MS
    );
  });
}

/**
 * Shown before the first Submit of a problem on a device that is full and has
 * no record of an earlier press: the submissions the server already holds that
 * this page did not send. The list carries no code, so whether the latest one
 * is this code is for the candidate to say. `rows` is null when the list could
 * not be read. Null when there is nothing to say.
 */
export function earlierRowsNotice(
  rows:
    | readonly { uid: string; problem_label: string; status: string; created_at: string }[]
    | null,
  problemLabel: string,
  sentHere: Readonly<Record<string, unknown>>
): string | null {
  if (!rows)
    return "Nothing was sent. This computer's storage is full, and your earlier submissions could not be read from the exam server. If you have not submitted this code before, press Submit again.";
  const latest = rows
    .filter(
      (row) =>
        row.problem_label === problemLabel &&
        // A failed one was not counted.
        row.status.toLowerCase() !== "failed" &&
        !(row.uid in sentHere)
    )
    .reduce((newest, row) => Math.max(newest, Date.parse(row.created_at) || 0), 0);
  if (!latest) return null;
  const at = new Date(latest).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Nothing was sent. The exam server already has a submission of this problem from ${at}. If that was this code, do not submit it again: see Attempts for its result. To submit the code in the editor as a new attempt, press Submit again.`;
}

export function normalizeSubmissionVerdict(attempt: SubmissionAttemptRecord): RunVerdict {
  // Statuses arrive here already normalized by `attempt-adapter`, which is
  // the only thing that should be producing these records.
  if (attempt.status === "QUEUED" || attempt.status === "RUNNING") {
    return attempt.status as RunVerdict;
  }
  const verdict = String(attempt.final_verdict ?? "").toUpperCase();
  switch (verdict) {
    case "AC":
    case "WA":
    case "TLE":
    case "MLE":
    case "RE":
    case "CE":
    case "OLE":
    case "ILE":
    case "SE":
    case "IE":
      return verdict;
    default:
      // "judging never completed", the server's own name for it. This was
      // `attempt.status === "FAILED" ? "IE" : "IE"`, a tautology that dressed
      // an unhandled case up as a considered one.
      return "SE";
  }
}

export function normalizeAttemptForRunResult(attempt: SubmissionAttemptRecord): RunAttempt {
  const status = normalizeSubmissionVerdict(attempt);
  const compileOutput = attempt.compile_output ?? attempt.error_message ?? null;
  const stderr = status !== "AC" ? (attempt.error_message ?? compileOutput) : null;
  return {
    id: attempt.id,
    attempt_no: attempt.attempt_no,
    status,
    runtime_ms: attempt.runtime_ms ?? null,
    memory_kb: attempt.memory_kb ?? null,
    // `SE` alongside `CE`/`IE`: judging that never completed is exactly when
    // whatever the worker did manage to say is worth showing.
    compile_output: status === "CE" || status === "IE" || status === "SE" ? compileOutput : null,
    stderr,
  };
}

/**
 * Refresh the Output panel's run result from a fetched RAW attempts list
 * (runs included). STRICTLY id-keyed: returns the normalized row matching
 * prev.id, else prev unchanged. NO fallback to any other attempt, the old
 * `?? filtered[0]` fallback displayed the newest SUBMISSION in the run panel
 * (repro-proven misattribution). See design 2026-07-04-runresult-crosswrite-fix.
 */
export function resolveRunResultRefresh(
  prev: RunAttempt | null,
  rawAttempts: SubmissionAttemptRecord[]
): RunAttempt | null {
  if (!prev) return prev;
  const match = rawAttempts.find((attempt) => attempt.id === prev.id);
  return match ? normalizeAttemptForRunResult(match) : prev;
}

/**
 * This problem's attempts, newest first.
 *
 * Exported and pure so it can be tested, and so the room has no reason to keep
 * a *stored* per-problem list. It used to keep one, written by `fetchSubmissions`
 * from whatever `activeQ` was when the request was issued, and a request
 * outlives the problem it was issued for. Submitting on A arms a 2s poll;
 * switch to B while it is in flight and A's reply lands and repaints B's
 * Attempts panel with A's history. The stored copy even had a
 * `submissionsListQId` beside it recording which problem it described, but only
 * the Submit button ever consulted it, never the panel that drew the rows.
 *
 * Derived state cannot disagree with the problem on screen, so the whole class
 * of bug goes away rather than being guarded against.
 *
 * `problem_id` here is the contest-problem *label* ("A", "B"), which is what
 * `attempt-adapter` puts there and what `toCandidateQuestion` uses as a
 * question's `id`. An empty label matches nothing: a submission the server
 * could not attribute to a problem must not appear under all of them.
 */
export function attemptsForProblem<T extends SubmissionAttemptRecord>(
  attempts: readonly T[],
  problemLabel: string
): T[] {
  if (!problemLabel) return [];
  return attempts
    .filter((attempt) => attempt.problem_id === problemLabel)
    .sort((a, b) => b.attempt_no - a.attempt_no);
}

export function isTerminalSubmission(attempt: SubmissionAttemptRecord): boolean {
  return !isPendingSubmissionStatus(attempt.status);
}

export function shouldAutoExpandAttempt(
  current: SubmissionAttemptRecord | null | undefined,
  previous: SubmissionAttemptRecord | null | undefined
): boolean {
  if (!current || !isTerminalSubmission(current)) return false;
  if (!previous) return true;
  return (
    previous.id !== current.id ||
    previous.status !== current.status ||
    previous.final_verdict !== current.final_verdict
  );
}
