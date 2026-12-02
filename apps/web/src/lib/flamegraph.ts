/** Folded stacks, parsed into the tree a flamegraph draws.
 *
 * The worker already serves this profile as a text artifact. Handing a team
 * the file to download tells them nothing they can act on, so the app reads it
 * and draws it instead.
 *
 * Every bound here exists because the file comes from a profiler: a pathological
 * run can produce far more stacks than a dialog can draw, and the parse happens
 * on the UI thread.
 */
export type FlameFrame = {
  id: number;
  name: string;
  depth: number;
  /** Samples to the left of this frame at its own depth. */
  start: number;
  /** Samples in this frame and everything it called. */
  value: number;
  /** The part whose code this symbol belongs to, when the profile says. */
  owner: string | null;
};
export type FlameProfile = {
  total: number;
  /** Deepest frame, counting the synthetic root as 0. */
  depth: number;
  frames: FlameFrame[];
};
const MAX_LINES = 20_000;
const MAX_DEPTH = 64;
const MAX_FRAMES = 40_000;
const MAX_NAME = 240;
type Node = { name: string; value: number; children: Map<string, Node> };
/** Longest first, so the frame that cost the most reads leftmost at every depth. */
const byWeight = (a: Node, b: Node) => b.value - a.value || (a.name < b.name ? -1 : 1);

export function parseFoldedStacks(text: string, owners?: Map<string, string>): FlameProfile {
  const root: Node = { name: "All samples", value: 0, children: new Map() };
  let lines = 0;
  for (const raw of text.split("\n")) {
    if (++lines > MAX_LINES) break;
    const line = raw.trim();
    if (!line) continue;
    // "frame;frame;frame <count>" — the count is after the last space, and a
    // demangled C++ symbol is full of spaces, so split from the right.
    const cut = line.lastIndexOf(" ");
    if (cut <= 0) continue;
    const count = Number(line.slice(cut + 1));
    if (!Number.isFinite(count) || count <= 0) continue;
    const stack = line.slice(0, cut).split(";").slice(0, MAX_DEPTH);
    root.value += count;
    let node = root;
    for (const raw of stack) {
      const name = raw.trim().slice(0, MAX_NAME) || "[unknown]";
      let child = node.children.get(name);
      if (!child) {
        child = { name, value: 0, children: new Map() };
        node.children.set(name, child);
      }
      child.value += count;
      node = child;
    }
  }
  const frames: FlameFrame[] = [];
  let depth = 0;
  const walk = (node: Node, level: number, start: number) => {
    if (frames.length >= MAX_FRAMES) return;
    frames.push({
      id: frames.length,
      name: node.name,
      depth: level,
      start,
      value: node.value,
      owner: owners?.get(node.name) ?? null,
    });
    if (level > depth) depth = level;
    let offset = start;
    for (const child of [...node.children.values()].sort(byWeight)) {
      walk(child, level + 1, offset);
      offset += child.value;
    }
  };
  if (root.value > 0) walk(root, 0, 0);
  return { total: root.value, depth, frames };
}
/** Which symbols belong to which part, from the per-part shares the API sends.
 *
 * Only the hottest symbols of each part are listed, which is enough: those are
 * the wide frames, and a frame nobody claims is drawn neutral rather than
 * guessed at. */
export function symbolOwners(parts: { owner: string; symbols: [string, number][] }[]) {
  const owners = new Map<string, string>();
  for (const part of parts)
    for (const [symbol] of part.symbols) if (!owners.has(symbol)) owners.set(symbol, part.owner);
  return owners;
}
/** The frames drawn when `root` fills the width: itself and its descendants. */
export function framesUnder(profile: FlameProfile, root: FlameFrame): FlameFrame[] {
  const end = root.start + root.value;
  return profile.frames.filter(
    (f) => f.depth >= root.depth && f.start >= root.start && f.start + f.value <= end
  );
}
