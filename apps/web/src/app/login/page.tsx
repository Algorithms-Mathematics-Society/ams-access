"use client";

/**
 * Sign-in, by email code or by handle.
 *
 * When the server offers it, a registered candidate types their email and a
 * one-time code (`EmailSignIn`). Organizer-issued credentials always work too,
 * and are the only form against a server that does not offer codes: organizers
 * can hand out printed slips or send the same handle and password by email.
 *
 * Credentials are contest-scoped, so a successful sign-in already says which
 * contest this is. Nothing here asks for a session code.
 */

import { useEffect, useRef, useState } from "react";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { useRouter } from "next/navigation";
import { HelpRequestModal } from "@/components/HelpRequestModal";
import { STORAGE_KEYS } from "@/constants/storage-keys";
import { MacQuitButton } from "@/components/MacQuitButton";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AccessLogo } from "@/components/AccessLogo";
import { invoke } from "@ams/api-client";
import { describeUnreachable } from "@/lib/network-error";
import { ProctorApiError, studentLogin, type LoginResult } from "@/lib/proctor-api";
import {
  DEFAULT_DOWNLOAD_URL,
  belowMinimum,
  fetchClientVersion,
  knownClientVersion,
  knownEmailSignIn,
  versionQuestionAgeMs,
  versionQuestionIsOut,
} from "@/lib/client-update";
import { offerWaitLeft, signInFormIsFree, watchEmailSignIn } from "@/lib/email-sign-in-offer";
import { resolveApiBase } from "@/lib/api-base";
import { openExternal } from "@/lib/open-external";
import { UpdateRequiredDialog } from "./UpdateRequiredDialog";
import { BrandPane } from "./components/BrandPane";
import { EmailSignIn } from "./components/EmailSignIn";
import { SlipForm } from "./components/SlipForm";
import styles from "./login.module.css";
import { buildLoginHelpSummary, loginHelpTopic } from "@/lib/login-help";
import { LOGIN_NOTICE_TEXT, takeLoginNotice } from "@/lib/login-notice";

export default function LoginPage() {
  const router = useRouter();

  // Null until the server has said. The launch screen has usually asked already.
  const [emailOffered, setEmailOffered] = useState(knownEmailSignIn);
  const [method, setMethod] = useState<"email" | "password" | null>(() =>
    emailOffered === null ? null : emailOffered ? "email" : "password"
  );

  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<"handle" | "password" | null>(null);
  // `host · CODE` for a status-0. Shown small and quiet under the error: the
  // candidate does not need it, and the person helping them cannot work
  // without it. See `network-error.ts`.
  const [diagnostic, setDiagnostic] = useState<string | null>(null);
  // The last failed try's HTTP status (0: no answer), for a help request.
  const [lastStatus, setLastStatus] = useState<number | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  // Set on a 426: the server refuses this build, so the only way on is to install.
  const [upgrade, setUpgrade] = useState<{ version: string; url: string } | null>(null);
  const homePrefetched = useRef(false);
  const loginInFlightRef = useRef(false);
  // Something was typed into the login ID form, or it was sent.
  const slipBegun = useRef(false);
  const cooldownUntil = useRef(0);
  const coolingDown = cooldownSeconds > 0;
  // The room signed this participant out for a reason they cannot fix by
  // signing in again (a revoked login): say so before they try.
  useEffect(() => {
    const notice = takeLoginNotice();
    if (notice) setError(LOGIN_NOTICE_TEXT[notice]);
  }, []);
  useEffect(() => {
    if (emailOffered !== null) return;
    const settle = (next: "email" | "password") => setMethod((current) => current ?? next);
    // The launch screen may have waited for the same answer already.
    const slow = setTimeout(() => settle("password"), offerWaitLeft(versionQuestionAgeMs()));
    const stop = watchEmailSignIn(
      (offered) => {
        // Someone with only an email cannot use the login ID form that a slow
        // network left them with. While nobody has begun, a late offer replaces
        // it; after that it only adds the other way in, and never swaps the
        // fields under their hands.
        if (offered && signInFormIsFree(slipBegun.current, document.activeElement))
          setMethod("email");
        else settle(offered ? "email" : "password");
        if (offered !== null) setEmailOffered(offered);
      },
      { ask: () => fetchClientVersion(resolveApiBase()), joins: versionQuestionIsOut }
    );
    return () => {
      clearTimeout(slow);
      stop();
    };
  }, [emailOffered]);
  // The start screen does not wait long for the version answer. When it says that
  // this build is refused, say so before they type and not after.
  useEffect(() => {
    const info = knownClientVersion();
    if (info && belowMinimum(process.env.NEXT_PUBLIC_APP_VERSION ?? "", info.minimum))
      setUpgrade({ version: info.latest || info.minimum, url: info.download_url });
  }, [emailOffered]);
  useEffect(() => {
    if (!coolingDown) return;
    const timer = setInterval(() => {
      setCooldownSeconds(
        Math.max(0, Math.ceil((cooldownUntil.current - performance.now()) / 1000))
      );
    }, 250);
    return () => clearInterval(timer);
  }, [coolingDown]);
  useEffect(() => {
    if (!loginId || homePrefetched.current) return;
    homePrefetched.current = true;
    router.prefetch("/home");
  }, [loginId, router]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    slipBegun.current = true;
    if (loading || loginInFlightRef.current || performance.now() < cooldownUntil.current) return;
    setError(null);

    setDiagnostic(null);
    setLastStatus(null);
    setInvalidField(null);
    // It looks right, and the server's "incorrect" would send them to the password.
    const unseen = /\p{Cf}/u.test(loginId);
    const wrongField = !loginId.trim() || unseen ? "handle" : !password ? "password" : null;
    if (wrongField) {
      setInvalidField(wrongField);
      setError(
        unseen
          ? "This login ID contains a character that cannot be seen. Clear the field and type the ID by hand."
          : wrongField === "handle"
            ? "Enter the login ID from your slip."
            : "Enter your password."
      );
      const input = event.currentTarget.elements.namedItem(
        wrongField === "handle" ? "login-id" : "login-password"
      ) as HTMLInputElement | null;
      input?.focus();
      return;
    }
    // State updates are not synchronous: a second submit can run before the
    // button rerenders. Own this attempt immediately, through navigation.
    loginInFlightRef.current = true;
    setLoading(true);

    try {
      finishSignIn(await studentLogin(loginId, password));
    } catch (caught) {
      loginInFlightRef.current = false;
      setLoading(false);
      if (!(caught instanceof ProctorApiError)) {
        setError("Something went wrong signing in. Try again, or ask an invigilator.");
        return;
      }

      setLastStatus(caught.status);
      if (caught.needsUpgrade) {
        setError(caught.message);
        showUpgrade(caught);
        return;
      }
      const wait = caught.retryAfterSeconds;
      if (wait > 0) {
        cooldownUntil.current = performance.now() + wait * 1000;
        setCooldownSeconds(wait);
      }
      if (caught.status === 0) {
        // No HTTP response at all. Distinguish "wait" from "get help", and
        // name the host, so the next person to see this does not repeat the
        // investigation that produced it.
        const { message, diagnostic } = describeUnreachable({
          code: caught.code,
          apiBase: caught.detail?.api_base,
        });
        setError(message);
        setDiagnostic(diagnostic);
        logUnreachable(caught);
        return;
      }
      if (caught.status === 429) {
        const seconds =
          Number.isFinite(caught.retryAfterSeconds) && caught.retryAfterSeconds > 0
            ? Math.ceil(caught.retryAfterSeconds)
            : 0;
        setError(
          `${caught.message} ${seconds > 0 ? `The server asks you to wait ${seconds} seconds before trying again.` : "Wait before trying again; repeated attempts may be limited."}`
        );
        return;
      }
      // The server's own wording. It already distinguishes "incorrect",
      // "revoked" and "too many attempts" carefully, and paraphrasing it here
      // would lose the difference at exactly the moment it matters.
      setError(caught.message);
    }
  }

  function finishSignIn(result: LoginResult) {
    // Optional presentation metadata must not turn successful authentication
    // into a sign-in error. Required session/draft persistence is checked at entry.
    const metadata = [
      [STORAGE_KEYS.DISPLAY_NAME, result.user.display_name],
      ...(result.contest
        ? [
            [STORAGE_KEYS.ACTIVE_CONTEST, result.contest.uid],
            [STORAGE_KEYS.ACTIVE_CONTEST_TITLE, result.contest.title],
          ]
        : []),
    ];
    for (const [key, value] of metadata) {
      try {
        localStorage.setItem(key, value);
      } catch {
        // Home can render without these labels; authentication already succeeded.
      }
    }
    if (!result.contest) {
      // No contest named: drop the last sign-in's, which may be someone else's.
      for (const key of [STORAGE_KEYS.ACTIVE_CONTEST, STORAGE_KEYS.ACTIVE_CONTEST_TITLE]) {
        try {
          localStorage.removeItem(key);
        } catch {
          // As above: a label, not authentication.
        }
      }
    }

    router.push("/home");
  }

  function showUpgrade(refused: ProctorApiError) {
    // The one error where telling them exactly what to do is the whole
    // point: a version mismatch is unfixable from inside the app, so give
    // them the server's download link rather than a sentence about it.
    const { min_version, download_url } = refused.detail ?? {};
    setUpgrade({
      version: typeof min_version === "string" ? min_version : "",
      url: typeof download_url === "string" && download_url ? download_url : DEFAULT_DOWNLOAD_URL,
    });
  }

  // Leave a trace. Login failures previously produced nothing: no console
  // line, no violation, no proctoring event. This writes straight to the
  // local JSONL spool, which needs no session, and is uploaded once one exists.
  function logUnreachable(failure: ProctorApiError) {
    const apiBase = failure.detail?.api_base;
    void invoke("log_proctoring_event", {
      kind: "api_unreachable",
      detail: describeUnreachable({ code: failure.code, apiBase }).diagnostic,
      timestamp: Date.now(),
      payload: { api_base: apiBase ?? null, code: failure.code, phase: "login" },
    }).catch(() => {});
  }

  // Frame budget: 400px form + 400px guidance + 80px gutter on desktop.
  // Flex wrapping keeps the form first at narrow widths; page scrolling stays
  // available at short heights and the theme control remains in normal flow.
  return (
    <AppShell height="fill" variant="section" contentPadding={0}>
      <VStack
        data-login-page
        className={styles.page}
        gap={6}
        style={{
          width: "100%",
          maxWidth: "calc(var(--spacing-10) * 28)",
          minHeight: "100%",
          marginInline: "auto",
          padding: "clamp(var(--spacing-4), 4vw, var(--spacing-10))",
        }}
      >
        <HStack as="header" gap={4} justify="between" align="center">
          <AccessLogo />
          <HStack gap={2} align="center">
            <MacQuitButton />
            <ThemeToggle />
          </HStack>
        </HStack>

        <HStack
          gap={10}
          wrap="wrap"
          align="center"
          justify="between"
          style={{
            flex: "1 0 auto",
            columnGap: "calc(var(--spacing-10) * 2)",
            paddingBlock: "clamp(var(--spacing-6), 7vh, calc(var(--spacing-10) * 2))",
          }}
        >
          <VStack
            as="section"
            aria-labelledby="login-heading"
            data-login-form-region
            gap={6}
            style={{ flex: "1 1 calc(var(--spacing-10) * 10)", minWidth: 0 }}
          >
            <VStack
              gap={6}
              style={{
                width: "100%",
                maxWidth: "calc(var(--spacing-10) * 10)",
                marginInline: "auto",
              }}
            >
              {method === null ? (
                <VStack gap={2}>
                  <Heading level={1} id="login-heading">
                    Sign in
                  </Heading>
                  <Text as="p" color="secondary" role="status">
                    Getting sign-in ready…
                  </Text>
                </VStack>
              ) : method === "email" ? (
                <EmailSignIn
                  notice={error}
                  onSignedIn={finishSignIn}
                  onUpgrade={showUpgrade}
                  onUnreachable={logUnreachable}
                  onProblem={(failure) => {
                    // The form shows its own message. This is for a help request.
                    setLastStatus(failure?.status ?? null);
                    setDiagnostic(
                      failure?.status === 0
                        ? describeUnreachable({
                            code: failure.code,
                            apiBase: failure.detail?.api_base,
                          }).diagnostic
                        : null
                    );
                  }}
                  onUnavailable={() => {
                    setEmailOffered(false);
                    setMethod("password");
                    setError(
                      "Signing in by email isn’t available right now. Use your login ID and password, or ask staff for help."
                    );
                  }}
                  onUsePassword={() => {
                    setError(null);
                    setDiagnostic(null);
                    setLastStatus(null);
                    setMethod("password");
                  }}
                />
              ) : (
                <>
                  <VStack gap={2}>
                    <Heading level={1} id="login-heading">
                      Sign in
                    </Heading>
                    <Text color="secondary">
                      Use the details from your email or printed sign-in slip.
                    </Text>
                  </VStack>

                  <SlipForm
                    loginId={loginId}
                    setLoginId={(value) => {
                      slipBegun.current = true;
                      setLoginId(value);
                    }}
                    password={password}
                    setPassword={(value) => {
                      slipBegun.current = true;
                      setPassword(value);
                    }}
                    loading={loading}
                    cooldownSeconds={cooldownSeconds}
                    error={error}
                    invalidField={invalidField}
                    diagnostic={diagnostic}
                    onSubmit={handleSubmit}
                  />
                  {emailOffered && (
                    <Button
                      type="button"
                      label="Use your email instead"
                      variant="ghost"
                      width="100%"
                      isDisabled={loading}
                      onClick={() => {
                        setError(null);
                        setDiagnostic(null);
                        setLastStatus(null);
                        setInvalidField(null);
                        setMethod("email");
                      }}
                    />
                  )}
                </>
              )}

              <Text type="supporting">
                This exam is proctored. After signing in, you’ll set up your camera and check your
                device before entering a contest.
              </Text>

              <Divider />
              <VStack gap={3} align="start">
                {/* Credentials can be reissued by an invigilator, not recovered here. */}
                <Text type="supporting">
                  {method === "email"
                    ? "Not registered with this email? Try another, or get help."
                    : "Lost your details? An invigilator can reissue them."}
                </Text>
                <Button
                  type="button"
                  label="Can't sign in? Get help"
                  variant="secondary"
                  onClick={() => setHelpOpen(true)}
                />
              </VStack>
            </VStack>
          </VStack>
          <BrandPane emailFirst={method === "email"} />
        </HStack>
      </VStack>

      {upgrade && (
        <UpdateRequiredDialog
          currentVersion={process.env.NEXT_PUBLIC_APP_VERSION ?? ""}
          latestVersion={upgrade.version}
          downloadUrl={upgrade.url}
          onInstall={openExternal}
        />
      )}

      <HelpRequestModal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        kind="LOGIN"
        attached={() =>
          buildLoginHelpSummary({
            version: process.env.NEXT_PUBLIC_APP_VERSION,
            platform: navigator.platform,
            diagnostic,
            status: lastStatus,
            hasError: lastStatus !== null || Boolean(error),
            topic: loginHelpTopic(lastStatus),
            openedAt: new Date(),
          })
        }
      />
    </AppShell>
  );
}
