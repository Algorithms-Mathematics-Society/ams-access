/** Home, when this device cannot store the session's details. */
export const STORAGE_FULL_NOTE =
  "This computer's storage is full. You can still resume, and your code is saved on the server while you work. Tell your invigilator.";

/** Candidate wording follows an acknowledged server state, never elapsed time. */
export function approvalMessage(
  status: string | undefined,
  reviewNote?: string | null,
  surface: "home" | "setup" = "home"
): string {
  const setup = surface === "setup";
  const checkLabel = setup ? "Check approval status" : "Resume";
  switch (status?.toUpperCase()) {
    case "PENDING":
      return setup
        ? "Re-entry request received. Choose Check approval status to see the organizer’s decision. You do not need to send another request."
        : "Re-entry request received. Waiting for organizer approval. Status refreshes automatically; you do not need to send another request.";
    case "APPROVED":
      return `Re-entry approved. Choose ${setup ? "Continue to setup" : "Resume"} to run the required setup checks and rejoin.`;
    case "REJECTED":
      return `The organizer declined this re-entry request.${reviewNote?.trim() ? ` ${reviewNote.trim()}` : " Ask your invigilator for help."}`;
    case "EXPIRED":
      return `This re-entry request expired. Choose ${checkLabel} to check whether a new request is allowed.`;
    case "CONSUMED":
      return `Approval was used. Choose ${checkLabel} to verify your current session before continuing.`;
    default:
      return "The current approval decision is unavailable. Ask your invigilator for help.";
  }
}

export function approvalLabel(status: string | undefined, unavailable: boolean): string {
  if (unavailable) return "Status unavailable";
  switch (status?.toUpperCase()) {
    case "PENDING":
      return "Approval pending";
    case "APPROVED":
      return "Approved to rejoin";
    case "REJECTED":
      return "Request declined";
    case "EXPIRED":
      return "Request expired";
    case "CONSUMED":
      return "Approval used";
    default:
      return "Session verified";
  }
}

export function acceptedRequestTime(value?: string): string | null {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
