import type { ReadinessObservation } from "./readiness-action";

/** Measurement only. `null` is a failed/unavailable probe. Tauri's established
 * Windows contract can return an empty successful enumeration for the primary
 * display, so `[]` retains the prior single-display result. Policy is evaluated
 * by readinessAction; callers must not turn a thrown/timed-out probe into `[]`. */
export function displayObservation(monitors: readonly unknown[] | null): ReadinessObservation {
  if (monitors === null) return "probe_unavailable";
  return monitors.length <= 1 ? "pass" : "failure";
}

/** From `get_screen_hint`: a second screen that the count of displays does not show.
 * It never keeps anyone out here; the app notes it for staff during the exam. */
const HINTS = {
  same_picture: [
    "Another screen shows the same picture",
    'Press Windows + P and choose "PC screen only", or unplug the other screen. Then check again.',
  ],
  wireless: [
    "A wireless screen is connected",
    "Press Windows + K and disconnect it. Then check again.",
  ],
  made_by_program: [
    "A program adds a second screen",
    'Close that program, or press Windows + P and choose "PC screen only". Then check again.',
  ],
} as const;

export function screenHint(answer: unknown) {
  if (typeof answer !== "string" || !Object.hasOwn(HINTS, answer)) return null;
  const [title, description] = HINTS[answer as keyof typeof HINTS];
  return { title, description };
}
