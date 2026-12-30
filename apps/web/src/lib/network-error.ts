/**
 * What to say when there was no HTTP response at all.
 *
 * `ProctorApiError` reports these as status 0, and the login screen collapsed
 * both of them into one sentence: "Cannot reach the exam server. Check the
 * network, or ask an invigilator."
 *
 * Two things were wrong with that. It names a remedy that was incorrect in the
 * incident that produced this module (the network was healthy; the app was
 * calling `http://localhost:8080`, which nothing was serving), and it never
 * says which host was called, which is the single fact that ends the
 * diagnosis. An invigilator holding that message has no way to tell a wrong
 * host from a dead DNS from a stale firewall allowlist from a real outage.
 *
 * Pure so it can be unit tested, following the precedent in
 * `violation-queue-core.ts` and `session-clock.ts`.
 */

import { dateTimeFormatter } from "./date-time-format.ts";

export type UnreachableInput = {
  /** `ProctorApiError.code`: "TIMEOUT", "UNREACHABLE" or "BAD_RESPONSE". */
  code: string;
  /** `ProctorApiError.detail.api_base`. Typed loose because it crosses an
   * `unknown` boundary and this runs inside a catch block. */
  apiBase?: unknown;
};

export type UnreachableDescription = {
  /** The sentence the candidate reads. Calm, and never wrong. */
  message: string;
  /**
   * The line beneath it, for whoever is helping. `host · CODE`.
   *
   * The host is not a secret: it is in the binary, in the CSP and in DNS.
   * What it buys is that `localhost:8080 · UNREACHABLE` and
   * `api.amsaccess.com · TIMEOUT` are visibly different problems, and only
   * the second is one where checking the network is sound advice.
   */
  diagnostic: string;
};

const TIMEOUT_MESSAGE =
  "The exam server did not respond in time. Wait a moment and try again, or ask an invigilator.";

// Deliberately without "Check the network". A connection refused by a host
// that resolved is not a network fault, and that instruction is what sent an
// invigilator to the router while the real cause sat in the app's own config.
const UNREACHABLE_MESSAGE = "Cannot reach the exam server. Ask an invigilator.";

/** Something else answered: a Wi-Fi sign-in page answers everything. Here the
 * network of this computer is the thing to look at. */
export const BAD_RESPONSE_MESSAGE =
  "The answer did not come from the exam server. Check that this computer is fully connected to the network, then try again.";

/** Every secure connection fails on a computer that starts in 2015 because the battery
 * of its clock is empty, and nobody looks at the date. A date more than a day before
 * the day of this build is wrong. One in the future is not known here, and not blamed. */
function wrongDateMessage({ now, built }: Clock): string | null {
  if (!(now < Date.parse(built ?? "") - 24 * 60 * 60 * 1000)) return null;
  const date = dateTimeFormatter({ day: "numeric", month: "long", year: "numeric" }).format(now);
  return `This computer's date is wrong: it says ${date}. Set the date and time, or ask an invigilator to do it, then try again.`;
}

type Clock = { now: number; built?: string };

const MESSAGES: Record<string, string> = {
  TIMEOUT: TIMEOUT_MESSAGE,
  BAD_RESPONSE: BAD_RESPONSE_MESSAGE,
};

/** `host:port` for the base we tried, or null if it is not usable. */
function hostOf(apiBase: unknown): string | null {
  if (typeof apiBase !== "string" || apiBase.trim() === "") return null;
  try {
    return new URL(apiBase).host || null;
  } catch {
    return null;
  }
}

export function describeUnreachable(
  input: UnreachableInput,
  clock: Clock = { now: Date.now(), built: process.env.NEXT_PUBLIC_BUILD_DATE }
): UnreachableDescription {
  const message = MESSAGES[input.code] ?? wrongDateMessage(clock) ?? UNREACHABLE_MESSAGE;
  const host = hostOf(input.apiBase);
  const code = input.code.trim();

  // Never throws and never returns an empty string: this runs on the error
  // path, so it must not become the error.
  const diagnostic = host && code ? `${host} · ${code}` : (host ?? code);

  return { message, diagnostic };
}
