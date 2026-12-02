import type { TeamLobbyBoard } from "./team-lobby";
/** What changed on the team between two polls, in words worth interrupting for.
 *
 * The board is polled, not pushed, so nothing in it says "this just happened".
 * A teammate claiming a part, finishing it, or the team's work going off to be
 * judged are all visible only as a different board from the one before, and
 * only to someone looking at the panel. In a room where four people are
 * working in separate windows, that is the same as not being told.
 *
 * Own actions are left out: you do not need to be told what you just did.
 */
export type TeamEvent = { id: string; text: string };
/** Enough to carry a burst of changes without stacking notices off-screen. */
const MAX_EVENTS = 3;
const named = (name: string) => name.trim().slice(0, 40) || "A teammate";

export function teamActivity(
  previous: TeamLobbyBoard | null,
  next: TeamLobbyBoard | null
): TeamEvent[] {
  if (!previous || !next || previous.team.uid !== next.team.uid) return [];
  const events: TeamEvent[] = [];
  const before = new Map(
    previous.members.filter((m) => m.member_uid).map((m) => [m.member_uid!, m])
  );
  for (const member of next.members) {
    const was = member.member_uid ? before.get(member.member_uid) : undefined;
    if (!was || member.is_me) continue;
    const who = named(member.display_name);
    if (!was.part_label && member.part_label)
      events.push({
        id: `claim:${member.member_uid}:${member.part_label}`,
        text: `${who} took part ${member.part_label}`,
      });
    else if (was.part_label && !member.part_label)
      events.push({
        id: `release:${member.member_uid}:${was.part_label}`,
        text: `${who} let go of part ${was.part_label}`,
      });
    // `approved` is absent on a server that predates per-member approvals;
    // undefined must never read as "stopped being done".
    if (was.approved === false && member.approved === true)
      events.push({
        id: `done:${member.member_uid}:${next.submission?.revision ?? 0}`,
        text: `${who} is done`,
      });
    else if (was.approved === true && member.approved === false)
      events.push({
        id: `undone:${member.member_uid}:${next.submission?.revision ?? 0}`,
        text: `${who} is working on their part again`,
      });
    if (!was.absent && member.absent)
      events.push({ id: `absent:${member.member_uid}`, text: `${who} was marked absent` });
  }
  // Team-wide news goes first, so a burst of member changes cannot crowd it out.
  const team: TeamEvent[] = [];
  const sent = next.submission?.submitted_revision;
  if (sent != null && sent !== previous.submission?.submitted_revision)
    team.push({
      id: `sent:${sent}`,
      text:
        next.submission?.submitted_by === "deadline"
          ? `Revision ${sent} went at the deadline`
          : `Revision ${sent} sent for judging`,
    });
  const result = next.submission?.last_result;
  if (result && result.revision !== previous.submission?.last_result?.revision)
    team.push({
      id: `judged:${result.revision}`,
      text: `Revision ${result.revision} came back ${result.verdict === "AC" ? "accepted" : (result.verdict ?? "unjudged")}`,
    });
  return [...team, ...events].slice(0, MAX_EVENTS);
}
