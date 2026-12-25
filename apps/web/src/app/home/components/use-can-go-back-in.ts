import { useEffect, useReducer, useRef } from "react";
import { serverNow, type ProctorSession } from "@/lib/proctor-api";
import { getContestEntryState } from "./utils";
import type { ActiveSession, InvitedContest, ResumeVerificationState } from "./types";

/** When the saved session ends, as the server said when it was verified. */
export type SessionWindow = Pick<ProctorSession, "phase" | "ends_at">;

type Facts = {
  session: ActiveSession | null;
  verification: ResumeVerificationState;
  approvalUnavailable: boolean;
  /** A pressed Resume is checking the session. */
  busy: boolean;
  window: SessionWindow | null;
  /** The contest of that session, once the list has loaded. */
  contest: InvitedContest | undefined;
};

function canGoBackIn(facts: Facts, now: number): boolean {
  const { session, verification, approvalUnavailable, window, contest } = facts;
  if (!session || verification !== "verified" || approvalUnavailable) return false;
  // Pressing only asks about the request again.
  const request = String(session.resume_request_status ?? "").toUpperCase();
  if (["PENDING", "REJECTED", "EXPIRED"].includes(request)) return false;
  // The server can keep a session active after its contest is over.
  if (window?.phase === "ended") return false;
  if (window?.ends_at && now >= Date.parse(window.ends_at)) return false;
  return !contest || getContestEntryState(contest, now).canEnter;
}

/**
 * Whether Resume leads back into the contest right now. The main button, the
 * sentence beside it and the contest's own card all follow this one answer,
 * which changes by itself when the contest ends while Home is open. While a
 * pressed Resume checks the session, the last answer stays, so that no button
 * changes colour under the pointer.
 */
export function useCanGoBackIn(facts: Facts): boolean {
  const { session, verification, approvalUnavailable, busy, window, contest } = facts;
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const last = useRef(false);
  if (!busy) last.current = canGoBackIn(facts, serverNow());
  const answer = last.current;
  useEffect(() => {
    if (busy || verification !== "verified") return;
    const latest = { session, verification, approvalUnavailable, busy, window, contest };
    const timer = setInterval(() => {
      if (canGoBackIn(latest, serverNow()) !== answer) refresh();
    }, 1000);
    return () => clearInterval(timer);
  }, [answer, session, verification, approvalUnavailable, busy, window, contest]);
  return answer;
}
