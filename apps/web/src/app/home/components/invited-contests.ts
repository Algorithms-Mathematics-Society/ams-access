import type { ContestSummary } from "@/lib/proctor-api";
import type { InvitedContest } from "./types";

/** Home's contest list in the query cache. The launch screen fills it in advance. */
export const INVITED_CONTESTS_KEY = "contests:invited";

/** The participant API's contest shape, in the one the home UI already reads.
 *
 * An adapter rather than a rewrite: `ContestCards` and its siblings are
 * ~7,000 lines of working UI whose only problem was where the data came
 * from. Changing that in one function is a much smaller thing to get wrong. */
export function toInvitedContest(contest: ContestSummary): InvitedContest {
  return {
    id: contest.uid,
    title: contest.title,
    description: contest.description || null,
    start_at: contest.starts_at,
    end_at: contest.ends_at,
    status: contest.status,
    org_name: contest.organization_name,
    question_count: contest.problems.length,
    verification_window_minutes: contest.verification_window_minutes,
    // Dropped here until now, so the practice card and the graded card were
    // indistinguishable, a candidate had no way to tell which one counted.
    is_practice: contest.is_practice,
  };
}
