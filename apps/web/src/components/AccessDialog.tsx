"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";

/** Shared native dialog shell. Business state and actions remain with callers. */
export function AccessDialog({
  open,
  onClose,
  title,
  subtitle,
  width,
  height,
  children,
  labelId,
  shouldRestoreFocus,
}: {
  open: boolean;
  /** Without it nobody can put the dialog away: no cross, no Escape, no click beside it. */
  onClose?: () => void;
  title: string;
  subtitle?: string;
  width: string;
  /** Fill this height rather than hugging the content: for a dialog that is a
   *  view rather than a prompt. Dialog itself only caps a height, so the
   *  content region claims it. */
  height?: string;
  children: ReactNode;
  labelId: string;
  shouldRestoreFocus?: () => boolean;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  // Keep the original opener through React StrictMode's effect replay.
  // Astryx restores on isOpen=false; app callers may unmount the dialog instead.
  useLayoutEffect(() => {
    if (!open) {
      openerRef.current = null;
      return;
    }
    if (!openerRef.current && document.activeElement instanceof HTMLElement) {
      openerRef.current = document.activeElement;
    }
    const opener = openerRef.current;
    const dialog = document.querySelector<HTMLDialogElement>(`[data-dialog-id="${labelId}"]`);
    return () => {
      queueMicrotask(() => {
        if (dialog?.isConnected && dialog.open) return;
        if (shouldRestoreFocus && !shouldRestoreFocus()) return;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
      });
    };
  }, [open, labelId, shouldRestoreFocus]);

  // A browser may close a dialog on a second Escape without asking the page.
  const stays = open && !onClose;
  useLayoutEffect(() => {
    if (!stays) return;
    const dialog = document.querySelector<HTMLDialogElement>(`[data-dialog-id="${labelId}"]`);
    const again = () => dialog?.showModal();
    dialog?.addEventListener("close", again);
    return () => dialog?.removeEventListener("close", again);
  }, [stays, labelId]);

  return (
    <Dialog
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) onClose?.();
      }}
      purpose={onClose ? "form" : "required"}
      padding={6}
      width={width}
      maxHeight={height ?? "calc(100dvh - var(--spacing-8))"}
      aria-label={title}
      data-dialog-id={labelId}
      style={{ borderColor: "var(--color-border)" }}
    >
      <Layout
        header={
          <DialogHeader
            id={labelId}
            title={title}
            subtitle={subtitle}
            onOpenChange={
              onClose &&
              ((next) => {
                if (!next) onClose();
              })
            }
            hasDivider
          />
        }
        content={
          <LayoutContent padding={6}>
            {height ? (
              <div style={{ minHeight: `calc(${height} - var(--spacing-12))` }}>{children}</div>
            ) : (
              children
            )}
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
