import { useCallback, useEffect, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { HStack } from "@astryxdesign/core/Stack";
import { AccessDialog } from "@/components/AccessDialog";
import { type BufferedAnswer, sameAnswer } from "../answer-buffer";

// The details toggle says what it opens (its default name is "Expand").
const DETAILS_NAMES = {
  en: {
    "@astryx.banner.expand": "Show details of the kept code",
    "@astryx.banner.collapse": "Hide details of the kept code",
  },
};

// Focus follows the candidate's action once the notice has re-rendered:
// to "Show kept code" after Hide, into the notice after Show, and to the
// editor when the last copy was discarded.
function focusNext(selector: string) {
  requestAnimationFrame(() =>
    (
      document.querySelector<HTMLElement>(selector) ??
      document.querySelector<HTMLElement>(".cm-content")
    )?.focus()
  );
}

/**
 * Shown when this device keeps code for a problem that the editor does not
 * show: a restore opened the server's copy over different code this device
 * held, or Restore swapped the editor's code out. That code is kept aside,
 * not dropped, until the candidate restores or discards it.
 *
 * One line with Restore and Hide; the details fold away (at 1024x640 the
 * full text left the editor under 120 px). Hide keeps every copy and leaves a
 * small button to bring the notice back; only "Discard this copy" deletes,
 * and asks first.
 *
 * `onlyInMemory`: setting it aside failed (storage full or blocked), so the
 * problem is not saved on this device until the candidate chooses.
 * `restoreFailed`: Restore could not save on this device, so nothing changed;
 * it stays kept and Restore retries. Both open the details, and say that
 * discarding kept copies frees space. `more`, `droppedOldest`: older kept
 * copies (see `keep`). `locked`: after the bell the editor cannot be changed,
 * so there is no restore; the code stays kept. `copy`: the copy offered, so
 * that the question about discarding is about that one and no other.
 * `suspended`: a screen that has to be seen lies over the room, and the
 * question, which would lie over that screen, is taken back.
 */
export function KeptDraftNotice({
  copy,
  onRestore,
  onDismiss,
  onHide,
  onShow,
  hidden = false,
  onlyInMemory = false,
  restoreFailed = false,
  listFull = false,
  more = 0,
  droppedOldest = false,
  locked = false,
  suspended = false,
}: {
  copy: BufferedAnswer;
  onRestore: () => void;
  onDismiss: () => void;
  onHide?: () => void;
  onShow?: () => void;
  /** Put out of the way by the candidate; every copy is still kept. */
  hidden?: boolean;
  onlyInMemory?: boolean;
  restoreFailed?: boolean;
  /** A held copy's Restore needs the oldest of the full list discarded; the
   * Restore action then does that (the room's next press makes room). */
  listFull?: boolean;
  /** How many older kept copies there are besides this one. */
  more?: number;
  /** The oldest kept copy was dropped to stay within the cap. */
  droppedOldest?: boolean;
  locked?: boolean;
  suspended?: boolean;
}) {
  // The copy the candidate is asked about. Anything that closes the question
  // ends it, so that it never comes back by itself.
  const [asked, setAsked] = useState<BufferedAnswer | null>(null);
  const asking = asked !== null && !suspended && sameAnswer(asked, copy);
  useEffect(() => {
    if (!asking) setAsked(null);
  }, [asking]);
  useEffect(() => setAsked(null), [locked]);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldRestoreFocus = useCallback(() => !suspendedRef.current, []);
  const copies = more + 1;
  if (hidden)
    return (
      <div
        data-kept-notice="hidden"
        style={{
          display: "flex",
          justifyContent: "flex-end",
          flexShrink: 0,
          paddingInline: "var(--spacing-2)",
        }}
      >
        <Button
          label={`Show kept code (${copies})`}
          variant="ghost"
          size="sm"
          onClick={() => {
            onShow?.();
            focusNext("[data-kept-notice=shown] button");
          }}
        />
      </div>
    );
  const storageShort = (restoreFailed && !listFull) || onlyInMemory;
  const title = listFull
    ? "Three earlier copies are already kept"
    : restoreFailed
      ? "Restore failed: nothing was changed"
      : onlyInMemory
        ? "Other code for this problem is not saved on this device"
        : `Other code for this problem is kept${copies > 1 ? ` (${copies} copies)` : ""}`;
  const kept = onlyInMemory
    ? "Code for this problem that is not in the editor could not be set aside on this device, so this problem is not saved here until you restore it or discard it."
    : "Code for this problem that is not in the editor is kept on this device.";
  const older = more ? ` ${more} older ${more === 1 ? "copy is" : "copies are"} kept too.` : "";
  const dropped = droppedOldest ? " The oldest kept copy was dropped to make room." : "";
  const action = locked
    ? " The editor is locked, so it cannot be put back."
    : listFull
      ? " To restore it, the code in the editor must be kept too, and three earlier copies already are. Discard oldest and restore discards the oldest of them, then restores this copy. Nothing is discarded until you press it."
      : restoreFailed
        ? " Restore could not save it on this device, so nothing was changed and it stays kept. Restore again to retry."
        : " Restore swaps it with the code in the editor, which is kept in its place. Hide keeps it and puts this notice away.";
  const space =
    storageShort && !listFull ? " Discarding kept copies frees space on this device." : "";
  return (
    <div data-kept-notice="shown" style={{ display: "contents" }}>
      <InternationalizationProvider locale="en" overrides={DETAILS_NAMES}>
        <Banner
          // Remounted on a failure so its details open then, not only at first.
          key={storageShort ? "open" : "folded"}
          status="warning"
          container="section"
          title={title}
          defaultIsExpanded={storageShort}
          endContent={
            <>
              {locked ? null : (
                <Button
                  label={listFull ? "Discard oldest and restore" : "Restore"}
                  variant="secondary"
                  size="sm"
                  onClick={onRestore}
                />
              )}
              <Button
                label="Hide"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onHide?.();
                  focusNext("[data-kept-notice=hidden] button");
                }}
              />
            </>
          }
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              columnGap: "var(--spacing-3)",
              rowGap: "var(--spacing-1)",
            }}
          >
            <span>{`${kept}${older}${dropped}${action}${space} Discard this copy deletes it.`}</span>
            <Button
              label="Discard this copy"
              variant="ghost"
              size="sm"
              onClick={() => setAsked(copy)}
            />
          </div>
        </Banner>
      </InternationalizationProvider>
      {!suspended && (
        <AccessDialog
          open={asking}
          onClose={() => setAsked(null)}
          title="Discard this copy?"
          subtitle="It is deleted and cannot be brought back. The code in the editor stays."
          width="min(100%, calc(var(--spacing-10) * 12))"
          labelId="discard-kept-copy-dialog"
          shouldRestoreFocus={shouldRestoreFocus}
        >
          <HStack gap={2} justify="end">
            <Button label="Cancel" onClick={() => setAsked(null)} />
            <Button
              label="Discard copy"
              variant="destructive"
              onClick={() => {
                setAsked(null);
                onDismiss();
                // The next copy is offered in place; after the last, the editor.
                focusNext("[data-kept-notice=shown] button");
              }}
            />
          </HStack>
        </AccessDialog>
      )}
    </div>
  );
}
