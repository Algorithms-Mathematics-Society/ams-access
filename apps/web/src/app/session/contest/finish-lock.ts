/**
 * Why the editor is locked once the candidate pressed Finish (D-02, V21).
 *
 * Connectivity has not locked the editor since f429a66, so a finishing or
 * finished session is the only lock left without its own sentence. It used to
 * fall through to "We can't reach the exam server", next to a footer saying
 * Connected. The finish receipt carries the detail; this line says the same
 * thing in one sentence, for every receipt state (PR #536: only "submitted"
 * is a confirmed finish), without claiming the candidate finished or that
 * anything is still going on when neither is true.
 */
const NOTICE: Record<string, string> = {
  submitting: "You are finishing this session.",
  submitted: "You finished this session.",
  closed: "Your session closed with the contest.",
  terminated: "An invigilator ended this session.",
  running: "The server closed your session.",
};

export function finishLockNotice(state: string): string {
  return `${NOTICE[state] ?? "Your finish is not confirmed."} Editing is closed.`;
}
