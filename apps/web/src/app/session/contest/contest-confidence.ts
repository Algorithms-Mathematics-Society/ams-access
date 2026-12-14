/** Presentation only: a server draft and a judged submission are different records. */
export type SourceSnapshot = { source: string; language: string };

export function sameSource(a: SourceSnapshot | null | undefined, b: SourceSnapshot): boolean {
  return Boolean(a && a.source === b.source && a.language === b.language);
}

/**
 * Where the candidate's work currently is.
 *
 * Drafts are not sent to the server. They are written to this device on every
 * change and read back on restart, so the network is never a failure mode.
 * The device is: a full or blocked store means the draft exists only in the
 * open editor, and saying "Saved" then would hide the loss of the only copy.
 *
 * Kept as a function rather than inlined so the footer keeps one place to ask,
 * and so restoring server drafts later means changing this and nothing else.
 */
export function draftStatus(savedOnDevice = true): { label: string; confirmed: boolean } {
  return savedOnDevice
    ? { label: "Saved on this device", confirmed: true }
    : { label: "Not saved on this device", confirmed: false };
}

export function connectionDraftAssurance(savedOnDevice: boolean): string {
  return savedOnDevice
    ? "Your draft is saved on this device. We’re trying to reconnect. Submit your solution when connected and before the contest ends."
    : "Some changes could not be saved on this device. Keep this app open and ask an invigilator for help.";
}

export function submissionComparison(current: SourceSnapshot, submitted?: SourceSnapshot): string {
  // Historical API records omit source. Absence must never imply a match.
  if (!submitted) return "";
  return sameSource(submitted, current)
    ? "Current code matches"
    : "Code or language changed since submission";
}

/**
 * `confirmed`: the server recorded this finish (the session is submitted).
 * `closedByServer`: the server had already closed the session when the
 * contest ended, so this request changed nothing and a retry never will.
 */
export type FinishReceipt = { confirmed: boolean; draftSaved: boolean; closedByServer?: true };

/** Finishing acknowledges the session only; it never proves a failed draft save succeeded. */
export async function requestFinish(deps: {
  save: () => Promise<boolean>;
  finish: () => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
  wait: (attempt: number) => Promise<void>;
  isCancelled?: () => boolean;
}): Promise<FinishReceipt> {
  let draftSaved = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (deps.isCancelled?.()) return { confirmed: false, draftSaved };
    try {
      draftSaved = (await deps.save()) || draftSaved;
    } catch {
      /* A later failed retry cannot erase an acknowledged, locked-source save. */
    }
    if (deps.isCancelled?.()) return { confirmed: false, draftSaved };
    try {
      const response = await deps.finish();
      const body = await response.json().catch(() => null);
      if (response.ok) {
        // Finish answers 200 for any session, and only an active one becomes
        // submitted. The end-of-contest sweep may have closed it first.
        const status = body && typeof body === "object" && "status" in body ? body.status : null;
        return status === "abandoned"
          ? { confirmed: false, closedByServer: true, draftSaved }
          : { confirmed: true, draftSaved };
      }
      const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
      if (code === "SESSION_ALREADY_SUBMITTED") return { confirmed: true, draftSaved };
      // A deadline being over does not acknowledge this request or its drafts.
      if (code === "CONTEST_ENDED") return { confirmed: false, draftSaved };
    } catch {
      /* Bounded retry; never claim there is a background uploader. */
    }
    if (attempt < 3) await deps.wait(attempt);
  }
  return { confirmed: false, draftSaved };
}
