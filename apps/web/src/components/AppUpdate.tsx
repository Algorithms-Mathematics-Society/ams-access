"use client";

/**
 * The in-app update on screen: the optional offer on the launch and home
 * screens, and the same steps inside "Update required".
 *
 * Loaded only inside the desktop app, and only when there is something to
 * ask. An app that cannot update itself gets `fallback`, today's notice.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { appUpdater } from "@/lib/app-updater";
import { updateInProgress } from "@/lib/app-update";
import { isExplained, updateView, type UpdateAction, type UpdateView } from "@/lib/app-update-copy";
import { resolveApiBase } from "@/lib/api-base";
import {
  DEFAULT_DOWNLOAD_URL,
  fetchClientVersion,
  knownClientVersion,
  minorUpgradeAvailable,
} from "@/lib/client-update";
import { openExternal } from "@/lib/open-external";
import {
  clockIsSynchronised,
  getContest,
  listContests,
  noteListServerTime,
  serverNow,
  type ContestSummary,
} from "@/lib/proctor-api";
import { watchClockAfterSleep } from "@/lib/server-clock-wake";
import { offerRule, type OfferContest } from "@/lib/update-offer-rule";

/** By then the app should have closed. */
const STALLED_MS = 60_000;
/** How often the time to the next contest is looked at again. */
const TICK_MS = 15_000;

const LATER_KEY = "ams_update_later";
let laterThisRun = false;

/** "Later" lasts until the app is opened again. */
function chosenLater(): boolean {
  try {
    return laterThisRun || sessionStorage.getItem(LATER_KEY) !== null;
  } catch {
    return laterThisRun;
  }
}

function chooseLater() {
  laterThisRun = true;
  try {
    sessionStorage.setItem(LATER_KEY, "1");
  } catch {
    // Kept for as long as this page lives.
  }
}

const nothing = () => null;
const useUpdateStatus = () =>
  useSyncExternalStore(appUpdater.subscribe, appUpdater.status, nothing);

function useStalled(installing: boolean): boolean {
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!installing) return;
    const timer = setTimeout(() => setStalled(true), STALLED_MS);
    return () => clearTimeout(timer);
  }, [installing]);
  return stalled;
}

const LABELS: Record<UpdateAction, string> = {
  start: "Update now",
  install: "Install now",
  retry: "Try again",
  page: "Open download page",
  later: "Later",
  cancel: "Cancel",
};

/**
 * The buttons. "Later" and "Cancel" share a place and a key: nothing else
 * ever appears under a pointer that has just pressed one of the others.
 */
function Actions({
  view,
  onAction,
  size,
}: {
  view: UpdateView;
  onAction: (action: UpdateAction) => void;
  size?: "sm";
}) {
  return view.actions.map((action) => (
    <Button
      key={action === "cancel" ? "later" : action}
      type="button"
      label={LABELS[action]}
      variant={action === "start" || action === "install" ? "primary" : "secondary"}
      size={size}
      onClick={(event) => {
        // The second half of a double click belongs to the button before it.
        if (event.detail > 1) return;
        onAction(action);
      }}
    />
  ));
}

function Progress({ view }: { view: UpdateView }) {
  if (view.progress === undefined) return null;
  return (
    <ProgressBar
      label={view.title}
      isLabelHidden
      isIndeterminate={view.progress === null}
      value={Math.round((view.progress ?? 0) * 100)}
    />
  );
}

/**
 * The steps, with what a screen reader hears. The spoken text is its own
 * region because it changes at quarters, while the bar moves all the time.
 */
function Steps({
  view,
  empty = !view,
  children,
}: {
  view: UpdateView | null;
  /** Nothing to see: take no room, not even a gap, in the column around it. */
  empty?: boolean;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const title = view?.title;
  // A pressed button is gone in the next step. Keep the keyboard here rather
  // than at the top of the page, but on no button, so a held key does nothing.
  useLayoutEffect(() => {
    if (hadFocus.current && title && document.activeElement === document.body) {
      box.current?.focus({ preventScroll: true });
    }
  }, [title]);
  return (
    <div
      ref={box}
      tabIndex={-1}
      style={{ outline: "none", width: "100%", position: empty ? "absolute" : undefined }}
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={(event) => {
        // A removed button blurs with nowhere to go; a real move has a target.
        if (event.relatedTarget) hadFocus.current = false;
      }}
    >
      <VisuallyHidden as="div" role="status">
        {view?.spoken}
      </VisuallyHidden>
      {children}
    </div>
  );
}

function AppUpdateOffer({
  contests,
  wanted,
  downloadUrl,
  container,
  fallback = null,
  notPublished,
}: {
  /** This person's contests, or null without an answer. */
  contests: readonly OfferContest[] | null;
  /** Whether the server's version is worth offering at all. */
  wanted: () => Promise<boolean>;
  downloadUrl: () => string;
  container: "card" | "section";
  /** Shown when the app cannot update itself at all. */
  fallback?: ReactNode;
  /** Shown when only this release cannot be had from here. */
  notPublished?: ReactNode;
}) {
  const status = useUpdateStatus();
  const stalled = useStalled(status?.state === "installing");
  const narrow = useMediaQuery("(max-width: 640px)");
  const [later, setLater] = useState(chosenLater);
  const [stopped, setStopped] = useState(false);
  const [checked, setChecked] = useState(false);
  const [, tick] = useState(0);
  const lastContests = useRef(contests);
  if (contests) lastContests.current = contests;

  const active = updateInProgress(status);
  // A list that could not be refreshed stops no download; it only hides offers.
  const rule = useCallback(
    () => offerRule(active ? lastContests.current : contests, serverNow(), clockIsSynchronised()),
    [active, contests]
  );
  const current = rule();
  // Not asked yet on this screen, or only by a check nobody was waiting for.
  const unchecked =
    (status?.state === "idle" && status.reason === null) ||
    (status?.state === "failed" && !appUpdater.asked());

  useEffect(() => {
    void appUpdater.refresh();
    const timer = setInterval(() => tick((n) => n + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!unchecked || current !== "clear" || later || checked) return;
    let left = false;
    void wanted().then((yes) => {
      if (left) return;
      if (yes) void appUpdater.check();
      setChecked(true);
    });
    return () => {
      left = true;
    };
  }, [unchecked, current, later, checked, wanted]);

  const waiting = active && status?.state !== "installing";
  const stop = waiting && current === "contest";
  useEffect(() => {
    if (!stop) return;
    appUpdater.cancel();
    setStopped(true);
  }, [stop]);

  function act(action: UpdateAction) {
    if (action === "page") return openExternal(downloadUrl());
    if (action === "cancel") return appUpdater.cancel();
    if (action === "later") {
      chooseLater();
      setLater(true);
      return appUpdater.cancel();
    }
    // Asked again at the click: this screen may have been open for hours.
    const answer = rule();
    if (action === "install" ? answer === "contest" : answer !== "clear") {
      return tick((n) => n + 1);
    }
    void (action === "install" ? appUpdater.install() : appUpdater.start());
  }

  if (status?.state === "unavailable" && !isExplained(status)) return fallback;
  // The server names a newer version that cannot be had from here: its release
  // carries no file for this, or the app finds nothing newer. Not an error,
  // so the notice is the one there was before there was an updater.
  if (
    (status?.state === "failed" && status.reason === "not_published") ||
    (status?.state === "idle" && status.reason === "up_to_date")
  ) {
    return current === "clear" && !later ? (notPublished ?? fallback) : null;
  }

  let view = status && updateView(status, stalled);
  if (view && status && !active) {
    const asked = appUpdater.asked();
    // A check nobody asked for failed: that is only worth a sentence when it
    // tells the person something they can act on.
    const useful =
      asked || status.state !== "failed" || isExplained(status) || status.reason === "no_space";
    if (later || (current !== "clear" && !asked)) view = null;
    else if (!useful) return current === "clear" ? fallback : null;
    else if (current !== "clear") {
      view = { ...view, actions: view.actions.filter((a) => a !== "start" && a !== "retry") };
    }
  }
  if (stopped) {
    const text = "One of your contests is near or running, so you can update after it.";
    view = {
      tone: "info",
      title: "Update stopped",
      text,
      spoken: `Update stopped. ${text}`,
      actions: ["later"],
    };
    if (later) view = null;
  }

  // At the end of the row, so "Later" and "Cancel" keep their place.
  const buttons = view && view.actions.length > 0 && (
    <HStack gap={2} wrap="wrap" justify="end">
      <Actions view={view} onAction={act} size="sm" />
    </HStack>
  );
  // Three buttons, or a small window, leave no room for the text beside them.
  const below = narrow || (view?.actions.length ?? 0) > 2;

  return (
    <Steps view={view}>
      {view && (
        <Banner
          // The status region above speaks; the banner itself must not.
          role="group"
          aria-label={view.title}
          status={view.tone}
          container={container}
          title={view.title}
          description={
            <VStack gap={2}>
              {view.text && <span>{view.text}</span>}
              <Progress view={view} />
              {below && buttons}
            </VStack>
          }
          endContent={(!below && buttons) || undefined}
        />
      )}
    </Steps>
  );
}

const fromSummary = (contest: ContestSummary): OfferContest => ({
  start: contest.starts_at,
  end: contest.ends_at,
  practice: contest.is_practice,
  status: contest.status,
});

/**
 * The launch screen's offer.
 *
 * `contests`: the list the launch check already loaded, "ask" when it asked
 * about one session instead, or null when it had no answer.
 */
export function LaunchUpdateOffer({
  contests,
  downloadUrl,
  fallback,
}: {
  contests: ContestSummary[] | "ask" | null;
  downloadUrl: string;
  fallback: ReactNode;
}): ReactNode {
  const status = useUpdateStatus();
  const supported = !!status && (status.state !== "unavailable" || isExplained(status));
  const [schedule, setSchedule] = useState<OfferContest[] | null>(null);
  useEffect(() => {
    setSchedule(null);
    if (!supported || contests === null) return;
    let left = false;
    const load = async (known: ContestSummary[] | "ask") => {
      const list = known === "ask" ? await listContests() : known;
      // The launch screen set the clock when its list arrived. Setting it from
      // that list again now would put the clock back by the time since then.
      const timed = known === "ask" ? noteListServerTime(list) : clockIsSynchronised();
      // The list may come without the server's time; one contest has it.
      if (!timed && list[0]) {
        await getContest(list[0].uid, { includeReference: false });
      }
      if (!left) setSchedule(list.map(fromSummary));
    };
    void load(contests).catch(() => {});
    // This screen can stay open overnight, and the clock stops during sleep.
    const stopWatching = watchClockAfterSleep(
      () => {
        setSchedule(null);
        return load("ask");
      },
      undefined,
      3_000
    );
    return () => {
      left = true;
      stopWatching();
    };
  }, [contests, supported]);

  return (
    <AppUpdateOffer
      contests={schedule}
      wanted={alreadyKnown}
      downloadUrl={() => downloadUrl}
      container="section"
      fallback={fallback}
    />
  );
}

// The launch screen shows the offer only for a version worth offering.
const alreadyKnown = () => Promise.resolve(true);

const homeVersion = async () =>
  knownClientVersion() ?? (await fetchClientVersion(resolveApiBase()));

async function wantedAtHome() {
  const info = await homeVersion();
  return Boolean(
    info && minorUpgradeAvailable(process.env.NEXT_PUBLIC_APP_VERSION ?? "", info.latest)
  );
}

const homeDownloadUrl = () => knownClientVersion()?.download_url ?? DEFAULT_DOWNLOAD_URL;

/** The launch screen's notice, in the same words. */
function HomeDownloadNotice() {
  return (
    <Banner
      status="info"
      container="card"
      isDismissable
      onDismiss={chooseLater}
      title="Update available, install after your exam"
      description={`${process.env.NEXT_PUBLIC_APP_VERSION ?? ""} → ${knownClientVersion()?.latest ?? ""}`}
      endContent={
        <Button
          label="Download"
          variant="secondary"
          size="sm"
          onClick={() => openExternal(homeDownloadUrl())}
        />
      }
    />
  );
}

/** Home's offer. An app that cannot update itself shows nothing here, as before. */
export function HomeUpdateOffer({
  contests,
}: {
  contests:
    | readonly { start_at: string; end_at: string; is_practice?: boolean; status: string }[]
    | null;
}): ReactNode {
  return (
    <AppUpdateOffer
      contests={
        contests &&
        contests.map((contest) => ({
          start: contest.start_at,
          end: contest.end_at,
          practice: contest.is_practice === true,
          status: contest.status,
        }))
      }
      wanted={wantedAtHome}
      downloadUrl={homeDownloadUrl}
      container="card"
      notPublished={<HomeDownloadNotice />}
    />
  );
}

/**
 * The steps inside "Update required".
 *
 * No hiding rules: the server refuses this build, so nothing else can be done
 * with it. `onOffered` says whether these buttons lead, or the download page.
 */
export function RequiredUpdate({
  onOffered,
}: {
  onOffered: (offered: boolean) => void;
}): ReactNode {
  const status = useUpdateStatus();
  const stalled = useStalled(status?.state === "installing");
  const state = status?.state;

  useEffect(() => {
    void appUpdater.refresh().then(() => {
      const now = appUpdater.status()?.state;
      if (now === "idle" || now === "failed") void appUpdater.check();
    });
  }, []);

  const offered =
    state === "available" || updateInProgress(status) || status?.reason === "cancelled";
  useEffect(() => {
    onOffered(offered);
  }, [offered, onOffered]);

  let view = status && updateView(status, stalled);
  if (view && state === "failed" && status?.reason === "not_published") view = null;
  if (view) {
    // The page's own button is always below, and there is no "Later" here.
    view = { ...view, actions: view.actions.filter((a) => a !== "page" && a !== "later") };
  }

  function act(action: UpdateAction) {
    if (action === "cancel") appUpdater.cancel();
    else void (action === "install" ? appUpdater.install() : appUpdater.start());
  }

  return (
    <Steps view={view} empty={!view && state !== "checking"}>
      {state === "checking" && <Text color="secondary">Looking for the update…</Text>}
      {view && (
        <VStack gap={3}>
          <VStack gap={1}>
            <Text weight="medium">{view.title}</Text>
            {view.text && <Text color="secondary">{view.text}</Text>}
          </VStack>
          <Progress view={view} />
          <HStack gap={2} wrap="wrap">
            <Actions view={view} onAction={act} />
          </HStack>
        </VStack>
      )}
    </Steps>
  );
}
