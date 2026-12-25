// Submit-button derivation, SUBMIT state only, decoupled from autosave by
// construction: SubmitButtonState has NO save field, and the committed test
// scans this module's source for save identifiers. The save indicators (top
// pill + footer, via deriveSaveIndicator) own save state; this button never
// renders it. See design 2026-07-03-submit-button-decouple §3a/§3d.

/** What the message of the last press means for the next one.
 * `failed`: this press made no submission. `again`: nobody knows, or nothing
 * was sent yet, and pressing once more settles it. `notice`: read it first.
 * `received`: the exam server has the code. */
export type SubmitOutcome = "failed" | "again" | "notice" | "received";

export type SubmitButtonState = {
  isSubmitting: boolean;
  submissionError: string | null;
  /** Left out: the press failed. Only read beside a message. */
  outcome?: SubmitOutcome;
  hasSession: boolean;
  editorEmpty: boolean;
  judgingPending: boolean;
  /** A kept key's earlier code was announced and the next press re-sends it
   * (see `SUBMIT_STALE_CONFIRM_MESSAGE`). Only for the problem it belongs to. */
  armedReplay?: boolean;
};

export type SubmitButtonView = {
  label:
    | "Submit"
    | "Submitting"
    | "Judging…"
    | "Submit Failed"
    | "Submit again"
    | "Submitted"
    | "Send earlier code again";
  disabled: boolean;
  icon: "send" | "spinner";
};

const OUTCOME_LABEL = {
  failed: "Submit Failed",
  again: "Submit again",
  notice: "Submit",
  received: "Submitted",
} as const satisfies Record<SubmitOutcome, SubmitButtonView["label"]>;

export function deriveSubmitButton(state: SubmitButtonState): SubmitButtonView {
  if (state.isSubmitting) {
    return { label: "Submitting", disabled: true, icon: "spinner" };
  }
  if (state.judgingPending) {
    return { label: "Judging…", disabled: true, icon: "spinner" };
  }
  const disabled = !state.hasSession || state.editorEmpty;
  if (state.armedReplay) {
    return { label: "Send earlier code again", disabled, icon: "send" };
  }
  if (state.submissionError) {
    return { label: OUTCOME_LABEL[state.outcome ?? "failed"], disabled, icon: "send" };
  }
  return { label: "Submit", disabled, icon: "send" };
}
