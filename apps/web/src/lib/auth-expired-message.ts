/** What to tell a participant whose request got a 401. The API says
 * "This login has been revoked." for a revoked login; tell them to contact
 * the organisers rather than that their sign-in expired. */
export function signInFailureMessage(detail?: unknown): string {
  return typeof detail === "string" && /revoked/i.test(detail)
    ? "Your login was revoked. Contact the organisers."
    : "Your sign-in has expired.";
}
