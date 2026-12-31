import assert from "node:assert/strict";
import test from "node:test";

import {
  isArchivedContest,
  isPracticeContest,
  practiceEntryState,
  PRACTICE_TICK_MS,
} from "./practice-card.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-08-15T12:00:00Z");

/**
 * A practice contest as one actually arrives: `is_practice` true, and a window
 * the organiser typed weeks ago. Both facts matter, the stale window is what
 * used to make the card unreachable.
 */
function practice(overrides = {}) {
  return {
    id: "p1",
    title: "Practice",
    start_at: new Date(NOW - 30 * DAY).toISOString(),
    end_at: new Date(NOW - 30 * DAY + 2 * HOUR).toISOString(),
    status: "SCHEDULED",
    is_practice: true,
    ...overrides,
  };
}

test("a practice contest is recognised whatever its dates say", () => {
  // `getContestEntryState` consults this before any time-based branch, so
  // these are the inputs that used to render ENDED with a disabled button on
  // a contest the server opens without complaint.
  for (const [label, dates] of [
    ["thirty days stale", {}],
    ["far past", { start_at: new Date(NOW - 365 * DAY).toISOString() }],
    ["far future", { start_at: new Date(NOW + 365 * DAY).toISOString() }],
    ["unusable dates", { start_at: "", end_at: "" }],
  ]) {
    assert.equal(isPracticeContest(practice(dates)), true, label);
  }
});

test("a graded contest is never mistaken for a practice one", () => {
  // The leak this special case could cause. `is_practice` must be the only
  // thing that diverts a card out of the ordinary time-based path.
  assert.equal(isPracticeContest({ is_practice: false }), false);
});

test("a contest with no is_practice field falls through unchanged", () => {
  // The field is optional, and every contest stored before it existed omits
  // it. Those must keep their existing time-based behaviour exactly.
  assert.equal(isPracticeContest({}), false);
  assert.equal(isPracticeContest({ is_practice: undefined }), false);
});

test("a truthy non-boolean does not count as practice", () => {
  // Guards against a wire value like "false" or 1 quietly unlocking a graded
  // contest's card.
  assert.equal(isPracticeContest({ is_practice: "false" }), false);
  assert.equal(isPracticeContest({ is_practice: 1 }), false);
});

test("the practice card can always be entered", () => {
  const state = practiceEntryState();
  assert.equal(state.canEnter, true);
  assert.equal(state.phase, "live");
  assert.equal(state.sessionType, "new");
});

test("the practice card shows no countdown and no clock times", () => {
  const state = practiceEntryState();

  assert.equal(state.timingLabel, "no time limit");
  assert.equal(state.contestEndsAt, "-");
  assert.equal(state.contestStartsAt, "-");
  assert.equal(state.verificationOpensAt, "-");
});

test("no field of the practice card contains a formatted date", () => {
  // Any real timestamp here would be read off the meaningless window.
  for (const [key, value] of Object.entries(practiceEntryState())) {
    if (typeof value !== "string") continue;
    assert.ok(!/\d{1,2}:\d{2}/.test(value), `${key} looks like a time: ${value}`);
    assert.ok(!/\d{4}/.test(value), `${key} looks like a year: ${value}`);
  }
});

test("the practice wording never says 'practice run'", () => {
  // "Practice run" is the device rehearsal at ?mode=dry-run, which opens no
  // contest at all. Two different things; a candidate told the same words for
  // both cannot know which they are about to start.
  const state = practiceEntryState();
  const wording = `${state.ctaLabel} ${state.statusLabel} ${state.actionHelper} ${state.contestDateLabel}`;
  assert.ok(!/practice run/i.test(wording), wording);
});

test("the practice card says plainly that nothing is scored", () => {
  // Otherwise a candidate cannot tell the rehearsal from the graded round,
  // and the two cards are identical apart from a title.
  assert.match(practiceEntryState().actionHelper, /nothing.*scored/i);
});

test("a practice card does not re-render on contest boundaries", () => {
  // It has no boundary to cross and no countdown to advance.
  assert.equal(PRACTICE_TICK_MS, 60000);
});

// A-05. The API's fifth contest status. `effective_status` returns "archived"
// as stored, the participant list still includes those contests, and
// `sessions.phase()` treats an archived contest as ENDED "practice or not", so
// entry is refused with "this contest has ended". The card vocabulary had no
// such word: an archived practice contest stayed startable and a contest
// archived before its start kept counting down to check-in.
{
  const { readFileSync } = await import("node:fs");
  const { default: vm } = await import("node:vm");
  const { default: ts } = await import("typescript");
  // utils.ts imports through the "@/" alias, which node cannot resolve, so the
  // real decision is sliced out and given its real dependencies.
  const source = readFileSync(new URL("./utils.ts", import.meta.url), "utf8");
  const start = source.indexOf("export function formatDurationUntil(");
  const end = source.indexOf("export function getScheduledContestTickDelay(");
  assert.ok(start >= 0 && end > start);
  const code = ts
    .transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replaceAll("export ", "");
  const context = {
    DEFAULT_VERIFICATION_WINDOW_MINUTES: 20,
    isArchivedContest,
    isPracticeContest,
    practiceEntryState,
    dateTimeFormatter: (options) =>
      new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }),
    Intl,
    Date,
    Number,
    String,
    Math,
  };
  vm.runInNewContext(`${code}; globalThis.out = getContestEntryState;`, context);
  const getContestEntryState = context.out;

  test("a contest far away is counted in days, one that is near to the minute", () => {
    const hour = 3_600_000;
    for (const [ms, text] of [
      [820.8 * hour, "34 days"],
      [48 * hour, "2 days"],
      [48 * hour - 60_000, "47h 59m"],
      [90 * 60_000, "1h 30m"],
      [59 * 60_000, "59m"],
      [0, "now"],
    ])
      assert.equal(context.formatDurationUntil(ms, 0), text);
  });

  const now = Date.parse("2026-12-15T09:00:00Z");
  const base = {
    id: "c",
    title: "t",
    description: null,
    org_name: "AMS",
    question_count: 3,
    verification_window_minutes: 20,
    is_practice: false,
  };
  const archivedCases = {
    "practice, archived after the round": {
      is_practice: true,
      start_at: "2026-11-01T00:00:00Z",
      end_at: "2026-11-02T00:00:00Z",
    },
    "practice, archived, with dates nobody maintained": {
      is_practice: true,
      start_at: "",
      end_at: "",
    },
    "graded, archived three hours before its start": {
      start_at: "2026-12-15T12:00:00Z",
      end_at: "2026-12-15T14:00:00Z",
    },
    "graded, archived inside its check-in window": {
      start_at: "2026-12-15T09:10:00Z",
      end_at: "2026-12-15T11:00:00Z",
    },
    "graded, archived mid-contest": {
      start_at: "2026-12-15T08:00:00Z",
      end_at: "2026-12-15T11:00:00Z",
    },
  };
  for (const [name, fields] of Object.entries(archivedCases)) {
    // The API sends lower case; the comparison must not depend on it.
    for (const status of ["archived", "ARCHIVED"]) {
      test(`an archived contest reads as ended and cannot be entered: ${name} (${status})`, () => {
        const state = getContestEntryState({ ...base, ...fields, status }, now);
        const shown = `${state.statusLabel} / ${state.ctaLabel} / ${state.timingLabel}`;
        assert.equal(state.phase, "ended", shown);
        assert.equal(state.canEnter, false, shown);
        assert.equal(state.statusLabel, "ENDED", shown);
        assert.doesNotMatch(shown, /opens in|starts in|Start practice|Begin Verification/, shown);
        assert.match(state.actionHelper, /closed/);
      });
    }
  }

  test("contests that are not archived keep their card state", () => {
    const window = { start_at: "2026-12-15T12:00:00Z", end_at: "2026-12-15T14:00:00Z" };
    assert.equal(
      getContestEntryState({ ...base, ...window, is_practice: true, status: "scheduled" }, now)
        .ctaLabel,
      "Start practice"
    );
    assert.equal(
      getContestEntryState({ ...base, ...window, status: "scheduled" }, now).phase,
      "too_early"
    );
    const ended = getContestEntryState({ ...base, ...window, status: "ended" }, now);
    assert.equal(ended.phase, "ended");
    assert.match(ended.timingLabel, /^ended at /);
  });

  test("an archived card explains itself instead of the practice or results line", () => {
    const cards = readFileSync(new URL("./ContestCards.tsx", import.meta.url), "utf8");
    assert.match(cards, /const showHelper =[^;]*"ARCHIVED"/);
  });
}
