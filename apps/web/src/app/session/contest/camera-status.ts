export type FooterCameraStatus = "on" | "off" | "starting" | "permitted";

/** Staff permitted this exam without a camera, and there is none that works. */
export const WITHOUT_CAMERA_LABEL = "Camera: permitted without";

export function footerCameraStatus(
  enabled: boolean,
  healthy: boolean,
  error: string | null,
  notNeeded = false
): FooterCameraStatus {
  if (notNeeded) return "permitted";
  // Disabling a track does not clear the preview's previously decoded frame.
  if (!enabled || error) return "off";
  return healthy ? "on" : "starting";
}
