/** Public login help uses only bundled guidance and explicitly allowlisted metadata. */
export const LOGIN_SUPPORT_URL = "https://amsaccess.com/contact?source=access-login";
export const LOGIN_SUPPORT_EMAIL = "team@amshq.in";

export const LOGIN_HELP_TOPICS = {
  missing: {
    label: "Credentials not received",
    guidance:
      "Check your registration email and spam folder, or your printed sign-in slip. Ask your contest organizer or invigilator to verify your registration and reissue your details.",
  },
  rejected: {
    label: "Credentials not accepted",
    guidance:
      "Use the Login ID and password issued for this contest. If you received replacement details, use those. If they still fail, ask your organizer to verify them; avoid repeated guesses.",
  },
  connection: {
    label: "Server or connection problem",
    guidance:
      "A connection error does not tell us whether the problem is on your device or the server. Wait a moment before retrying. You can contact AMS support from another connected device.",
  },
  other: {
    label: "Something else",
    guidance:
      "Describe what you were trying to do and what happened. Include your contest name when contacting support. Do not share your password.",
  },
} as const;
export type LoginHelpTopic = keyof typeof LOGIN_HELP_TOPICS;

const RESULTS = {
  timeout: "The exam server did not respond in time (TIMEOUT).",
  unreachable: "The app could not reach the exam server (UNREACHABLE).",
  badResponse:
    "Something other than the exam server answered, for example a Wi-Fi sign-in page (BAD_RESPONSE).",
  unknown: "Sign-in did not complete. See the sign-in screen for the message.",
  none: "No sign-in error recorded.",
};

export function loginHelpError(
  diagnostic: unknown,
  hasError: boolean,
  status?: number | null
): string {
  // Never include the server's free-form message or an arbitrary host/URL.
  const code = typeof diagnostic === "string" ? diagnostic.split(" · ").at(-1) : null;
  if (code === "TIMEOUT") return RESULTS.timeout;
  if (code === "UNREACHABLE") return RESULTS.unreachable;
  if (code === "BAD_RESPONSE") return RESULTS.badResponse;
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599)
    return `Sign-in failed with status ${status}.`;
  return hasError ? RESULTS.unknown : RESULTS.none;
}

/** By `navigator.platform`: the app's window calls itself "AMS Access" in the user agent. */
export function coarseLoginPlatform(platform: string): string {
  if (/^Win/i.test(platform)) return "Windows";
  if (/^Mac/i.test(platform)) return "macOS";
  if (/^Linux/i.test(platform)) return "Linux";
  return "Unavailable";
}

const TITLE = "AMS Access sign-in help";

export function buildLoginHelpSummary(input: {
  version: unknown;
  platform: string;
  diagnostic: unknown;
  hasError: boolean;
  /** HTTP status of the last failed try, 0 without an answer. */
  status?: number | null;
  topic: LoginHelpTopic;
  openedAt: Date;
}): string {
  const version =
    typeof input.version === "string" &&
    /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][a-zA-Z0-9.-]{1,40})?$/.test(input.version)
      ? input.version
      : "Unavailable";
  const time = Number.isFinite(input.openedAt.getTime())
    ? input.openedAt.toISOString()
    : "Unavailable";
  return [
    TITLE,
    `Topic: ${LOGIN_HELP_TOPICS[input.topic]?.label ?? LOGIN_HELP_TOPICS.other.label}`,
    `App version: ${version}`,
    `Platform (browser-reported): ${coarseLoginPlatform(input.platform)}`,
    `Help opened (device time, UTC): ${time}`,
    `Last sign-in result: ${loginHelpError(input.diagnostic, input.hasError, input.status)}`,
  ].join("\n");
}

export const MAX_MESSAGE = 4000;

const oneOf = (texts: string[]) =>
  `(?:${texts.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
/** What `buildLoginHelpSummary` returns, wherever it stands in a text, word for word. */
const SUMMARY = new RegExp(
  "\\s*" +
    [
      TITLE,
      `Topic: ${oneOf(Object.values(LOGIN_HELP_TOPICS).map(({ label }) => label))}`,
      "App version: \\S+",
      "Platform \\(browser-reported\\): (?:Windows|macOS|Linux|Unavailable)",
      "Help opened \\(device time, UTC\\): \\S+",
      `Last sign-in result: (?:Sign-in failed with status \\d{3}\\.|${oneOf(Object.values(RESULTS))})`,
    ].join("\\n") +
    "\\s*",
  "g"
);

const ownWords = (message: string) => message.replace(SUMMARY, "\n\n").trim();

/** What a student may write so that the longest lines still fit behind it. */
const MAX_OWN_WORDS = 3500;

/** How long this text may be with the lines still to come. Lines of the try before,
 * which the text shows, do not count. */
export const messageLimit = (message: string) =>
  Math.min(MAX_MESSAGE, MAX_OWN_WORDS + message.length - ownWords(message).length);

/**
 * The student's words, then `lines`: once, and never cut to make room.
 *
 * An edited request shows the lines of the try before in its text. The new ones
 * take their place; whatever the student wrote around them stays.
 */
export function withAttached(message: string, lines: string): string {
  const own = ownWords(message);
  const tail = `\n\n${lines}`;
  return own.slice(0, MAX_MESSAGE - tail.length) + tail;
}

/** The help topic of the last failure. Only a 401 says the details were wrong:
 * a busy server (429, 5xx) must not read as "Credentials not accepted". */
export function loginHelpTopic(status: number | null): LoginHelpTopic {
  return status === 0 ? "connection" : status === 401 ? "rejected" : "other";
}
