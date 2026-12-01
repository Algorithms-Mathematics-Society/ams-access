import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Mic, MicOff, ChevronDown } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Popover } from "@astryxdesign/core/Popover";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { TeamVoiceSnapshot } from "@/lib/team-voice-engine";
import { voiceErrorAdvice } from "@/lib/team-voice-presentation";
import { acquireOrdinaryEscape } from "../escape-ownership";

function hasVisiblePriorityDialog() {
  // The voice Popover itself is a dialog; only another visible dialog outranks it.
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')
  ).some(
    (dialog) =>
      dialog.getAttribute("aria-label") !== "Team voice settings" &&
      !dialog.closest("[hidden], [inert]") &&
      dialog.getClientRects().length > 0 &&
      getComputedStyle(dialog).visibility !== "hidden"
  );
}

/** Presentation moves; the owning voice session stays mounted across lobby entry. */
export function TeamVoicePresentation({
  compact,
  toolbarTarget,
  cameraTarget,
  lobbyTarget,
  suspended,
  snapshot,
  notice,
  onToggleMute,
  onDismiss,
  children,
}: {
  compact: boolean;
  toolbarTarget: HTMLElement | null;
  cameraTarget?: HTMLElement | null;
  lobbyTarget?: HTMLElement | null;
  suspended: boolean;
  snapshot: TeamVoiceSnapshot | null;
  notice?: string | null;
  onToggleMute: () => void;
  onRequestJoin: () => void;
  onDismiss: () => void;
  canJoin: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  useEffect(() => {
    if (suspended || !compact) {
      setExpanded(false);
      onDismiss();
    }
  }, [suspended, compact]);
  useEffect(() => {
    if (!expanded || suspended || !compact || !(cameraTarget || toolbarTarget)) return;
    const releaseEscape = acquireOrdinaryEscape();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (suspendedRef.current) return;
        if (hasVisiblePriorityDialog()) return;
        event.preventDefault();
        setExpanded(false);
        onDismiss();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("keydown", escape, true);
      releaseEscape();
    };
  }, [expanded, suspended, compact, toolbarTarget, cameraTarget]);
  if (!compact) return lobbyTarget ? createPortal(children, lobbyTarget) : null;
  const target = cameraTarget || toolbarTarget;
  if (!target) return null;
  const connected = snapshot?.status === "connected" || snapshot?.status === "reconnecting";
  const busy = snapshot?.status === "connecting";
  const reconnecting =
    snapshot?.status === "reconnecting" ||
    snapshot?.peers.some((peer) => peer.link === "reconnecting");
  const attention = Boolean(notice || snapshot?.error);
  const micReady = snapshot?.status === "connected" && !attention;
  const micColor = !micReady
    ? "var(--color-text-yellow)"
    : snapshot?.muted
      ? "var(--color-text-red)"
      : "var(--color-text-green)";
  const speakers = snapshot?.peers
    .filter((peer) => peer.speaking && !peer.muted)
    .map((peer) => peer.displayName);
  return (
    <>
      {cameraTarget &&
        toolbarTarget &&
        createPortal(
          <Text role="status" aria-live="polite" maxLines={1}>
            {speakers?.length ? `Speaking: ${speakers.join(", ")}` : ""}
          </Text>,
          toolbarTarget
        )}
      {createPortal(
        <HStack
          gap={2}
          align="center"
          wrap="wrap"
          style={{ flexShrink: 0, minWidth: 0, maxWidth: "100%" }}
          inert={suspended || undefined}
          role="group"
          aria-label="Team voice"
        >
          <Button
            size="sm"
            variant="secondary"
            isIconOnly
            label={
              connected
                ? snapshot?.muted
                  ? "Unmute microphone"
                  : "Mute microphone"
                : "Voice disconnected"
            }
            aria-keyshortcuts="Control+Shift+M"
            aria-pressed={micReady && !snapshot?.muted}
            tooltip={
              connected
                ? snapshot?.muted
                  ? "Unmute microphone"
                  : "Mute microphone"
                : "Open voice menu to connect"
            }
            icon={
              connected && !snapshot?.muted ? (
                <Mic style={{ color: micColor }} />
              ) : (
                <MicOff style={{ color: micColor }} />
              )
            }
            onClick={() => {
              if (connected) onToggleMute();
              else setExpanded(true);
            }}
            isDisabled={suspended}
          />
          <Popover
            label="Team voice settings"
            alignment="end"
            width="min(calc(100vw - var(--spacing-8)), calc(var(--spacing-10) * 10))"
            isOpen={expanded && !suspended}
            hasEscapeDismiss={false}
            onOpenChange={(open) => {
              if (
                !open &&
                !suspendedRef.current &&
                !hasVisiblePriorityDialog() &&
                document.activeElement?.closest('[role="dialog"][aria-label="Team voice settings"]')
              )
                triggerRef.current?.focus({ preventScroll: true });
              if (!open) onDismiss();
              setExpanded(open);
            }}
            isEnabled={!suspended}
            content={
              <>
                <Text role="status">
                  {busy
                    ? "Connecting…"
                    : connected
                      ? reconnecting
                        ? "Reconnecting…"
                        : "Connected"
                      : "Disconnected"}
                </Text>
                {snapshot?.peers.map((peer) => (
                  <Text
                    key={peer.memberUid}
                    style={{
                      color: !peer.link ? "var(--color-text-green)" : "var(--color-text-yellow)",
                    }}
                  >
                    {peer.displayName}: {peer.link || "connected"}
                  </Text>
                ))}
                {children}
              </>
            }
          >
            <Button
              ref={triggerRef}
              size="sm"
              variant="secondary"
              label="Team voice settings"
              isIconOnly
              icon={<ChevronDown aria-hidden="true" />}
              // Only candidate-facing advice, never the engine's internal error string.
              tooltip={
                notice || voiceErrorAdvice(snapshot?.error ?? null) || "Open team voice settings"
              }
              isDisabled={suspended}
            />
          </Popover>
        </HStack>,
        target
      )}
    </>
  );
}
