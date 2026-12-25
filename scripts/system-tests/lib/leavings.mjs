import { expect, sleep, until } from "./process.mjs";

/** What a leaving can be written as: its program, or the leaving itself. */
const LEAVING = ["focus_loss", "program_in_front", "unknown_window_over_exam"];
/** Ends a leaving that was written as such. */
const RESUMED = "focus_resumed";
/** By now also the slowest look has said what it saw, and the entry is written. */
const SETTLED_MS = 8_000;

/**
 * The leavings staff read about: one episode each, begun once and ended at most once.
 * A window that lies on top of an exam that has the keyboard is told once as well, but it
 * is no leaving: `stands_in` in program_watch.rs never lets it have the entry of one.
 */
export function leavingsRecorded(entries) {
  const episodes = new Map();
  for (const { kind, payload } of entries) {
    if (![...LEAVING, RESUMED].includes(kind)) continue;
    const id = payload?.episode;
    const episode = episodes.get(id) ?? { begun: 0, ended: 0, left: true };
    if (kind === RESUMED || payload?.state === "end") episode.ended += 1;
    else {
      episode.begun += 1;
      episode.left = payload?.place !== "on_top";
    }
    episodes.set(id, episode);
  }
  const seen = JSON.stringify(entries.map(({ kind, detail }) => ({ kind, detail })));
  expect(!episodes.has(undefined), `an entry has no episode: ${seen}`);
  for (const [id, { begun, ended }] of episodes)
    expect(begun === 1 && ended <= 1, `${id} was begun ${begun} and ended ${ended} times: ${seen}`);
  return [...episodes.values()].filter(({ left }) => left).length;
}

/**
 * One leaving is one entry. `least` and `most` differ only where nobody can say whether two
 * were one. Entries that come late count as well.
 */
export async function expectOneEntryEach(read, { least, most = least }, settledMs = SETTLED_MS) {
  const check = async () => {
    const entries = await read();
    const count = leavingsRecorded(entries);
    const seen = JSON.stringify(entries.map(({ kind, detail }) => ({ kind, detail })));
    const wanted = least === most ? `${least}` : `${least} to ${most}`;
    expect(count >= least && count <= most, `left ${wanted} times, recorded ${count}: ${seen}`);
    return count;
  };
  await until("every leaving is recorded", check);
  await sleep(settledMs);
  return check();
}
