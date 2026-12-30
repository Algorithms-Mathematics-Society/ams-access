/** The camera as staff know it. The label is not known of the one in the face scan. */
export type UsedCamera = { id: string; label: string | null };

export function usedCamera(track: MediaStreamTrack | undefined): UsedCamera | null {
  const id = track?.getSettings?.().deviceId;
  return id ? { id, label: track.label || null } : null;
}

/** What staff read when the camera is another one than before, or null when it is not. */
export function cameraChangeSentence(before: UsedCamera | null, now: UsedCamera): string | null {
  if (!before || before.id === now.id) return null;
  if (!before.label)
    return "The exam uses another camera than the face scan, or the same one at another USB port.";
  return before.label === now.label
    ? "The camera is connected at another USB port now."
    : "The exam uses another camera now.";
}
