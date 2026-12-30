import { hexId, isoSeconds, type Evidence, type Severity } from "./event-contract.ts";

/**
 * What the exam page tells staff over time.
 *
 * One occurrence is one start and one end, however many looks saw it. The start
 * is sent at once, because the app can be killed; the end says how long it was.
 * What we could not look at is said in the same way, and never counted as clean.
 */
export type StaffEvent = {
  kind: string;
  severity: Severity;
  sentence: string;
  evidence: Evidence;
};
type Clock = { ms: number; clock: "server" | "device" };

/** Gone for this long, by looks that worked: over. Back sooner: the same one. */
export const GAP_MS = 60_000;
/** A check says that it does not run after this long, and three looks. */
const FAILING_MS = 30_000;
const FAILING_LOOKS = 3;
const FIRST_COVERAGE_MS = 2 * 60_000;
const COVERAGE_EVERY_MS = 60 * 60_000;

type Episode = {
  /** The kind of the end. */
  kind: string;
  id: string;
  ended: string;
  evidence: Evidence;
  /** The last look that saw it, and whether one since then did not. */
  seenAt: number;
  missed: boolean;
  lastedMs: number;
  times: number;
  gapMs: number;
  everyMs: number;
};
export type Sighting = {
  kind: string;
  /** Where the end has always had a name of its own. */
  endKind?: string;
  /** Tells two at the same time apart: which object, which check. */
  subject?: string;
  severity: Severity;
  sentence: string;
  /** What the end says. */
  ended: string;
  evidence?: Evidence;
  /** When it began, if that was before this look. */
  since?: number;
  gapMs?: number;
  /** How often somebody looks. */
  everyMs?: number;
};
type Check = {
  everyMs: number;
  ranMs: number;
  goodAt: number | null;
  fails: number;
  failingSince: number;
};
/** What the desktop side says about one of its checks, in seconds. */
export type CheckRan = {
  check: string;
  ran: number;
  of: number;
  /** Why its last failed look failed. It stays when the looks work again. */
  reason?: string | null;
};
/** Reasons it gives once, at the start: this computer can never do it. */
const NEVER_COULD = ["not_supported", "not_in_this_build"];
/** The same for the checks of this page, in milliseconds. */
type Totals = Record<string, [ran: number, of: number]>;

const CHECK_SENTENCE: Record<string, string> = {
  camera: "The camera gave no picture, so nobody could be seen.",
  face: "The check for faces did not run.",
  phone: "The check for phones did not run.",
  photos: "The regular photos could not be taken or sent.",
  displays: "The connected screens could not be counted.",
  programs: "The running programs could not be read.",
};
const STILL_SO = "It was still so when the exam ended.";
const NOBODY_KNOWS = "The last looks did not work, so nobody knows how it ended.";
const SWITCHED_OFF = "The camera was switched off. Candidates may do this.";

export function createStaffEvents(deps: {
  record: (event: StaffEvent) => void;
  now: () => Clock;
  /** Whether an event would have a session to go to. */
  ready: () => boolean;
  /** The checks of this page, and how often each looks. */
  checks: Record<string, number>;
}) {
  const open = new Map<string, Episode>();
  const checks = new Map<string, Check>();
  const resetChecks = () => {
    for (const [name, everyMs] of Object.entries(deps.checks))
      checks.set(name, { everyMs, ranMs: 0, goodAt: null, fails: 0, failingSince: 0 });
  };
  resetChecks();
  let examAt: number | null = null;
  /** The sitting `earlier` and `native` belong to. */
  let owner: string | null = null;
  /** The bell rang, or the candidate left: nothing new begins. */
  let over = false;
  let nextCoverageAt = 0;
  /** From before the page was loaded again. */
  let earlier: Totals = {};
  /** The checks of the desktop side, as it last told them. */
  let native: CheckRan[] = [];
  /** When its number last grew, and when it was last asked. */
  const grown = new Map<string, { ran: number; at: number; askedAt: number }>();

  const stamp = (at: number) => ({ at: isoSeconds(at), clock: deps.now().clock });
  const idOf = (kind: string, subject = "") => `${kind} ${subject}`;

  function end(key: string, episode: Episode, endedBy?: string, sentence = episode.ended) {
    open.delete(key);
    deps.record({
      kind: episode.kind,
      severity: "info",
      sentence,
      evidence: {
        ...episode.evidence,
        episode: episode.id,
        state: "end",
        ...stamp(episode.seenAt),
        seconds: Math.round(episode.lastedMs / 1000),
        times: episode.times,
        ...(endedBy ? { ended_by: endedBy } : {}),
      },
    });
  }

  /** The exam ended. What is said about an episode is what the last look knew. */
  function endWithExam(key: string, episode: Episode): void {
    if (episode.missed) return end(key, episode, "closed");
    const lately = deps.now().ms - episode.seenAt <= 3 * episode.everyMs;
    // A check that does not run stays so without being told again.
    const still = lately || episode.kind === "check_unavailable";
    // Of a program the text is only the name: the staff site reads it so.
    const text = episode.kind === "blocked_app_resolved" ? episode.ended : null;
    if (still) end(key, episode, "exam_end", text ?? STILL_SO);
    else end(key, episode, "unknown", text ?? NOBODY_KNOWS);
  }

  /** A look that worked saw it. `better` goes with the end: a clearer picture. */
  function seen(sighting: Sighting, better?: Evidence): void {
    const now = deps.now().ms;
    const key = idOf(sighting.kind, sighting.subject);
    const running = open.get(key);
    if (running) {
      if (running.missed) running.times += 1;
      // A long time without a look is not time that it lasted.
      else running.lastedMs += Math.max(0, Math.min(now - running.seenAt, 3 * running.everyMs));
      running.seenAt = now;
      running.missed = false;
      if (better) Object.assign(running.evidence, better);
      return;
    }
    // Without a session the start would be lost. The next look tries again.
    if (over || !deps.ready()) return;
    const since = sighting.since ?? now;
    const id = hexId(12);
    const { thumbnail: _, ...facts } = sighting.evidence ?? {};
    open.set(key, {
      kind: sighting.endKind ?? sighting.kind,
      id,
      ended: sighting.ended,
      evidence: { ...facts, ...better },
      seenAt: now,
      missed: false,
      lastedMs: now - since,
      times: 1,
      gapMs: sighting.gapMs ?? GAP_MS,
      everyMs: sighting.everyMs ?? 5_000,
    });
    deps.record({
      kind: sighting.kind,
      severity: sighting.severity,
      sentence: sighting.sentence,
      evidence: { ...sighting.evidence, episode: id, state: "start", ...stamp(since) },
    });
  }

  /** A look that worked did not see it. */
  function clear(kind: string, subject?: string): void {
    const key = idOf(kind, subject);
    const episode = open.get(key);
    if (!episode) return;
    episode.missed = true;
    if (deps.now().ms - episode.seenAt >= episode.gapMs) end(key, episode);
  }

  /** Something without a length. */
  function single(kind: string, severity: Severity, sentence: string, evidence: Evidence = {}) {
    if (over) return;
    deps.record({
      kind,
      severity,
      sentence,
      evidence: { episode: hexId(12), state: "single", ...stamp(deps.now().ms), ...evidence },
    });
  }

  /** The check looked and got an answer, whatever the answer was. `stillBad`: it
   * ran, but what staff read of it, or soon will, is not over. */
  function good(name: string, stillBad = false): void {
    const check = checks.get(name);
    if (!check) return;
    const now = deps.now().ms;
    if (examAt !== null) {
      const from = Math.max(check.goodAt ?? now - check.everyMs, examAt);
      check.ranMs += Math.max(0, Math.min(now - from, 3 * check.everyMs));
    }
    check.goodAt = now;
    if (stillBad) return;
    check.fails = 0;
    const key = idOf("check_unavailable", name);
    const episode = open.get(key);
    if (!episode) return;
    // It lasted until now, not until the last look that failed.
    episode.lastedMs += now - episode.seenAt;
    episode.seenAt = now;
    end(key, episode);
  }

  /** It has not worked for so long that staff are told. */
  function isFailing(name: string): boolean {
    const check = checks.get(name);
    if (!check || check.fails < FAILING_LOOKS) return false;
    return deps.now().ms - check.failingSince >= FAILING_MS;
  }

  /** The desktop side has a check of this name that failed at about the same time
   * and still does. It tells staff itself: one failure is one entry. */
  function toldThere(name: string, since: number): boolean {
    const reason = native.find((told) => told.check === name)?.reason;
    const last = grown.get(name);
    if (!reason || NEVER_COULD.includes(reason) || !last) return false;
    return last.askedAt - last.at >= FAILING_MS / 2 && last.at >= since - FAILING_MS;
  }

  /** The check could not look. `certain`: no need to wait whether it recovers.
   * `text`: where its usual sentences would not be true. */
  function bad(
    name: string,
    reason: string,
    evidence: Evidence = {},
    certain = false,
    text?: Pick<Sighting, "sentence" | "ended">
  ): void {
    const check = checks.get(name);
    if (!check) return;
    const now = deps.now().ms;
    if (check.fails++ === 0) check.failingSince = now;
    if (!open.has(idOf("check_unavailable", name))) {
      if (!certain && !isFailing(name)) return;
      if (toldThere(name, check.failingSince)) return;
    }
    seen({
      kind: "check_unavailable",
      subject: name,
      severity: "info",
      sentence:
        reason === "switched_off" ? SWITCHED_OFF : (CHECK_SENTENCE[name] ?? "A check did not run."),
      ended: name === "camera" ? "The camera gives a picture again." : "The check runs again.",
      ...text,
      evidence: { ...evidence, check: name, reason },
      since: check.failingSince,
      everyMs: check.everyMs,
    });
  }

  function totals(): Totals {
    const all: Totals = { ...earlier };
    if (examAt === null) return all;
    const of = deps.now().ms - examAt;
    for (const [name, check] of checks) {
      const [ran, should] = earlier[name] ?? [0, 0];
      all[name] = [ran + Math.min(check.ranMs, of), should + of];
    }
    return all;
  }

  function coverage(final: boolean): void {
    const all = new Map(Object.entries(totals()));
    for (const { check, ran, of } of native) {
      // Of a check that both sides have, the one that saw less.
      const [pageRan, pageOf] = all.get(check) ?? [0, 0];
      if (pageOf > 0 && (of <= 0 || pageRan / pageOf < ran / of)) continue;
      all.set(check, [ran * 1000, of * 1000]);
    }
    if (all.size === 0) return;
    single("check_coverage", "info", "How long each check ran in this exam so far.", {
      checks: [...all]
        .map(([name, [ran, of]]) => `${name}:${Math.round(ran / 1000)}/${Math.round(of / 1000)}`)
        .join(","),
      final: final ? "yes" : "no",
    });
  }

  return {
    seen,
    clear,
    isOpen: (kind: string, subject?: string) => open.has(idOf(kind, subject)),
    single,
    good,
    bad,
    isFailing,
    totals,
    isOver: () => over,
    /** The candidate is in the room, or the bell was taken back. */
    enter(): void {
      over = false;
    },
    /** The paper is on screen. A second call for the same sitting changes nothing. */
    openExam(session: string, before: Totals = {}): void {
      over = false;
      if (session !== owner) {
        owner = session;
        earlier = before;
        native = [];
        grown.clear();
        examAt = null;
        resetChecks();
      }
      if (examAt !== null) return;
      examAt = deps.now().ms;
      nextCoverageAt = examAt + FIRST_COVERAGE_MS;
    },
    /** Now and then. An empty answer keeps the last one. */
    tick(nativeChecks: CheckRan[] = []): void {
      const now = deps.now().ms;
      if (nativeChecks.length > 0) {
        native = nativeChecks.filter(
          ({ check, ran, of }) =>
            /^[a-z_]+$/.test(check) && Number.isFinite(ran) && Number.isFinite(of)
        );
        for (const { check, ran } of native) {
          const last = grown.get(check);
          const at = last && ran <= last.ran ? last.at : now;
          grown.set(check, { ran, at, askedAt: now });
        }
      }
      if (examAt === null || now < nextCoverageAt) return;
      const hours = Math.floor((now - examAt) / COVERAGE_EVERY_MS) + 1;
      nextCoverageAt = examAt + hours * COVERAGE_EVERY_MS;
      coverage(false);
    },
    /** The sitting is over: close what is open, then say how long we looked.
     * Nothing begins after this until somebody is in the room again. */
    close(): void {
      for (const [key, episode] of [...open]) endWithExam(key, episode);
      if (examAt !== null) {
        coverage(true);
        earlier = totals();
        examAt = null;
        resetChecks();
      }
      over = true;
    },
  };
}
export type StaffEvents = ReturnType<typeof createStaffEvents>;
