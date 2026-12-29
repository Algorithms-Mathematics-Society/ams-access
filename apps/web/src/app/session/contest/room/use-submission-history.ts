import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ProctorApiError,
  listMySubmissions,
  SUBMISSION_HISTORY_LIMIT,
  serverNow,
} from "@/lib/proctor-api";
import {
  mergeAttemptTestResults,
  sameAttempts,
  newSubmissionHistory,
  refreshPendingSubmissions,
  refreshSubmissionHistory,
  toAttemptRecords,
  type SubmissionHistory,
} from "../attempt-adapter";
import {
  attemptsForProblem,
  failedPollDelayMs,
  verdictPollDelayMs,
  shouldAutoExpandAttempt,
  type SubmissionAttemptRecord,
} from "../submission-state";
import { type Question } from "../components/questions";

/**
 * The attempts of this session: read from the server, asked again while one is
 * being judged, and shown per problem. `submissionRefreshRef` is the owner of the
 * present session: Submit and the paper load check it, so that an answer for an
 * earlier session changes nothing.
 */
export function useSubmissionHistory(
  sessionId: string | null,
  questions: Question[],
  activeQ: number
) {
  // How often a corrected paper has replaced one with judged attempts.
  const [paperCorrections, setPaperCorrections] = useState(0);
  const [allSubmissionsList, setAllSubmissionsList] = useState<SubmissionAttemptRecord[]>([]);
  const [loadingSubmissions, setLoadingSubmissions] = useState(false);
  const [submissionHistoryStatus, setSubmissionHistoryStatus] = useState<
    "loading" | "available" | "unavailable" | "stale"
  >("loading");
  const [expandedAttemptId, setExpandedAttemptId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, any[]>>({});

  const submissionRefreshRef = useRef<{
    sessionId: string | null;
    active: boolean;
    pending: Promise<void> | null;
    queued: Promise<void> | null;
    accepted: Map<string, SubmissionAttemptRecord>;
    history: SubmissionHistory;
    /** The waiting refresh must read the whole history. */
    queuedFull: boolean;
    /** When the whole history was last read, on the monotonic clock. */
    fullAt: number | null;
    /** Failed reads in a row, and the last one's Retry-After. */
    failures: number;
    retryAfterSeconds: number;
  } | null>(null);

  useEffect(() => {
    const owner = {
      sessionId,
      active: true,
      pending: null,
      queued: null,
      accepted: new Map<string, SubmissionAttemptRecord>(),
      history: newSubmissionHistory(),
      queuedFull: false,
      fullAt: null,
      failures: 0,
      retryAfterSeconds: 0,
    };
    submissionRefreshRef.current = owner;
    return () => {
      owner.active = false;
    };
  }, [sessionId]);

  // `pendingOnly` is the verdict poll: it reads just the rows still being
  // judged, once the whole history has been read.
  const fetchSubmissions = useCallback(
    (pendingOnly = false): Promise<void> => {
      const owner = submissionRefreshRef.current;
      if (!sessionId || !questions[activeQ] || !owner?.active || owner.sessionId !== sessionId) {
        return Promise.resolve();
      }
      const isCurrent = () => owner.active && submissionRefreshRef.current === owner;
      const refresh = (full: boolean): Promise<void> => {
        if (!isCurrent()) return Promise.resolve();
        // The verdict poll says nothing: the word shows only over an empty list.
        if (full) setLoadingSubmissions(true);
        // Defer execution so ownership is installed even if the API call throws.
        owner.pending = Promise.resolve().then(async () => {
          try {
            if (!isCurrent()) return;
            // This session-wide list excludes Runs. Keep their separate polling
            // and results intact; the active problem's history is derived below.
            const narrowed =
              !full &&
              owner.fullAt !== null &&
              (await refreshPendingSubmissions(
                owner.history,
                [...owner.accepted.values()],
                SUBMISSION_HISTORY_LIMIT,
                (label, limit) => listMySubmissions(sessionId, label, limit)
              ));
            if (!isCurrent()) return;
            if (!narrowed) {
              await refreshSubmissionHistory(
                owner.history,
                questions.map((question) => question.id),
                SUBMISSION_HISTORY_LIMIT,
                (label) => listMySubmissions(sessionId, label)
              );
              owner.fullAt = performance.now();
            }
            const attempts = toAttemptRecords([...owner.history.rows.values()]);
            if (!isCurrent()) return;
            owner.failures = 0;
            owner.retryAfterSeconds = 0;
            for (const attempt of attempts) owner.accepted.delete(attempt.id);
            // A GET started before acceptance may not contain the new attempt.
            // Retain the POST receipt until a fresh history response includes it.
            const fresh = [...attempts, ...owner.accepted.values()];
            // An answer without news keeps the list on screen, and the room is not
            // drawn. The poll goes on all the same: see `arm` below.
            setAllSubmissionsList((shown) => (sameAttempts(shown, fresh) ? shown : fresh));
            setTestResults((previous) => mergeAttemptTestResults(previous, attempts));
            setSubmissionHistoryStatus("available");
          } catch (err) {
            if (!isCurrent()) return;
            owner.failures += 1;
            owner.retryAfterSeconds = err instanceof ProctorApiError ? err.retryAfterSeconds : 0;
            setSubmissionHistoryStatus((prev) =>
              prev === "available" || prev === "stale" ? "stale" : "unavailable"
            );
            console.error("Failed to fetch submissions:", err);
          } finally {
            owner.pending = null;
            if (isCurrent() && !owner.queued) setLoadingSubmissions(false);
          }
        });
        return owner.pending;
      };
      if (owner.pending && !pendingOnly) owner.queuedFull = true;
      if (owner.queued) return owner.queued;
      if (owner.pending) {
        // A submission accepted during a GET needs a subsequent GET. Share that
        // follow-up across question switches/poll ticks, and await only that GET
        // so later poll ticks cannot keep the Submit action waiting indefinitely.
        owner.queued ??= owner.pending.then(() => {
          owner.queued = null;
          const full = owner.queuedFull;
          owner.queuedFull = false;
          return refresh(full);
        });
        return owner.queued;
      }
      return refresh(!pendingOnly);
    },
    [sessionId, activeQ, questions]
  );

  /**
   * The active problem's attempts, newest first.
   *
   * Derived, so it cannot disagree with the problem on screen. The old stored
   * version needed a `submissionsListQId` beside it to say which problem it
   * described, and that guard was only ever consulted by the Submit button,
   * never by the panel that rendered the rows.
   */
  const activeQLabel = questions[activeQ]?.id ?? "";
  const activeProblemRef = useRef(activeQLabel);
  activeProblemRef.current = activeQLabel;
  const submissionsList = useMemo(
    () => attemptsForProblem(allSubmissionsList, activeQLabel),
    [allSubmissionsList, activeQLabel]
  );

  // The room holds every problem's history, so moving between problems reads
  // it again only if the last whole read is a minute old or something failed.
  useEffect(() => {
    const owner = submissionRefreshRef.current;
    if (
      owner?.sessionId === sessionId &&
      owner.fullAt !== null &&
      owner.failures === 0 &&
      performance.now() - owner.fullAt < 60_000
    )
      return;
    fetchSubmissions();
  }, [activeQ, sessionId, fetchSubmissions]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    // One read at a time, each scheduled after the last has answered. A read
    // with news replaces the list and so restarts this effect; after any other
    // the next one is set here, with a longer wait after a failure.
    const arm = () => {
      const owner = submissionRefreshRef.current;
      const every = verdictPollDelayMs(
        allSubmissionsList,
        activeQLabel,
        serverNow(),
        owner?.history.unreachable
      );
      if (stopped || !every) return;
      timer = setTimeout(
        () => void fetchSubmissions(true).then(arm),
        owner?.failures
          ? Math.max(every, failedPollDelayMs(owner.failures, owner.retryAfterSeconds))
          : every
      );
    };
    arm();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [allSubmissionsList, activeQLabel, fetchSubmissions]);

  const toggleExpandAttempt = useCallback((attemptId: string) => {
    setExpandedAttemptId((current) => (current === attemptId ? null : attemptId));
  }, []);

  // Rejudging starts only after the corrected paper is out, and thousands of
  // attempts take a while to queue: the read made with the new paper can still
  // get the old verdict, with nothing pending to poll for. Read once more.
  const fetchSubmissionsRef = useRef(fetchSubmissions);
  fetchSubmissionsRef.current = fetchSubmissions;
  useEffect(() => {
    if (!paperCorrections) return;
    const timer = setTimeout(
      () => void fetchSubmissionsRef.current(),
      60_000 + Math.random() * 60_000
    );
    return () => clearTimeout(timer);
  }, [paperCorrections]);

  const prevSubmissionsRef = useRef<SubmissionAttemptRecord[]>([]);
  useEffect(() => {
    if (submissionsList.length > 0) {
      const latest = submissionsList[0];
      const prevLatest = prevSubmissionsRef.current[0];
      if (shouldAutoExpandAttempt(latest, prevLatest)) {
        setExpandedAttemptId(latest.id);
      }
    }
    prevSubmissionsRef.current = submissionsList;
  }, [submissionsList]);

  return {
    submissionRefreshRef,
    activeProblemRef,
    activeQLabel,
    fetchSubmissions,
    allSubmissionsList,
    setAllSubmissionsList,
    submissionsList,
    submissionHistoryStatus,
    loadingSubmissions,
    testResults,
    setTestResults,
    expandedAttemptId,
    toggleExpandAttempt,
    setPaperCorrections,
  };
}
