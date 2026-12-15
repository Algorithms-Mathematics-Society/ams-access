import { signInFailureMessage } from "../../../lib/auth-expired-message.ts";
import { blockedMessage } from "./entry-gate.ts";

/** Why the server refused to authorize setup, in the candidate's words. */
export type SetupRefusal = { message: string; reason?: "too_early" };

/**
 * Candidate wording for a refused `POST /participant/sessions`.
 *
 * ams-api answers with short lower-case sentences ("this contest has ended",
 * "not registered for this contest", "invalid or expired token"). Shown raw
 * under an approval heading they sent candidates to an organizer for an
 * approval that was never the problem. `fallback` is the text already shown
 * for everything else: network failures and unknown answers keep it.
 */
export function setupRefusal(error: unknown, fallback: string): SetupRefusal {
  const { status, message = "" } = (error ?? {}) as { status?: number; message?: string };
  if (status === 401) {
    const text = signInFailureMessage(message);
    return {
      message: /revoked/.test(text) ? text : `${text} Go back to contests and sign in again.`,
    };
  }
  if (status === 409 && /not opened for check-in/.test(message))
    // The same promise the stages make, and the gate now keeps it: see the
    // page's automatic retry once check-in opens.
    return { message: blockedMessage({ kind: "too_early", opensInMs: 0 })!, reason: "too_early" };
  if (status === 409 && /contest has ended/.test(message))
    return { message: "This contest has ended. Entry is closed." };
  if (status === 403 && /not registered/.test(message))
    return {
      message:
        "You are not registered for this contest. Ask your organizer to check your registration.",
    };
  if (status === 403 && /^account is /.test(message))
    return { message: "This account is not active. Contact the organisers." };
  return { message: fallback };
}

/** The heading must name the state the candidate is actually in. */
export function setupGateTitle(gate: { kind: string; reason?: string }): string {
  return gate.kind === "checking"
    ? "Checking permission to start setup"
    : gate.kind === "approval"
      ? "Organizer approval before setup"
      : gate.reason === "too_early"
        ? "Check-in has not opened yet"
        : "Setup cannot start";
}

/** Approval advice belongs only where approval is what is being waited for. */
export function setupGateFooter(kind: string): string {
  return kind === "approval"
    ? "Device checks start only after the server permits entry. Return to Home to wait for automatic approval updates or get help rejoining. Waiting does not pause the contest clock."
    : "Device checks start only after the server permits entry.";
}

/**
 * Delay before the next automatic setup retry of a gate still refused as too
 * early while this page sees check-in open (or has no contest answer): 5, 15,
 * 30 s, then null for good, so a server that keeps refusing is not asked in a
 * loop.
 */
export const tooEarlyRetryDelay = (tries: number): number | null =>
  [5_000, 15_000, 30_000][tries] ?? null;

/** Shown once those retries are spent: no promise of automatic entry. */
export const TOO_EARLY_SPENT =
  "Check-in has not opened yet. Choose Retry entry authorization to ask again.";
