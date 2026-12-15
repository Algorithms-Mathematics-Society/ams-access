/**
 * Why the editor is locked once the candidate pressed Finish (D-02).
 *
 * Connectivity has not locked the editor since f429a66, so a finishing or
 * finished session is the only lock left without its own sentence. It used to
 * fall through to "We can't reach the exam server", next to a footer saying
 * Connected. The finish receipt carries the detail; this line only says why
 * the editor stopped.
 */
export function finishLockNotice(state: string): string {
  return state === "submitted" || state === "closed"
    ? "You finished this session. Editing is closed."
    : "You are finishing this session. Editing is closed.";
}
