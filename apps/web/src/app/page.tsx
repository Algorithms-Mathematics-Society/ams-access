"use client";

/**
 * The one gate every launch passes through.
 *
 * Two things have to happen here, in this order, and neither can live on the
 * login screen any more.
 *
 * **The update prompt.** It was on `/login`, which was fine while every
 * launch went through it. It no longer does: a candidate with a valid token
 * is now sent straight to `/home`, so a prompt on the login screen would be
 * shown to precisely the people who do not need it and hidden from everyone
 * else. It belongs before the routing decision, not after.
 *
 * **Staying signed in.** The token has always persisted -- it is in storage
 * with the server's expiry, now a week -- and launch simply never looked at
 * it. Every restart went to the login screen, so a candidate whose entry had
 * failed was sent to the single most expensive endpoint on the server at the
 * moment it could least afford it. That is the restart storm from 21 Oct, and
 * it was one `if` away from not happening.
 *
 * **Whose session it is.** A token lasts a week, and lab Macs are shared, so
 * the person launching the app may not be the one who signed in. A valid
 * token stops at "Continue as {name}?" rather than opening that candidate's
 * workspace for whoever sat down next.
 *
 * Except in the middle of a contest. An app that restarts then must take the
 * candidate straight on, and must not offer to sign them out.
 *
 * The version check runs first on purpose. A client below the server's
 * minimum should not be quietly signed in to sit a contest; it should be told
 * to update. The exception is an exam the server says is already running. A
 * newer advisory release is only a dismissible notice.
 */

import { Suspense, lazy, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { invoke } from "@ams/api-client";
import { RouteLoadingShell } from "@/components/RouteLoadingShell";
import WelcomeScreen from "./WelcomeScreen";
import { StartupAnimation } from "@/components/StartupAnimation";
import { belowMinimum, fetchClientVersion, minorUpgradeAvailable } from "@/lib/client-update";
import { contestInProgress, examRunning, recordedSession } from "@/lib/launch-session";
import { resolveApiBase } from "@/lib/api-base";
import {
  type ContestSummary,
  ProctorApiError,
  currentToken,
  getSession,
  listContests,
  noteListServerTime,
} from "@/lib/proctor-api";
import { endParticipantSession } from "@/lib/participant-exit";
import { clearQueryCache, seedQuery } from "@/lib/api-client";
import { signInFailureMessage } from "@/lib/auth-expired-message";
import { INVITED_CONTESTS_KEY, toInvitedContest } from "./home/components/invited-contests";
import { openExternal } from "@/lib/open-external";
import { STORAGE_KEYS } from "@/constants/storage-keys";
import { flushNativeEvents } from "@/lib/native-events";
import type { LaunchUpdateOffer as LaunchOffer } from "@/components/AppUpdate";

// Few launches need it, and this screen is the first thing every launch loads.
const UpdateRequiredDialog = lazy(() =>
  import("./login/UpdateRequiredDialog").then((module) => ({
    default: module.UpdateRequiredDialog,
  }))
);

// Only the desktop app can update itself. If this cannot load, today's notice stands.
const LaunchUpdateOffer = lazy<typeof LaunchOffer>(() =>
  import("@/components/AppUpdate").then(
    (module) => ({ default: module.LaunchUpdateOffer }),
    () => ({ default: ({ fallback }) => fallback })
  )
);

/** Short: without an answer, a candidate mid-contest is taken on anyway. */
const SESSION_CHECK_TIMEOUT_MS = 8_000;

/** A list older than this is not handed to Home: Home then asks, as without one. */
const HOME_LIST_FRESH_MS = 30_000;

/** How long a silent server may keep a signed-out student from the login screen. */
const SIGNED_OUT_WAIT_MS = 3_000;

type Gate = "checking" | "update" | "confirm" | "signed-in" | "signed-out" | "welcome";

function storedDisplayName(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.DISPLAY_NAME);
  } catch {
    return null;
  }
}

/**
 * Home's sign-out, for someone who never reached Home.
 *
 * Two differences. The native event stream is reset without waiting: this is
 * a fresh launch, so nothing has configured it yet. And the previous
 * candidate's unsent drafts are kept: Home asks before deleting them, and the
 * person at the keyboard now is not the one who can answer.
 */
function signOutPreviousCandidate() {
  endParticipantSession("replaced", clearQueryCache);
  void flushNativeEvents(window.__TAURI__)
    .then(() => invoke("configure_event_stream", { apiUrl: "", sessionId: null, token: null }))
    .catch(() => {});
}

/**
 * Whether the stored sign-in still holds.
 *
 * A stored token can be expired, revoked, or from a rotated credential, and
 * only the server knows which -- so ask it, with the cheapest authenticated
 * call there is. Only a 401 means signing in again. A timeout, an unreachable
 * host or a 5xx says nothing about the token, and sending everyone to the
 * login endpoint during an outage is the storm this gate exists to prevent;
 * Home shows its own error and retry.
 *
 * With a contest session on record, that session is the question: it checks
 * the token too, and says whether they are mid-contest. Never rejects.
 */
async function askAboutToken(): Promise<{
  midContest: boolean;
  /** The server said so just now: their exam has begun and is still going. */
  examRunning: boolean;
  /** The list, "ask" when only one session was asked about, null without an answer. */
  list: ContestSummary[] | "ask" | null;
  /** The list for Home and when it came. Null when it brought no server time. */
  forHome: { contests: ContestSummary[]; at: number } | null;
  refused: ProctorApiError | null;
}> {
  const recorded = recordedSession();
  const answer = {
    midContest: false,
    examRunning: false,
    list: null,
    forHome: null,
    refused: null,
  };
  try {
    if (recorded) {
      const session = await getSession(recorded.id, SESSION_CHECK_TIMEOUT_MS);
      return {
        ...answer,
        midContest: contestInProgress(session),
        examRunning: examRunning(session),
        list: "ask",
      };
    }
    const list = await listContests(SESSION_CHECK_TIMEOUT_MS);
    // Now, not when it is read: the clock starts from this moment.
    const forHome = noteListServerTime(list) ? { contests: list, at: Date.now() } : null;
    return { ...answer, list, forHome };
  } catch (caught) {
    if (caught instanceof ProctorApiError && caught.status === 401)
      return { ...answer, refused: caught };
    // No answer about the session: a recent record stands. Home keeps it and
    // offers a retry.
    const status = caught instanceof ProctorApiError ? caught.status : 0;
    const noAnswer = status === 0 || status === 429 || status >= 500;
    return { ...answer, midContest: Boolean(recorded?.fresh) && noAnswer };
  }
}

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function signInEndedText(detail: string): string {
  const reason = signInFailureMessage(detail);
  return /revoked/i.test(reason)
    ? reason
    : `${reason} Sign in again. Work saved on this device is kept.`;
}

function newIntro() {
  let finished = () => {};
  const over = new Promise<void>((resolve) => {
    finished = resolve;
  });
  return { over, finished };
}

export default function RootPage() {
  const router = useRouter();
  const [gate, setGate] = useState<Gate>("checking");
  const [update, setUpdate] = useState<{ latest: string; url: string } | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  // What the contest check below learned, for the update offer: the list,
  // "ask" when only one session was asked about, or null without an answer.
  const [contests, setContests] = useState<ContestSummary[] | "ask" | null>(null);
  const [forHome, setForHome] = useState<{ contests: ContestSummary[]; at: number } | null>(null);
  const [signInEnded, setSignInEnded] = useState<string | null>(null);
  const [intro] = useState(newIntro);
  const appVersion = process.env.NEXT_PUBLIC_APP_VERSION ?? "";

  useEffect(() => {
    let cancelled = false;
    // The version check and the token check can take up to 8 s on a
    // struggling server. Say so rather than spin in silence.
    const slowTimer = setTimeout(() => setSlow(true), 5_000);

    const signedIn = Boolean(currentToken());
    if (!signedIn) router.prefetch("/login");
    const question = appVersion ? fetchClientVersion(resolveApiBase()) : Promise.resolve(null);
    // Both questions leave together. The answers are read in this order.
    const tokenAnswer = signedIn ? askAboutToken() : null;

    void (async () => {
      // 1. Is this build still the one to be running?
      const info = await (signedIn
        ? question
        : Promise.race([question, after(SIGNED_OUT_WAIT_MS).then(() => null)]));
      if (cancelled) return;
      // Only the server's minimum blocks: it refuses those builds with 426
      // anyway. A newer `latest` is advisory and must never stop an exam.
      if (info?.minimum && belowMinimum(appVersion, info.minimum)) {
        // An exam that has begun is finished on the build it was begun with.
        // Only on the server's word: anything else, or no answer, is a stop.
        // Nobody without a session on record waits for it.
        const running = tokenAnswer && recordedSession() ? await tokenAnswer : null;
        if (cancelled) return;
        if (running?.examRunning) {
          setGate("signed-in");
          router.replace("/home");
          return;
        }
        setUpdate({ latest: info.latest || info.minimum, url: info.download_url });
        setGate("update");
        return;
      }
      if (info?.latest && minorUpgradeAvailable(appVersion, info.latest)) {
        setUpdate({ latest: info.latest, url: info.download_url });
      }

      // 2. Is there still a session to resume?
      if (tokenAnswer) {
        const { midContest, list, forHome, refused } = await tokenAnswer;
        if (cancelled) return;
        if (refused) {
          // The token is dead. Whoever signs in next may be someone else.
          endParticipantSession("expired", clearQueryCache);
          setGate("welcome");
          setSignInEnded(signInEndedText(refused.message));
          router.prefetch("/login");
          return;
        }
        setContests(list);
        setForHome(forHome);
        if (midContest) {
          setGate("signed-in");
          router.replace("/home");
          return;
        }
        setName(storedDisplayName());
        setGate("confirm");
        // Not during the intro: Home is the largest screen here.
        void intro.over.then(() => {
          if (!cancelled) router.prefetch("/home");
        });
        return;
      }

      // The intro is on this screen: leaving earlier cuts it off.
      setGate("signed-out");
      await intro.over;
      if (!cancelled) router.replace("/login");
    })();

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [appVersion, intro, router]);

  if (gate === "update" && update) {
    return (
      <Suspense fallback={<RouteLoadingShell variant="home" label="Checking your access…" />}>
        <UpdateRequiredDialog
          currentVersion={appVersion}
          latestVersion={update.latest}
          downloadUrl={update.url}
          onInstall={openExternal}
        />
      </Suspense>
    );
  }

  const downloadNotice = update && (
    <Banner
      status="info"
      container="section"
      isDismissable
      title="Update available, install after your exam"
      description={`${appVersion} → ${update.latest}`}
      endContent={
        <Button
          label="Download"
          variant="secondary"
          size="sm"
          onClick={() => openExternal(update.url)}
        />
      }
    />
  );

  const notice =
    update && window.__TAURI__ ? (
      <Suspense fallback={null}>
        <LaunchUpdateOffer contests={contests} downloadUrl={update.url} fallback={downloadNotice} />
      </Suspense>
    ) : (
      downloadNotice
    );

  // Keep a visible status after Skip, reduced motion, or the intro deadline
  // while the gates finish. Entry remains unavailable until they resolve.
  return (
    <StartupAnimation onFinished={intro.finished}>
      {gate === "signed-out" ? (
        <VStack style={{ minHeight: "100vh", background: "var(--color-background-body)" }} />
      ) : gate === "welcome" ? (
        <WelcomeScreen
          banner={notice}
          signInEnded={signInEnded}
          onEnter={() => router.push("/login")}
        />
      ) : gate === "confirm" ? (
        <AppShell height="fill" variant="section" contentPadding={4} banner={notice}>
          <VStack gap={6} align="center" justify="center" style={{ minHeight: "100%" }}>
            <VStack gap={2} align="center">
              <Heading level={1} justify="center" textWrap="balance">
                {name ? `Continue as ${name}?` : "Continue where you left off?"}
              </Heading>
              <Text color="secondary" justify="center">
                This computer is still signed in from an earlier session.
              </Text>
            </VStack>
            <VStack gap={3} align="center">
              <Button
                label="Continue"
                variant="primary"
                size="lg"
                data-startup-focus
                onClick={() => {
                  // This screen can stay open for hours: only a list that is still new.
                  if (forHome && Math.abs(Date.now() - forHome.at) < HOME_LIST_FRESH_MS)
                    seedQuery(
                      INVITED_CONTESTS_KEY,
                      forHome.contests.map(toInvitedContest),
                      forHome.at
                    );
                  router.replace("/home");
                  setGate("signed-in");
                }}
              />
              <Button
                label="Not you? Sign out"
                variant="secondary"
                onClick={() => {
                  signOutPreviousCandidate();
                  router.prefetch("/login");
                  setContests(null);
                  setForHome(null);
                  setGate("welcome");
                }}
              />
            </VStack>
          </VStack>
        </AppShell>
      ) : (
        <VStack role="status" aria-live="polite">
          <RouteLoadingShell
            variant="home"
            label={
              gate === "signed-in"
                ? "Opening your workspace…"
                : slow
                  ? "Still checking your access. The exam server is slow to answer…"
                  : "Checking your access…"
            }
          />
        </VStack>
      )}
    </StartupAnimation>
  );
}
