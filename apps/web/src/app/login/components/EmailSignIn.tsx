"use client";

/** Email first: one address, one code: 8 digits from the email, or 10 from staff. The rules live in `email-sign-in.ts`. */

import { useEffect, useReducer, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

import { emailLogin, requestEmailCode } from "@/lib/email-sign-in-api";
import { ProctorApiError, type LoginResult } from "@/lib/proctor-api";
import {
  codeFromText,
  codeSpent,
  emailProblem,
  initialEmailSignIn,
  isWholeCode,
  plainEmail,
  reduceEmailSignIn,
  secondsLeft,
  waitLabel,
} from "./email-sign-in";
import styles from "../login.module.css";

const CONTROL_HEIGHT = "calc(var(--spacing-10) + var(--spacing-1))";

const SPENT_TEXT = {
  expired: "This code has expired. Send a new one.",
  tries: "That was 5 wrong codes, so this code has stopped working. Send a new one.",
};

export function EmailSignIn({
  notice,
  onSignedIn,
  onUnavailable,
  onUpgrade,
  onUnreachable,
  onProblem,
  onUsePassword,
}: {
  /** Something to say before they start, such as a revoked login. */
  notice: string | null;
  onSignedIn: (result: LoginResult) => void;
  /** The server has email sign-in switched off. */
  onUnavailable: () => void;
  onUpgrade: (error: ProctorApiError) => void;
  onUnreachable: (error: ProctorApiError) => void;
  /** The last failure, for a help request; null when a new try starts. */
  onProblem: (error: ProctorApiError | null) => void;
  onUsePassword: () => void;
}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(reduceEmailSignIn, undefined, initialEmailSignIn);
  const [now, setNow] = useState(() => performance.now());
  const input = useRef<HTMLInputElement>(null);
  // State updates are not synchronous: a second press can run before the
  // button rerenders. One request at a time, owned through navigation.
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const { step, challenge, message, pending } = state;
  useEffect(() => {
    if (step === "code") router.prefetch("/home");
  }, [step, router]);
  const sendWait = secondsLeft(state.sendAfter, now);
  const checkWait = secondsLeft(state.checkAfter, now);
  const spent = codeSpent(state, now);
  const ticking = sendWait > 0 || checkWait > 0 || (challenge !== null && !spent);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(timer);
  }, [ticking]);

  useEffect(() => {
    if (state.focus.count === 0) return;
    input.current?.focus();
    input.current?.select();
  }, [state.focus.count]);

  async function attempt(kind: "send" | "check", action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    onProblem(null);
    dispatch({ type: kind === "send" ? "sending" : "checking" });
    try {
      await action();
    } catch (caught) {
      inFlight.current = false;
      if (!mounted.current) return;
      const error =
        caught instanceof ProctorApiError
          ? caught
          : new ProctorApiError("Something went wrong signing in. Try again, or ask staff.", 500);
      const time = performance.now();
      setNow(time);
      dispatch({ type: `${kind}-failed`, error, now: time });
      onProblem(error);
      if (error.status === 404) onUnavailable();
      else if (error.needsUpgrade) onUpgrade(error);
      else if (error.status === 0) onUnreachable(error);
    }
  }

  function send() {
    if (performance.now() < state.sendAfter) return;
    const problem = emailProblem(state.email);
    if (problem) {
      dispatch({ type: "invalid", field: "email", text: problem });
      return;
    }
    void attempt("send", async () => {
      const request = await requestEmailCode(plainEmail(state.email));
      inFlight.current = false;
      if (!mounted.current) return;
      const time = performance.now();
      setNow(time);
      dispatch({ type: "sent", request, now: time });
    });
  }

  function check() {
    if (!challenge || performance.now() < state.checkAfter) return;
    if (!isWholeCode(state.code)) {
      dispatch({
        type: "invalid",
        field: "code",
        text: "Enter the whole code: 8 digits from the email, or 10 digits from staff.",
      });
      return;
    }
    // Stays in flight on success: the screen is on its way to Home.
    void attempt("check", async () => onSignedIn(await emailLogin(challenge.id, state.code)));
  }

  const sends = step === "email" || spent !== null;
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sends) send();
    else check();
  }

  // Once a code is spent, "that code is wrong" is not the useful sentence.
  const stale = spent !== null && message?.field === "code";
  // The notice gives way to whatever their first try leads to.
  const untouched = state.focus.count === 0 && pending === null;
  const shown =
    message && !stale
      ? message
      : spent && pending === null
        ? { text: SPENT_TEXT[spent] }
        : untouched && notice
          ? { text: notice }
          : null;
  const diagnostic = message && !stale ? message.diagnostic : undefined;
  const errorId = shown ? "email-sign-in-error" : undefined;
  const wait = sends ? sendWait : checkWait;
  const primaryLabel =
    pending === "check"
      ? "Signing in…"
      : pending === "send"
        ? "Sending…"
        : wait > 0
          ? sends && step === "code"
            ? `Send a new code in ${waitLabel(wait)}`
            : `Try again in ${waitLabel(wait)}`
          : !sends
            ? "Sign in"
            : step === "code"
              ? "Send a new code"
              : "Send code";

  const inputProps = {
    ref: input,
    className: styles.fieldInput,
    autoCapitalize: "none",
    autoCorrect: "off",
    spellCheck: false,
    // The button is off while a request runs; the text must not change under it.
    readOnly: pending !== null,
    "aria-invalid": message?.field === step || undefined,
    required: true,
  } as const;

  return (
    <VStack gap={6}>
      <VStack gap={2}>
        <Heading level={1} id="login-heading">
          Sign in
        </Heading>
        {/* Always mounted, so the change of step is read out. */}
        <Text as="p" color="secondary" role="status" id="email-sign-in-step">
          {step === "email" || !challenge
            ? "Enter the email you registered with. We’ll send you a code to sign in."
            : state.limited
              ? "Too many codes were asked for with this email, so another can’t be sent yet. Use the newest one, or ask staff for a code."
              : state.resent
                ? `If this email is registered, we’ve sent the code again. It works for ${challenge.minutes} more ${challenge.minutes === 1 ? "minute" : "minutes"}.`
                : `If this email is registered, we’ve sent an 8-digit code. It works for ${challenge.minutes} ${challenge.minutes === 1 ? "minute" : "minutes"}.`}
        </Text>
      </VStack>

      <form onSubmit={handleSubmit} data-email-sign-in={step} noValidate>
        <VStack gap={5}>
          {step === "email" ? (
            <Field label="Email address" inputID="login-email" width="100%">
              <HStack
                className={styles.fieldControl}
                align="center"
                gap={0}
                style={{ minHeight: CONTROL_HEIGHT }}
              >
                <input
                  key="email"
                  {...inputProps}
                  id="login-email"
                  name="login-email"
                  type="email"
                  inputMode="email"
                  value={state.email}
                  onChange={(event) => dispatch({ type: "email", value: event.target.value })}
                  placeholder="name@college.edu"
                  // Lab computers are shared: the webview must not offer the
                  // last person's address to the next one.
                  autoComplete="off"
                  maxLength={320}
                  aria-describedby={["email-sign-in-step", errorId].filter(Boolean).join(" ")}
                  autoFocus
                />
              </HStack>
            </Field>
          ) : (
            <>
              <HStack gap={2} align="center" justify="between" wrap="wrap">
                <Text weight="medium" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  {plainEmail(state.email)}
                </Text>
                <Button
                  type="button"
                  label="Use a different email"
                  variant="secondary"
                  size="sm"
                  isDisabled={pending !== null}
                  onClick={() => dispatch({ type: "change-email" })}
                />
              </HStack>
              <Field
                label="8-digit code"
                inputID="login-code"
                description="No email yet? Check your spam folder. If staff gave you a code, type it here: it has 10 digits."
                descriptionID="login-code-help"
                width="100%"
              >
                <HStack
                  className={styles.fieldControl}
                  align="center"
                  gap={0}
                  style={{ minHeight: CONTROL_HEIGHT }}
                >
                  {/* No maxLength: it would cut a pasted sentence before the code in it. */}
                  <input
                    key="code"
                    {...inputProps}
                    id="login-code"
                    name="login-code"
                    type="text"
                    inputMode="numeric"
                    style={{
                      fontFamily: "var(--font-mono), monospace",
                      letterSpacing: "0.25em",
                    }}
                    value={state.code}
                    onChange={(event) =>
                      dispatch({ type: "code", value: codeFromText(event.target.value) })
                    }
                    autoComplete="one-time-code"
                    aria-describedby={["login-code-help", errorId].filter(Boolean).join(" ")}
                  />
                </HStack>
              </Field>
            </>
          )}

          {shown && (
            <Banner
              // A new alert each time, or a repeated sentence is not read again.
              key={`${state.focus.count}${spent ?? ""}`}
              id={errorId}
              status="error"
              role="alert"
              title={shown.text}
              description={
                diagnostic ? (
                  <Text type="code" color="secondary" style={{ overflowWrap: "anywhere" }}>
                    {diagnostic}
                  </Text>
                ) : undefined
              }
              style={{ minWidth: 0, overflowWrap: "anywhere" }}
            />
          )}

          <Button
            type="submit"
            label={primaryLabel}
            variant="primary"
            size="lg"
            width="100%"
            isDisabled={pending !== null || wait > 0}
            isLoading={pending !== null}
            style={{ minHeight: CONTROL_HEIGHT }}
          />
          <VStack gap={2}>
            {!sends && (
              <Button
                type="button"
                label={
                  sendWait > 0 ? `Send again in ${waitLabel(sendWait)}` : "Send the code again"
                }
                variant="secondary"
                width="100%"
                isDisabled={pending !== null || sendWait > 0}
                onClick={send}
              />
            )}
            <Button
              type="button"
              label="Use a login ID and password instead"
              variant="ghost"
              width="100%"
              // Not while a code is being checked: it may be about to sign them in.
              isDisabled={pending === "check"}
              onClick={onUsePassword}
            />
          </VStack>
        </VStack>
      </form>
    </VStack>
  );
}
