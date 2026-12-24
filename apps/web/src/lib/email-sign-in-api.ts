/** The two email sign-in calls. Apart from `proctor-api` so that the screens
 * which never sign anyone in do not carry them. */

import { ProctorApiError, acceptSignIn, request, type LoginResult } from "./proctor-api.ts";

export type EmailCodeRequest = {
  challengeId: string;
  /** Seconds the code still works, and seconds until another can be sent. */
  expiresIn: number;
  resendAfter: number;
};

/** A 200 that is not the server's: a Wi-Fi sign-in page answers everything. */
function unreadableAnswer(): ProctorApiError {
  return new ProctorApiError(
    "The answer did not come from the exam server. Check that this computer is fully connected to the network, then try again.",
    502,
    "BAD_RESPONSE"
  );
}

/** Ask for a one-time code. The answer is the same whether or not the
 * address is registered. */
export async function requestEmailCode(email: string): Promise<EmailCodeRequest> {
  const answer = await request<{
    challenge_id?: unknown;
    expires_in?: unknown;
    resend_after?: unknown;
  } | null>("POST", "/participant/email-code", { email: email.trim() });
  if (typeof answer?.challenge_id !== "string") throw unreadableAnswer();
  return {
    challengeId: answer.challenge_id,
    expiresIn: typeof answer.expires_in === "number" ? answer.expires_in : 600,
    resendAfter: typeof answer.resend_after === "number" ? answer.resend_after : 60,
  };
}

/** Exchange a mailed or staff-issued code for the same token as `studentLogin`. */
export async function emailLogin(challengeId: string, code: string): Promise<LoginResult> {
  const result = await request<LoginResult | null>("POST", "/participant/email-login", {
    challenge_id: challengeId,
    code,
  });
  if (typeof result?.token !== "string" || !result.user) throw unreadableAnswer();
  return acceptSignIn(result);
}
