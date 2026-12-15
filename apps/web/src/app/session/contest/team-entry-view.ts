import type { LobbyState } from "@/lib/team-lobby";

/**
 * Whether the room still does not know if this contest is a team round.
 *
 * The contest payload carries no team flag, so the desktop asks the team
 * endpoint, and a solo contest looks exactly like a team round until it
 * answers. Until the server has said something that proves a team round (a
 * board, any 200, "unpublished", a refusal), the screen must not name a team
 * lobby: solo candidates saw "Team lobby" on every entry, and the raw server
 * text whenever the probe failed (D-01). An unknown answer is still never
 * treated as solo (#314): the paper waits, behind a neutral screen.
 */
export function teamRoundUnresolved(state: LobbyState): boolean {
  return (
    state.board === null &&
    !state.teamConfirmed &&
    (state.status === "loading" || state.status === "error")
  );
}

/** What the neutral entry screen says while the round type is unknown. */
export function teamRoundWaitCopy(state: LobbyState): { label: string; detail?: string } {
  const label = "Opening your contest…";
  if (state.status !== "error") return { label };
  return {
    label,
    detail:
      state.error === "Cannot reach the exam server."
        ? "Cannot reach the exam server. Reconnecting…"
        : "Still checking your contest with the exam server. Reconnecting…",
  };
}
