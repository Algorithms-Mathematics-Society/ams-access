/** Where a found face is, in shares of the camera picture (0 to 1). */
export type FaceBox = { cx: number; cy: number; w: number; h: number };
export type FacePose = { yaw: number; pitch: number; roll: number };

/** The drawn oval: its middle and its half width and half height. */
const GUIDE = { x: 0.5, y: 0.48, halfWidth: 0.22, halfHeight: 0.37 };

/** How far the face is from the middle. The picture is mirrored, so is `dx`. */
const fromMiddle = (box: FaceBox) => ({ dx: 1 - box.cx - GUIDE.x, dy: box.cy - GUIDE.y });

/** Only a face in here can be captured. */
export function insideGuide(box: FaceBox): boolean {
  const { dx, dy } = fromMiddle(box);
  const { halfWidth: rx, halfHeight: ry } = GUIDE;
  const centerInside = (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1.8;
  const sizeOk = box.w >= 0.1 && box.w <= 0.72 && box.h >= 0.12 && box.h <= 0.92;
  return centerInside && sizeOk;
}

/** What to do for a face that was found outside the guide. */
export function moveIntoGuide(box: FaceBox): string {
  if (box.w > 0.72 || box.h > 0.92) return "Step back a little";
  if (box.w < 0.1 || box.h < 0.12) return "Move a bit closer";
  const { dx, dy } = fromMiddle(box);
  if (Math.abs(dx) / GUIDE.halfWidth >= Math.abs(dy) / GUIDE.halfHeight)
    return dx < 0 ? "Move your face right" : "Move your face left";
  return dy < 0 ? "Move your face down" : "Move your face up";
}

/** Whether a face inside the guide may be captured now, and what to do if not. */
export function faceQuality(box: FaceBox, pose: FacePose): { ok: boolean; hint: string } {
  if (Math.abs(pose.roll) > 30) return { ok: false, hint: "Keep your head level" };
  if (box.cy < 0.12) return { ok: false, hint: "Move your face down" };
  if (box.cy > 0.88) return { ok: false, hint: "Move your face up" };
  if (Math.abs(pose.yaw) > 22) return { ok: false, hint: "Look straight at the camera" };
  return { ok: true, hint: "Hold still..." };
}
