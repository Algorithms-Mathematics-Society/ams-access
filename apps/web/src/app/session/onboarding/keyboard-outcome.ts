export type KeyboardInterceptResult = {
  active: boolean;
  method: string;
  platform: string;
};

export type KeyboardOutcome =
  | { kind: "control_active"; shouldPass: true }
  | {
      kind: "linux_control_checked" | "detection_only" | "unsupported" | "unavailable";
      shouldPass: false;
    }
  | {
      kind: "permission";
      permission: "accessibility" | "input_monitoring";
      shouldPass: false;
    };

export function classifyKeyboardOutcome(result: KeyboardInterceptResult | null): KeyboardOutcome {
  if (!result) return { kind: "unavailable", shouldPass: false };
  if (result.method === "accessibility_denied")
    return { kind: "permission", permission: "accessibility", shouldPass: false };
  if (result.method === "input_monitoring_denied")
    return { kind: "permission", permission: "input_monitoring", shouldPass: false };

  const platform = result.platform.toLowerCase();
  const method = result.method.toLowerCase();
  if (platform === "linux") {
    if (method.includes("unsupported") || method === "none")
      return { kind: "unsupported", shouldPass: false };
    if (method.includes("detect") || method.includes("monitor") || method.includes("watch"))
      return { kind: "detection_only", shouldPass: false };
    if (result.active) return { kind: "linux_control_checked", shouldPass: false };
    return { kind: "unavailable", shouldPass: false };
  }

  if (result.active) return { kind: "control_active", shouldPass: true };
  if (method === "unsupported" || method === "none")
    return { kind: "unsupported", shouldPass: false };
  return { kind: "unavailable", shouldPass: false };
}

/** Stage 3's own words for a working Linux control; also what the review shows. */
export const LINUX_CONTROL_CHECKED_DETAIL =
  "AMS Access temporarily applied and restored the desktop controls it could verify. This check does not prove every system shortcut is blocked. Setup records a warning, and contest entry applies the available controls again.";

/**
 * The review's explanation for a keyboard warning. A working Linux control is
 * advisory by design, so it must not get the "needs attention, ask an
 * invigilator" guidance meant for real failures (D-05). Every other warning
 * keeps that guidance.
 */
export function keyboardWarningDetail(outcome: KeyboardOutcome): string | undefined {
  return outcome.kind === "linux_control_checked" ? LINUX_CONTROL_CHECKED_DETAIL : undefined;
}
