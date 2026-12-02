"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { framesUnder, type FlameFrame, type FlameProfile } from "@/lib/flamegraph";
import { partFill, partInk, partLabel } from "@/lib/team-benchmarks";

const ROW = 20;
const GAP = 1;
const VIEW = 1000;
/** Below this the frame is thinner than its own border; drawing it costs DOM
 *  and shows nothing. Zooming into its parent brings it back. */
const MIN_WIDTH = 0.6;
/** Roughly the width one monospace character needs at this row height. */
const CHAR = 6.2;

function share(value: number, total: number) {
  const percent = (value / total) * 100;
  return `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}
/** The call path reads left to right; the symbol itself is what identifies a
 *  frame, and C++ symbols are long, so the tail is never what to drop. */
function label(name: string, width: number) {
  const room = Math.floor((width - 6) / CHAR);
  if (room < 3) return "";
  return name.length <= room ? name : `${name.slice(0, room - 1)}…`;
}

export function Flamegraph({ profile, title }: { profile: FlameProfile; title: string }) {
  const [rootId, setRootId] = useState(0);
  const [hover, setHover] = useState<{ frame: FlameFrame; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setRootId(0);
    setHover(null);
  }, [profile]);
  const root = profile.frames[rootId] ?? profile.frames[0];
  const visible = useMemo(() => (root ? framesUnder(profile, root) : []), [profile, root]);
  const rows = useMemo(
    () => (visible.length ? Math.max(...visible.map((f) => f.depth)) - (root?.depth ?? 0) + 1 : 1),
    [visible, root]
  );
  const point = useCallback((frame: FlameFrame, event: { clientX: number; clientY: number }) => {
    const bounds = box.current?.getBoundingClientRect();
    setHover({
      frame,
      x: event.clientX - (bounds?.left ?? 0),
      y: event.clientY - (bounds?.top ?? 0),
    });
  }, []);
  if (!root || !profile.total) return null;
  const height = rows * ROW;
  const zoomed = root.id !== 0;
  return (
    <VStack gap={2}>
      <HStack gap={2} align="center" wrap="wrap">
        <Text type="supporting" style={{ flex: "1 1 auto", minWidth: 0 }}>
          {zoomed ? label(root.name, 420) || root.name : title}
        </Text>
        {zoomed && (
          <Button
            label="Show everything"
            size="sm"
            variant="secondary"
            onClick={() => setRootId(0)}
          />
        )}
      </HStack>
      <div
        ref={box}
        style={{ position: "relative", width: "100%" }}
        onPointerLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${VIEW} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${title}. ${visible.length} frames, widest first. Select a frame to narrow to it.`}
          style={{ width: "100%", height: `${height}px`, display: "block" }}
        >
          {visible.map((frame) => {
            const width = (frame.value / root.value) * VIEW;
            if (width < MIN_WIDTH) return null;
            const x = ((frame.start - root.start) / root.value) * VIEW;
            const y = (frame.depth - root.depth) * ROW;
            const text = label(frame.name, width);
            const interactive = width >= VIEW / 100;
            return (
              <g
                key={frame.id}
                role={interactive ? "button" : undefined}
                tabIndex={interactive ? 0 : undefined}
                aria-label={`${frame.name}, ${share(frame.value, profile.total)}`}
                style={{ cursor: "pointer", outlineOffset: 2 }}
                onClick={() => setRootId(frame.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setRootId(frame.id);
                  } else if (event.key === "Escape" && zoomed) {
                    event.preventDefault();
                    setRootId(0);
                  }
                }}
                onPointerMove={(event) => point(frame, event)}
                onFocus={() => setHover({ frame, x: x + width / 2, y })}
                onBlur={() => setHover(null)}
              >
                <rect
                  x={x}
                  y={y}
                  width={Math.max(width - GAP, MIN_WIDTH)}
                  height={ROW - GAP}
                  rx={2}
                  fill={partFill(frame.owner)}
                  stroke={
                    hover?.frame.id === frame.id ? "var(--color-border-emphasized)" : "transparent"
                  }
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
                {text && (
                  <text
                    x={x + 4}
                    y={y + ROW / 2 + 1}
                    dominantBaseline="middle"
                    fill={partInk(frame.owner)}
                    style={{
                      font: "var(--font-weight-medium) 11px var(--font-family-code)",
                      pointerEvents: "none",
                    }}
                  >
                    {text}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {hover && (
          <div
            role="status"
            style={{
              position: "absolute",
              left: Math.min(Math.max(hover.x + 12, 0), (box.current?.clientWidth ?? 0) - 320),
              top: hover.y + 24,
              maxWidth: "320px",
              pointerEvents: "none",
              zIndex: 1,
              padding: "var(--spacing-2)",
              borderRadius: "var(--radius-element)",
              border: "1px solid var(--color-border)",
              background: "var(--color-background-popover)",
              boxShadow: "var(--shadow-med)",
            }}
          >
            <Text
              size="sm"
              style={{ fontFamily: "var(--font-family-code)", overflowWrap: "anywhere" }}
            >
              {hover.frame.name}
            </Text>
            <Text type="supporting">
              {share(hover.frame.value, profile.total)} of the run ·{" "}
              {hover.frame.value.toLocaleString()} samples
              {hover.frame.owner ? ` · ${partLabel(hover.frame.owner)}` : ""}
            </Text>
          </div>
        )}
      </div>
    </VStack>
  );
}
