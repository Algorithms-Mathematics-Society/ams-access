import { AudioLines, CircleHelp, Mic, MicOff, RefreshCw, UserRoundX } from "lucide-react";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";

const GREEN = "var(--color-text-green)";
const RED = "var(--color-text-red)";
const YELLOW = "var(--color-text-yellow)";
const QUIET = "var(--color-text-secondary)";

/** Icon + color per voiceMemberRows status; the words stay in the tooltip and label. */
export function voiceStatusLook(status: string) {
  if (status === "muted") return { Icon: MicOff, color: RED };
  if (status === "speaking") return { Icon: AudioLines, color: GREEN };
  if (status === "in voice") return { Icon: Mic, color: GREEN };
  if (status.endsWith("…")) return { Icon: RefreshCw, color: YELLOW };
  if (status.includes("unavailable")) return { Icon: CircleHelp, color: YELLOW };
  if (status === "join voice to see") return { Icon: CircleHelp, color: QUIET };
  return { Icon: UserRoundX, color: QUIET };
}

export function VoiceMemberStatus({ name, status }: { name: string; status: string }) {
  const { Icon, color } = voiceStatusLook(status);
  return (
    <Tooltip content={status} focusTrigger="always">
      <Text as="span" role="img" aria-label={`${name}: ${status}`} style={{ color }}>
        <Icon size={14} aria-hidden="true" />
      </Text>
    </Tooltip>
  );
}
