import type { KeyboardInterceptResult } from "@ams/api-client";

/**
 * On Linux the keyboard check switches the desktop's shortcuts off and on again,
 * and the desktop shows it. Once per run of the app is enough for Home, which only
 * informs: setup always checks for itself.
 */
let proven: KeyboardInterceptResult | null = null;

export function rememberKeyboard(
  platform: string | undefined,
  result: KeyboardInterceptResult | null
) {
  proven = platform === "linux" && result?.active ? result : null;
}

/** Null when the check has to run. */
export function provenKeyboard(
  platform: string | undefined,
  rescan: boolean,
  /** False only when the native side said that nothing is left to put back. */
  restorePending: boolean | undefined
): KeyboardInterceptResult | null {
  return platform === "linux" && !rescan && restorePending === false ? proven : null;
}
