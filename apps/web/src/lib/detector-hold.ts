/** One detector for the whole sitting. A camera that drops out and comes back
 * gives a new stream; loading the model again for it held up the page. */
export type DetectorHold<T> = {
  /** The detector: loaded once, shared by all who ask. A failed load is forgotten. */
  get(): Promise<T>;
  /** Free it, also when it is still loading. The next get() loads anew. */
  drop(): void;
};

export function createDetectorHold<T>(
  load: () => Promise<T>,
  free: (detector: T) => void
): DetectorHold<T> {
  let held: Promise<T> | null = null;
  return {
    get() {
      if (held) return held;
      const mine = load();
      held = mine;
      mine.catch(() => {
        if (held === mine) held = null;
      });
      return mine;
    },
    drop() {
      const old = held;
      held = null;
      old?.then(free, () => {});
    },
  };
}
