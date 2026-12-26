/** Presentation only: a server draft and a judged submission are different records. */
export type SourceSnapshot = { source: string; language: string };

export function sameSource(a: SourceSnapshot | null | undefined, b: SourceSnapshot): boolean {
  return Boolean(a && a.source === b.source && a.language === b.language);
}

/**
 * Where the candidate's work currently is.
 *
 * This is about the copy on this device, the primary one: it is written on every
 * change and read back on restart, whatever the network does. A quiet backup
 * goes to the server about once a minute (`draft-sync.ts`) and may be behind, so
 * it is not reported here. A full or blocked store means that the newest code
 * exists only in the open editor, and saying "Saved" then would hide its loss.
 */
export function draftStatus(savedOnDevice = true): { label: string; confirmed: boolean } {
  return savedOnDevice
    ? { label: "Saved on this device", confirmed: true }
    : { label: "Not saved on this device", confirmed: false };
}

/** `ended`: the time is over. Nothing can be written or submitted any more, only finished. */
export function connectionDraftAssurance(savedOnDevice: boolean, ended = false): string {
  if (savedOnDevice && ended)
    return "Your code is saved on this device. Your finish can be confirmed once the connection is back. If this lasts, ask an invigilator.";
  return savedOnDevice
    ? "Go on writing: your draft is saved on this device. We’re trying to reconnect. Submit your solution when connected and before the contest ends. If this lasts, ask an invigilator."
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
 * `confirmed`: the server says the session is submitted. Nothing else counts.
 * `closedByServer`: the session was closed when the contest ended (abandoned,
 * contest over), so this request changed nothing and a retry never will.
 * `reopenable`: abandoned, but the contest is running again (extended): the
 * session can be entered again, and was not finished.
 * `terminated`: an invigilator ended the session; finishing changed nothing.
 * None of these: the answer was missing, unreadable or unexpected.
 */
export type FinishReceipt = {
  confirmed: boolean;
  draftSaved: boolean;
  closedByServer?: true;
  reopenable?: true;
  terminated?: true;
  /** How often the session was continued, as the finish answered it. */
  resumeCount?: number;
};

/** What the finish receipt shows. A settled sitting offers no retry and no resume. */
export function finishReceiptView(receipt: FinishReceipt): {
  view: "submitted" | "closed" | "terminated" | "running" | "error";
  settled: boolean;
} {
  if (receipt.confirmed) return { view: "submitted", settled: true };
  if (receipt.closedByServer) return { view: "closed", settled: true };
  if (receipt.terminated) return { view: "terminated", settled: true };
  return { view: receipt.reopenable ? "running" : "error", settled: false };
}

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
        // Finish answers 200 for any session and only turns an active one
        // into submitted, so only a submitted answer confirms. The server has
        // answered: asking again would get the same answer.
        const read = (key: string) =>
          body && typeof body === "object" && key in body
            ? (body as Record<string, unknown>)[key]
            : null;
        const status = read("status");
        const resumeCount = read("resume_count");
        const resumed = typeof resumeCount === "number" ? { resumeCount } : {};
        if (status === "submitted") return { confirmed: true, draftSaved, ...resumed };
        if (status === "terminated")
          return { confirmed: false, terminated: true, draftSaved, ...resumed };
        if (status === "abandoned")
          return read("phase") === "running"
            ? { confirmed: false, reopenable: true, draftSaved }
            : { confirmed: false, closedByServer: true, draftSaved, ...resumed };
        return { confirmed: false, draftSaved };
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
