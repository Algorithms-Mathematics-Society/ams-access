/**
 * What the program check of setup makes of one scan.
 *
 * Two kinds. Some programs have to be closed before the exam, as always; only
 * staff can permit one (their waiver). Any other listed program that has a window
 * is asked for politely: after two looks that still found it the person goes on,
 * and the desktop side writes one note for staff.
 */
export type OpenProgram = {
  /** Stable small name, the same on every system. */
  key: string;
  /** The name people know. */
  program: string;
  /** Where its window is; "background" without one. */
  place: string;
};
/** `scan_processes`. `found` has to be closed. `open` never blocks; desktop
 * versions and systems that cannot tell leave it out or empty. */
export type EntryScan = { found: string[]; clean: boolean; open?: OpenProgram[] | null };
/** What the person was asked before going on with a program still open. */
export type Asked = "asked_to_close" | "close_requested" | "could_not_close";
export type NamedProgram = { key: string; label: string };
export type PleaseClose = NamedProgram & { place: string };

/** Looks that were asked for by the person and still found the program. */
export const HONEST_TRIES = 2;

const PRETTY: Record<string, string> = {
  obs: "OBS Studio",
  discord: "Discord (streaming)",
  teamviewer: "TeamViewer",
  anydesk: "AnyDesk",
  wireshark: "Wireshark",
  "cheat engine": "Cheat Engine",
};

export function readEntryScan(scan: EntryScan): { must: NamedProgram[]; please: PleaseClose[] } {
  const must = scan.found.map((name) => ({
    key: name,
    label: PRETTY[name.toLowerCase()] ?? name,
  }));
  const known = new Set(must.flatMap(({ key, label }) => [key.toLowerCase(), label.toLowerCase()]));
  const please = new Map<string, PleaseClose>();
  for (const { key, program, place } of Array.isArray(scan.open) ? scan.open : []) {
    // Without a window there is nothing the person could see and close.
    if (place === "background" || known.has(key) || known.has(program.toLowerCase())) continue;
    please.set(key, { key, label: program, place });
  }
  return { must, please: [...please.values()] };
}

/** Whether the person may go on. */
export function mayContinue(
  scan: { must: NamedProgram[]; please: NamedProgram[] },
  tries: number,
  allowed: boolean
): boolean {
  return (scan.must.length === 0 || allowed) && (scan.please.length === 0 || tries >= HONEST_TRIES);
}

/** The note about programs that were still open, for `note_programs_still_open`.
 * The desktop side keeps it and sends it once the exam has begun. */
export function stillOpenNote(
  please: PleaseClose[],
  asked: ReadonlyMap<string, Asked>,
  tries: number
) {
  return please.map(({ key, place }) => ({
    key,
    place,
    asked: asked.get(key) ?? ("asked_to_close" as Asked),
    tries,
  }));
}
