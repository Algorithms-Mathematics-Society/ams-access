export const STORAGE_KEYS = {
  ACTIVE_SESSION: "ams_active_session",
  UNLOCKED_CONTESTS: "ams_unlocked_contests",
  DEVICE_ID: "ams_device_id",
  // The contest the slip was issued for, and who the slip belongs to. Sign-in
  // is by printed slip now: candidates have no mailbox the platform can
  // reach, and an email address was never an identifier this system had.
  ACTIVE_CONTEST: "ams_active_contest",
  ACTIVE_CONTEST_TITLE: "ams_active_contest_title",
  DISPLAY_NAME: "ams_display_name",
  // The session just finished. `ACTIVE_SESSION` is cleared at exit teardown,
  // correctly, it is no longer active, but the results screen still needs to
  // know which session's submissions to show, and it opens *after* that.
  LAST_SESSION: "ams_last_session",
  // The capability for the signed-in participant support conversation. It is
  // cleared with participant auth; logged-out one-shot drafts use a separate key.
  SUPPORT_CONVERSATION: "ams_support_conversation_v1",

  // The camera the candidate picked, by deviceId.
  //
  // Onboarding used to open whatever the OS called the default, which on a
  // Windows-Hello laptop is often the infrared sensor: a grey, near-black
  // image the face check can never pass. Settings had a picker whose value
  // was read by nothing. One key, honoured everywhere a camera is opened.
  PREFERRED_CAMERA: "ams_preferred_camera",

  THEME: "ams_theme",

  // Why the room signed the participant out (sessionStorage, read once by
  // the login page), e.g. "revoked" when staff revoked this login.
  LOGIN_NOTICE: "ams_login_notice",
  /** The student's own test cases, in the window's storage: see `kept-cases.ts`. */
  OWN_CASES: "ams_own_cases",
} as const;

/** Presentation only. The server still authorizes any new exam entry. */
export const finishedContestKey = (participantId: string, contestId: string) =>
  `ams_finished_contest:${participantId}:${contestId}`;

/** Whether the server closed that session because its contest was over (see `finishReceiptView`).
 * It goes on with such a session by itself when the contest gets more time. Marks of 6.3.0
 * and older do not say it. */
export function closedWithContest(mark: string): boolean {
  try {
    return JSON.parse(mark)?.ended === "closed";
  } catch {
    return false;
  }
}
