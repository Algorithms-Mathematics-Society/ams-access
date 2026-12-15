/**
 * Blocked-application incidents (`/participant/sessions/{id}/incidents`).
 *
 * The process scan starts when the room is ready, which can be before the
 * room knows its session id. A scan in that gap used to post to
 * `/sessions/unregistered/incidents` (refused by the server) and then
 * remember the application as already reported, so the incident never
 * reached the session (V-16). Here an incident is marked reported only once
 * the server accepted it for a real session:
 *
 * - before the session id exists, what the scan saw is held, and delivered
 *   once under the first session that arrives (an application that was
 *   closed again in the meantime is delivered as started, then resolved);
 * - a failed delivery is tried again by the next scan;
 * - a different session starts from nothing: what was held or reported for
 *   one session is never sent under another.
 */
export type IncidentPost = (session: string, category: string, message: string) => Promise<boolean>;

export function createBlockedAppIncidents() {
  let owner: string | null = null;
  // What the server holds as started for `owner` ("" when nothing is).
  let reported = "";
  let held: { detail: string; message: string } | null = null;
  let inFlight = false;

  /** One scan's observation: `detail` is "" when nothing listed is running. */
  return async function sync(
    session: string | null,
    detail: string,
    message: string,
    post: IncidentPost
  ): Promise<void> {
    if (!session) {
      if (detail && owner === null) held = { detail, message };
      return;
    }
    if (inFlight) return;
    if (session !== owner) {
      // The first session takes what was held before it existed; a later
      // one (the session was replaced) starts clean.
      if (owner !== null) held = null;
      owner = session;
      reported = "";
    }
    inFlight = true;
    const send = (category: string, text: string) =>
      post(session, category, text).catch(() => false);
    try {
      if (held && held.detail !== detail) {
        // Seen before the session existed and gone since: started, then resolved.
        if (!(await send("blocked_app_started", held.message))) return;
        reported = held.detail;
      }
      held = null;
      if (detail === reported) return;
      if (reported) {
        if (!(await send("blocked_app_resolved", reported))) return;
        reported = "";
      }
      if (detail && (await send("blocked_app_started", message))) reported = detail;
    } finally {
      inFlight = false;
    }
  };
}
