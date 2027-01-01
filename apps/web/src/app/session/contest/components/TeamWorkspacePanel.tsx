import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Check } from "lucide-react";
import { acquireOrdinaryEscape } from "../escape-ownership";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { TabList, Tab } from "@astryxdesign/core/TabList";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { AccessDialog } from "@/components/AccessDialog";
import type { LobbyState, TeamLobbyBoard } from "@/lib/team-lobby";
import { TeamVotePanel } from "./TeamVotePanel";

const TeamResultsView = dynamic(() => import("./TeamResultsView"), {
  ssr: false,
  loading: () => <Text role="status">Opening…</Text>,
});
type Section = "progress" | "integration" | "live" | "benchmarks";
const SECTIONS: { value: Section; label: string }[] = [
  { value: "progress", label: "Progress" },
  { value: "integration", label: "Integration" },
  { value: "live", label: "Standings" },
  { value: "benchmarks", label: "Benchmarks" },
];
/** A verdict is a judgement, so it carries a word as well as a colour. */
function verdictBadge(part: TeamLobbyBoard["parts"][number]) {
  if (!part.submission_status) return <Badge variant="neutral" label="Not submitted" />;
  if (part.verdict === "AC") return <Badge variant="success" label="Accepted" />;
  if (part.verdict) return <Badge variant="error" label={part.verdict} />;
  return <Badge variant="info" label="Judging" />;
}
/** Who holds each part, where it stands, and who has finished. One row per
 *  part; everything else about a part lives in its own tab. */
export function Roster({ board }: { board: TeamLobbyBoard }) {
  const members = board.members ?? [];
  const approvalKnown = members.some((m) => m.approved !== undefined);
  return (
    <VStack gap={0}>
      {board.parts.map((part) => {
        const member = members.find((m) => m.part_label === part.label);
        return (
          <HStack
            key={part.label}
            gap={3}
            align="center"
            style={{
              padding: "var(--spacing-2) var(--spacing-3)",
              borderBottom: "1px solid var(--color-border)",
            }}
          >
            <Text style={{ width: "4ch", flexShrink: 0 }}>{part.problem_label || part.label}</Text>
            <Text
              style={{
                flex: "2 1 0",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {part.title ?? "-"}
            </Text>
            <Text
              type="supporting"
              style={{
                flex: "1 1 0",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {part.holder_is_me ? "You" : (part.holder ?? "Unclaimed")}
            </Text>
            {verdictBadge(part)}
            {approvalKnown && (
              <HStack
                align="center"
                justify="center"
                style={{
                  width: "var(--spacing-4)",
                  flexShrink: 0,
                  color: member?.approved ? "var(--color-text-green)" : "var(--color-text-faint)",
                }}
              >
                <VisuallyHidden>{member?.approved ? "Done" : "Not done yet"}</VisuallyHidden>
                {member?.approved ? <Check size={15} aria-hidden /> : <Text aria-hidden>·</Text>}
              </HStack>
            )}
          </HStack>
        );
      })}
    </VStack>
  );
}
/** Reuses the owner's polled board; opening the panel performs no requests. */
export default function TeamWorkspacePanel({
  state,
  contestUid,
  onApprove,
  onWithdraw,
  suspended,
}: {
  state: LobbyState;
  contestUid: string;
  onApprove: (revision: number) => void;
  onWithdraw: (revision: number) => void;
  suspended: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<Section>("progress");
  useEffect(() => {
    if (suspended || !state.board) setOpen(false);
  }, [suspended, state.board]);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldRestoreFocus = useCallback(() => !suspendedRef.current, []);
  useEffect(() => {
    if (!open || suspended || !state.board) return;
    const releaseEscape = acquireOrdinaryEscape();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || suspendedRef.current) return;
      // A zoomed flamegraph takes this Escape to zoom out; the next one closes.
      if ((event.target as Element | null)?.closest?.("[data-owns-escape]")) return;
      event.preventDefault();
      setOpen(false);
    };
    // Contest lockdown consumes Escape before the dialog's document listener.
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      releaseEscape();
    };
  }, [open, suspended, Boolean(state.board)]);
  const board = state.board;
  if (!board) return null;
  return (
    <>
      <Button
        label="Team"
        size="sm"
        variant="secondary"
        isDisabled={suspended}
        onClick={() => setOpen(true)}
      />
      {open && !suspended && (
        <AccessDialog
          open
          onClose={() => setOpen(false)}
          title={board.team.name}
          // A view, not a prompt: the roster, the result, the standings and a
          // flamegraph do not fit a centred box, and a team reads them together.
          width="calc(100vw - var(--spacing-6))"
          height="calc(100dvh - var(--spacing-6))"
          labelId="team-workspace-dialog"
          shouldRestoreFocus={shouldRestoreFocus}
        >
          <VStack gap={4}>
            {state.status === "error" && (
              <Text role="status" type="supporting">
                Reconnecting. Showing the last confirmed state.
              </Text>
            )}
            <TabList
              value={section}
              onChange={(value) => setSection(value as Section)}
              size="sm"
              layout="fill"
              hasDivider
              aria-label="Team sections"
            >
              {SECTIONS.map(({ value, label }) => (
                <Tab key={value} value={value} label={label} />
              ))}
            </TabList>
            {/* The panel is the tab list's next stop. A tab list gives one
                tabbable tab, so without this Tab from the selected tab leaves
                the dialog entirely on a section whose content has no controls
                of its own -- Integration being exactly that.
                A table that comes first moves up by the dialog's top padding,
                to touch its edge. Here the tabs are above it, so there is none. */}
            <div
              role="tabpanel"
              tabIndex={0}
              aria-label={SECTIONS.find((item) => item.value === section)?.label}
              style={
                { outlineOffset: 2, "--container-padding-block-start": "0px" } as CSSProperties
              }
            >
              {section === "progress" ? (
                <VStack gap={4}>
                  <Roster board={board} />
                  <TeamVotePanel
                    state={state}
                    onApprove={onApprove}
                    onWithdraw={onWithdraw}
                    suspended={suspended}
                    onResults={() => setSection("integration")}
                  />
                </VStack>
              ) : (
                <TeamResultsView contestUid={contestUid} board={board} section={section} />
              )}
            </div>
          </VStack>
        </AccessDialog>
      )}
    </>
  );
}
