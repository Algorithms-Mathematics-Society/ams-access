/** What a student reads in setup who may take the exam without a camera. */
export const WITHOUT_CAMERA = "Your organizer permitted this exam without a camera.";

/** The face scan ended because there is no camera, and that is permitted. */
export function endedWithoutCamera(permitted: boolean, reason: string): boolean {
  return permitted && ["camera_unavailable", "camera_acquisition_failed"].includes(reason);
}

/** What the review shows. The recorded details of the steps stay as they are. */
export function reviewDetails(
  details: Record<number, string>,
  withoutCamera: boolean
): Record<number, string> {
  return withoutCamera
    ? { ...details, 6: WITHOUT_CAMERA, 7: WITHOUT_CAMERA, 8: WITHOUT_CAMERA }
    : details;
}
