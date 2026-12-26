"use client";

import { useSyncExternalStore } from "react";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";

/** The input level, outside React state: it changes eight times a second. */
export function createLevelStore() {
  let level = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => level,
    set(next: number) {
      if (next === level) return;
      level = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type LevelStore = ReturnType<typeof createLevelStore>;

/** The only part of Settings that draws again when the level moves. */
export function MicLevelBar({ store, active }: { store: LevelStore; active: boolean }) {
  const level = useSyncExternalStore(store.subscribe, store.get, () => 0);
  return (
    <ProgressBar
      label="Input level"
      value={level}
      max={100}
      hasValueLabel
      variant={active ? "success" : "neutral"}
    />
  );
}
