"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { framesUnder, type FlameFrame, type FlameProfile } from "@/lib/flamegraph";
import { cardLeft, fitLabel, frameBox, MIN_FRAME_PX, MIN_TARGET_PX } from "@/lib/flame-layout";
import { useElementWidth } from "@/lib/use-element-width";
import { acquireOrdinaryEscape } from "../escape-ownership";
import { partFill, partInk, partLabel } from "@/lib/team-benchmarks";

/** Row height in SVG units, which are CSS pixels here. */
const ROW = 20;
const GAP = 1;

function share(value: number, total: number) {
  const percent = (value / total) * 100;
  return `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}
/** Width of one monospace character as the browser actually renders it. */
function charWidth(el: Element) {
  const style = getComputedStyle(el);
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return 7;
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return context.measureText("0").width || 7;
}

export function Flamegraph({ profile, title }: { profile: FlameProfile; title: string }) {
  const [rootId, setRootId] = useState(0);
  const [hover, setHover] = useState<{ frame: FlameFrame; center: number; y: number } | null>(null);
  const [charPx, setCharPx] = useState(7);
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const refocus = useRef<number | null>(null);
  const width = useElementWidth(box);
  useEffect(() => {
    setRootId(0);
    setHover(null);
  }, [profile]);
  useEffect(() => {
    if (svg.current && width) setCharPx(charWidth(svg.current));
  }, [width]);
  // Resetting unmounts the Reset button, so focus goes back to the frame that
  // was zoomed rather than to the top of the page.
  useEffect(() => {
    if (refocus.current === null) return;
    box.current?.querySelector<SVGGElement>(`[data-frame="${refocus.current}"]`)?.focus();
    refocus.current = null;
  }, [rootId]);
  // The contest page swallows Escape on window in the capture phase and the
  // native hook consumes it unless a control owns it, so this listens on window
  // too (as the voice popover does) and claims Escape while zoomed; the box says so with data-owns-escape, which the team dialog honours. The first
  // Escape zooms out; at full view it is left to the page.
  useEffect(() => {
    if (rootId === 0) return;
    const release = acquireOrdinaryEscape();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !(event.target instanceof Node)) return;
      if (!box.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      refocus.current = rootId;
      setHover(null);
      setRootId(0);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      release();
    };
  }, [rootId]);
  const root = profile.frames[rootId] ?? profile.frames[0];
  const visible = useMemo(() => (root ? framesUnder(profile, root) : []), [profile, root]);
  const rows = useMemo(
    () => (visible.length ? Math.max(...visible.map((f) => f.depth)) - (root?.depth ?? 0) + 1 : 1),
    [visible, root]
  );
  useLayoutEffect(() => {
    if (hover && card.current)
      card.current.style.left = `${cardLeft(hover.center, card.current.offsetWidth, width)}px`;
  }, [hover, width]);
  if (!root || !profile.total) return null;
  const height = rows * ROW;
  const zoomed = root.id !== 0;
  const zoomTo = (id: number) => {
    setHover(null);
    setRootId(id);
  };
  const reset = () => {
    refocus.current = rootId;
    zoomTo(0);
  };
  return (
    <VStack gap={2}>
      <HStack gap={2} align="center" wrap="wrap">
        <Text type="supporting" style={{ flex: "1 1 0", minWidth: 0, overflowWrap: "anywhere" }}>
          {zoomed ? `Zoomed to ${root.name}` : title}
        </Text>
        {zoomed && <Button label="Reset zoom" size="sm" variant="secondary" onClick={reset} />}
      </HStack>
      <div
        ref={box}
        data-owns-escape={zoomed ? "" : undefined}
        style={{ position: "relative", width: "100%" }}
        onPointerLeave={() => setHover(null)}
      >
        {width > 0 && (
          <svg
            ref={svg}
            width={width}
            height={height}
            role="group"
            aria-label={`${title}. ${visible.length} frames, widest first. Select a frame to zoom to it. Escape zooms out.`}
            style={{
              display: "block",
              fontFamily: "var(--font-family-code)",
              fontSize: "var(--font-size-sm)",
              fontWeight: "var(--font-weight-medium)",
            }}
          >
            {visible.map((frame) => {
              const { x, width: w } = frameBox(frame, root, width);
              if (w < MIN_FRAME_PX) return null;
              const y = (frame.depth - root.depth) * ROW;
              const text = fitLabel(frame.name, w, charPx);
              const interactive = w >= MIN_TARGET_PX;
              const show = () => setHover({ frame, center: x + w / 2, y: y + ROW });
              return (
                <g
                  key={frame.id}
                  data-frame={frame.id}
                  role={interactive ? "button" : undefined}
                  tabIndex={interactive ? 0 : undefined}
                  aria-label={`${frame.name}, ${share(frame.value, profile.total)}`}
                  style={{ cursor: "pointer", outlineOffset: 2 }}
                  onClick={() => zoomTo(frame.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      zoomTo(frame.id);
                    }
                  }}
                  onPointerEnter={show}
                  onFocus={show}
                  onBlur={() => setHover(null)}
                >
                  <rect
                    x={x}
                    y={y}
                    width={Math.max(w - GAP, MIN_FRAME_PX)}
                    height={ROW - GAP}
                    rx={2}
                    fill={partFill(frame.owner)}
                    stroke={
                      hover?.frame.id === frame.id
                        ? "var(--color-border-emphasized)"
                        : "transparent"
                    }
                    strokeWidth={2}
                  />
                  {text && (
                    <text
                      x={x + 4}
                      y={y + ROW / 2 + 1}
                      dominantBaseline="middle"
                      fill={partInk(frame.owner)}
                      style={{ pointerEvents: "none" }}
                    >
                      {text}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
        {hover && (
          // Astryx Tooltip anchors to a rendered trigger and cannot follow an
          // SVG frame that moves when the view zooms, so this is one small
          // positioned card, kept inside the container.
          <div
            ref={card}
            role="status"
            style={{
              position: "absolute",
              left: 0,
              top: hover.y + 4,
              width: "max-content",
              maxWidth: "100%",
              pointerEvents: "none",
              zIndex: 1,
              padding: "var(--spacing-2)",
              borderRadius: "var(--radius-element)",
              border: "var(--border-width) solid var(--color-border)",
              background: "var(--color-background-popover)",
              boxShadow: "var(--shadow-med)",
            }}
          >
            <VStack gap={0}>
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
            </VStack>
          </div>
        )}
      </div>
    </VStack>
  );
}
