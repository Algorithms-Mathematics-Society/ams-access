/**
 * What the email sign-in screen shows, as a plain state machine.
 *
 * Kept apart from the component so every path a candidate can be on (wrong
 * code, expired code, no network, server too busy) can be tested without a
 * browser. Times are readings of `performance.now()`: changing the computer's
 * clock does not move a countdown. The server alone decides whether a code is
 * good; the expiry and the count of tries here only say so sooner.
 */

import { trimUnseen } from "./slip-format.ts";
import { describeUnreachable } from "../../../lib/network-error.ts";
import type { EmailCodeRequest } from "../../../lib/email-sign-in-api.ts";
import type { ProctorApiError } from "../../../lib/proctor-api.ts";

/** The server ends a request after this many wrong codes. */
const MAX_TRIES = 5;
/** Seconds between two emails. A longer wait means the hourly limit. */
const COOLDOWN = 60;
/** Seconds to pause after a 429 that does not say how long. */
const DEFAULT_WAIT = 5;

export type EmailSignInMessage = {
  text: string;
  /** Marks the field the message is about. */
  field?: "email" | "code";
  /** `host · CODE`, for whoever is helping. */
  diagnostic?: string;
};

export type EmailSignInState = {
  step: "email" | "code";
  email: string;
  code: string;
  challenge: { id: string; expiresAt: number; minutes: number } | null;
  /** The server has been asked more than once for this address. */
  resent: boolean;
  /** The address is out of emails for a while, so the last request sent none. */
  limited: boolean;
  wrongTries: number;
  /** When another email may be asked for, and another code tried. */
  sendAfter: number;
  checkAfter: number;
  /** The part of `sendAfter` that is this network's limit, not the address's. */
  sendLimitedUntil: number;
  pending: "send" | "check" | null;
  message: EmailSignInMessage | null;
  /** Moves the keyboard to a field each time `count` changes. */
  focus: { field: "email" | "code"; count: number };
};

type Failure = Pick<
  ProctorApiError,
  "status" | "code" | "message" | "detail" | "retryAfterSeconds"
>;

export type EmailSignInEvent =
  | { type: "email" | "code"; value: string }
  | { type: "invalid"; field: "email" | "code"; text: string }
  | { type: "sending" | "checking" | "change-email" }
  | { type: "sent"; request: EmailCodeRequest; now: number }
  | { type: "send-failed" | "check-failed"; error: Failure; now: number };

export function initialEmailSignIn(): EmailSignInState {
  return {
    step: "email",
    email: "",
    code: "",
    challenge: null,
    resent: false,
    limited: false,
    wrongTries: 0,
    sendAfter: 0,
    checkAfter: 0,
    sendLimitedUntil: 0,
    pending: null,
    message: null,
    focus: { field: "email", count: 0 },
  };
}

function failureMessage(error: Failure): EmailSignInMessage {
  if (error.status !== 0) return { text: error.message };
  const { message, diagnostic } = describeUnreachable({
    code: error.code,
    apiBase: error.detail?.api_base,
  });
  return { text: message, diagnostic };
}

const limitEnd = (error: Failure, now: number) => {
  const wait = error.retryAfterSeconds || (error.status === 429 ? DEFAULT_WAIT : 0);
  return wait > 0 ? now + wait * 1000 : 0;
};

export function reduceEmailSignIn(
  state: EmailSignInState,
  event: EmailSignInEvent
): EmailSignInState {
  const focusOn = (field: "email" | "code") => ({ field, count: state.focus.count + 1 });
  switch (event.type) {
    case "email":
      return { ...state, email: event.value };
    case "code":
      return { ...state, code: event.value };
    case "invalid":
      return {
        ...state,
        message: { text: event.text, field: event.field },
        focus: focusOn(event.field),
      };
    case "sending":
      return { ...state, pending: "send", message: null };
    case "checking":
      return { ...state, pending: "check", message: null };
    case "change-email":
      return {
        ...state,
        step: "email",
        code: "",
        challenge: null,
        resent: false,
        wrongTries: 0,
        sendAfter: state.sendLimitedUntil,
        pending: null,
        message: null,
        focus: focusOn("email"),
      };
    case "sent":
      return {
        ...state,
        step: "code",
        // A resend repeats the same code while it lasts, so a half-typed one
        // stays. One that was refused does not.
        code: state.wrongTries > 0 ? "" : state.code,
        challenge: {
          id: event.request.challengeId,
          expiresAt: event.now + event.request.expiresIn * 1000,
          minutes: Math.max(1, Math.floor(event.request.expiresIn / 60)),
        },
        resent: state.step === "code",
        limited: event.request.resendAfter > COOLDOWN,
        wrongTries: 0,
        sendAfter: event.now + event.request.resendAfter * 1000,
        pending: null,
        message: null,
        focus: focusOn("code"),
      };
    case "send-failed": {
      const until = limitEnd(event.error, event.now);
      return {
        ...state,
        // The code already sent, if any, still works.
        sendAfter: Math.max(state.sendAfter, until),
        sendLimitedUntil: Math.max(state.sendLimitedUntil, until),
        pending: null,
        message: failureMessage(event.error),
        focus: focusOn(state.step),
      };
    }
    case "check-failed": {
      if (event.error.status !== 401) {
        return {
          ...state,
          checkAfter: Math.max(state.checkAfter, limitEnd(event.error, event.now)),
          pending: null,
          message: failureMessage(event.error),
          focus: focusOn("code"),
        };
      }
      return {
        ...state,
        wrongTries: state.wrongTries + 1,
        pending: null,
        message: {
          text: `${event.error.message} Check it against the newest email, or send a new code.`,
          field: "code",
        },
        focus: focusOn("code"),
      };
    }
  }
}

/** Why the current request can no longer sign anyone in, or null if it can. */
export function codeSpent(state: EmailSignInState, now: number): "expired" | "tries" | null {
  if (!state.challenge) return null;
  if (state.wrongTries >= MAX_TRIES) return "tries";
  return now >= state.challenge.expiresAt ? "expired" : null;
}

export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

export function waitLabel(seconds: number): string {
  return seconds > 60 ? `${Math.ceil(seconds / 60)} min` : `${seconds}s`;
}

/**
 * The digits of whatever was typed or pasted.
 *
 * Spaces and dashes go: staff read their code out as two groups of five. From
 * a pasted sentence only the code is taken, not the other numbers in it.
 * Nothing typed is cut off, because one field takes two lengths.
 */
export function codeFromText(text: string): string {
  if (/[^\d\s\p{Pd}]/u.test(text)) {
    // No lookbehind: the oldest supported macOS webview cannot parse one.
    const code = /(?:^|\D)(\d{8}|\d{10}|\d{5}[\s\p{Pd}]\d{5})(?!\d)/u.exec(text);
    if (code) return code[1].replace(/\D/g, "");
  }
  return text.replace(/\D/g, "");
}

/** An emailed code has 8 digits and one from staff has 10. Anything else is
 * unfinished or mistyped, and would only use up one of the few tries. */
export const isWholeCode = (code: string): boolean => code.length === 8 || code.length === 10;

/** The address as it is sent: without spaces and invisible characters around it. */
export const plainEmail = trimUnseen;

/** What is wrong with an address, or null. Only the server knows if it is registered, and
 * it does not say so: a slip that no address can have would end in waiting for a code. */
export function emailProblem(email: string): string | null {
  const address = plainEmail(email);
  if (!address) return "Enter your email address.";
  return /^[^\s@,;:<>\p{Cf}]+@[^\s@,;:<>\p{Cf}]+\.[^\s@,;:<>\p{Cf}.]+$/u.test(address)
    ? null
    : "Enter your full email address, for example name@college.edu.";
}
