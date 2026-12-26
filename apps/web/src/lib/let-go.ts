/**
 * Close a detector. It is closed in the clean-up of a screen, where an error
 * would take down the whole page of the exam, and nobody needs it any more:
 * whatever it says about being closed is noted and goes no further.
 */
export function letGo(detector: { close?: () => void; dispose?: () => void } | null | undefined) {
  try {
    detector?.close?.();
    detector?.dispose?.();
  } catch (error) {
    console.warn("[proctor] a detector failed while it was closed:", error);
  }
}
