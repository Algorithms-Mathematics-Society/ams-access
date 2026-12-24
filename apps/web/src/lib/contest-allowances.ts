/**
 * What staff allowed this computer for this contest, for the exam page.
 *
 * Setup knows it at the door. The exam page did not: a candidate whose second
 * screen staff had permitted was told to disconnect it, and was flagged for it.
 * Kept on the disk, because the app may open the exam page again without setup.
 *
 * A waiver for programs is for the programs that were there when it was used:
 * the ones setup had found, or the ones the exam page was stopping when the
 * waiver came. Setup does not see everything the exam sees, so a waiver that it
 * had no program for waits for the first ones the exam page would stop. They may
 * close and open again. A program started later is stopped like any other, and
 * staff can give another waiver.
 */
const KEY = "ams_contest_allowances";
/** The contest asks for a note about a second screen, and nothing else. */
export const DISPLAY_NOTE_ONLY = "external_display_note_only";
/** Staff can permit programs under either of these. */
const FOR_PROGRAMS = ["restricted_apps", "remote_server"];
/** About how often the server is asked while a program is stopped. */
const ASK_EVERY_MS = 60_000;
/** Below this a moment that has passed is not moved again. */
const SOONEST_MS = 5_000;

type Store = Pick<Storage, "getItem" | "setItem">;
type Grant = { check_kind: string; expires_at_ms?: number };
type Kept = {
  checks: string[];
  /** Names as the scan gives them, in small letters. */
  programs: string[];
  /** Waivers that were used for some of them: the server names them each time. */
  used: string[];
  /** Waivers that still wait for a program. */
  waiting: Grant[];
  /** Setup permitted new names, and no waiver was counted for them yet. */
  uncounted: boolean;
};
const forPrograms = (check: string) => FOR_PROGRAMS.includes(check);
/** Each grant has its own end; the server gives it no other name. */
const idOf = (grant: Grant) => `${grant.check_kind} ${grant.expires_at_ms ?? ""}`;

/** Which of these waivers one use takes: all of one kind, because staff may give
 * the same one to a person and to everybody. Another kind was for something else. */
function forOneUse(waivers: Grant[]): Grant[] {
  const kind = FOR_PROGRAMS.find((check) => waivers.some((grant) => grant.check_kind === check));
  return waivers.filter((grant) => grant.check_kind === kind);
}
function use(kept: Kept, waivers: Grant[]): void {
  const now = waivers.map(idOf);
  kept.used = [...new Set([...kept.used, ...now])];
  kept.waiting = kept.waiting.filter((grant) => !now.includes(idOf(grant)));
}
/** Takes a waiver for the names that setup permitted. */
function count(kept: Kept): void {
  if (kept.uncounted) use(kept, forOneUse(kept.waiting));
  kept.uncounted = false;
}

function read(store: Store, contestId: string): Kept {
  let kept: Record<string, unknown> | null = null;
  try {
    kept = JSON.parse(store.getItem(KEY) ?? "null");
  } catch {
    // Nothing is known.
  }
  if (kept?.contestId !== contestId) kept = null;
  const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value : []);
  const programs = list<string>(kept?.programs);
  return {
    checks: list(kept?.checks),
    programs,
    // An earlier version had `grants`, and counted there also what was not used.
    used: list(kept?.used ?? (programs.length > 0 ? kept?.grants : [])),
    waiting: list(kept?.waiting),
    uncounted: kept?.uncounted === true,
  };
}
function write(store: Store, contestId: string, kept: Kept): void {
  try {
    store.setItem(KEY, JSON.stringify({ contestId, ...kept }));
  } catch {
    // The exam page asks the server as well.
  }
}

/** At the entry: what staff allow now. The programs stay while a waiver does.
 * With null for `grants` the server gave no answer: what an earlier setup for
 * this contest was told stays, and `checks` has only the contest's own choices. */
export function rememberAllowances(
  store: Store,
  contestId: string,
  checks: string[],
  grants: Grant[] | null = []
): void {
  const kept = read(store, contestId);
  if (grants === null) {
    const told = kept.checks.filter((check) => check !== DISPLAY_NOTE_ONLY);
    kept.checks = [...new Set([...told, ...checks])];
    return write(store, contestId, kept);
  }
  kept.checks = checks;
  if (!checks.some(forPrograms)) kept.programs = [];
  kept.waiting = grants.filter(
    (grant) => forPrograms(grant.check_kind) && !kept.used.includes(idOf(grant))
  );
  count(kept);
  write(store, contestId, kept);
}

/** The person goes on with these open, because staff permitted it. */
export function permitPrograms(store: Store, contestId: string, names: string[]): void {
  const kept = read(store, contestId);
  const fresh = names.map((name) => name.toLowerCase());
  if (fresh.some((name) => !kept.programs.includes(name))) kept.uncounted = true;
  kept.programs = [...new Set([...kept.programs, ...fresh])];
  write(store, contestId, kept);
}

export function readAllowances(store: Store, contestId: string): string[] {
  return read(store, contestId).checks;
}

/**
 * Asks the server again now and then, for what staff allow during the exam.
 * What was allowed once stays allowed: a permission that runs out in the middle
 * of the exam is no reason to flag the candidate who was let in with it.
 */
export function createAllowances(deps: {
  store: Store;
  contestId: string;
  /** Null: no answer. */
  fetch: () => Promise<Grant[] | null>;
  now?: () => number;
  /** The clock that the ends of the waivers go by. */
  serverNow?: () => number;
  random?: () => number;
}) {
  const now = deps.now ?? (() => performance.now());
  const random = deps.random ?? Math.random;
  const serverNow = deps.serverNow ?? Date.now;
  const kept = read(deps.store, deps.contestId);
  count(kept);
  /** The programs that are stopped now. */
  let onOverlay: string[] = [];
  let askAt = -Infinity;
  let spread = ASK_EVERY_MS;
  const has = (check: string) => kept.checks.includes(check);
  const permits = (name: string) => kept.programs.includes(name.toLowerCase());

  /** One use of these waivers for all that is stopped now. */
  function permitWith(waivers: Grant[]): void {
    const taken = forOneUse(waivers);
    if (taken.length === 0 || onOverlay.length === 0) return;
    use(kept, taken);
    kept.programs.push(...onOverlay);
    onOverlay = [];
    write(deps.store, deps.contestId, kept);
  }

  function take(grants: Grant[] | null): void {
    if (!grants) return;
    const fresh = grants.map((grant) => grant.check_kind).filter((check) => !has(check));
    if (fresh.length > 0) {
      kept.checks = [...new Set([...kept.checks, ...fresh])];
      write(deps.store, deps.contestId, kept);
    }
    // Nothing is stopped: it waits for the program that it was given for.
    permitWith(grants.filter((grant) => !kept.used.includes(idOf(grant))));
  }

  /** Never rejects, and answers after `ms` at most. */
  async function refresh(ms = 3000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const asked = deps
      .fetch()
      .then(take)
      .catch(() => {});
    await Promise.race([asked, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  return {
    has,
    /** Whether staff let the candidate go on with this program. */
    permits,
    /** After each scan: which of these programs the candidate is stopped for. A
     * waiver from setup that waits is used at once. Staff may also permit them
     * later, so the server is asked about once a minute, each candidate at
     * another moment. */
    stopped(found: string[]): string[] {
      const before = onOverlay.length;
      const names = found.filter((name) => !permits(name));
      onOverlay = names.map((name) => name.toLowerCase());
      permitWith(kept.waiting.filter((grant) => (grant.expires_at_ms ?? 0) > serverNow()));
      if (onOverlay.length === 0) return [];
      // The moment passed while nothing was stopped: a new one, so that candidates who
      // are stopped together do not ask together. Sooner each time that this happens,
      // or a program that comes and goes would put the question off for ever.
      if (before === 0 && askAt < now() && spread >= SOONEST_MS) {
        askAt = now() + random() * spread;
        spread /= 2;
      }
      if (now() < askAt) return names;
      askAt = now() + (0.8 + 0.4 * random()) * ASK_EVERY_MS;
      spread = ASK_EVERY_MS;
      void refresh();
      return names;
    },
    refresh,
  };
}
export type Allowances = ReturnType<typeof createAllowances>;
