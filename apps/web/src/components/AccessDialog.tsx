"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { acquireOrdinaryEscape } from "@/app/session/contest/escape-ownership";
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
  onClose: () => void;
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

  // Every caller is dismissible (purpose "form"): while open, the desktop's
  // native keyboard hook lets Escape through so the dialog can close (V-10).
  useEffect(() => (open ? acquireOrdinaryEscape() : undefined), [open]);

  return (
    <Dialog
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      purpose="form"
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
            onOpenChange={(next) => {
              if (!next) onClose();
            }}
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
