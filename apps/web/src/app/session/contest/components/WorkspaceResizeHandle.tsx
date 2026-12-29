import { observeWorkspaceGeometry } from "../workspace-geometry-observer";
import { useCallback, useEffect, useRef, useState } from "react";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";

/**
 * Keep persisted proportions responsive while Astryx owns pointer/keyboard drag.
 *
 * `value` is what the student chose, and only a drag or a key changes it. When the page
 * has no room for it, the output panel is shown smaller by `--contest-output-limit`, and
 * is back at the chosen height as soon as there is room again.
 */
export function WorkspaceResizeHandle({
  direction,
  value,
  min,
  max,
  onChange,
  label,
  className,
  containerSelector,
  reversed = false,
  onCollapse,
}: {
  direction: "horizontal" | "vertical";
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  label: string;
  className?: string;
  containerSelector: string;
  reversed?: boolean;
  onCollapse?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [{ extent, outputFloor, outputCeiling }, setGeometry] = useState({
    extent: 1000,
    outputFloor: 0,
    outputCeiling: Infinity,
  });
  const callbackRef = useRef(onChange);
  callbackRef.current = onChange;
  useEffect(() => {
    const container = ref.current?.closest(containerSelector);
    if (!container) return;
    const measure = () => {
      const rect = container.getBoundingClientRect();
      const next = direction === "horizontal" ? rect.width : rect.height;
      const editor = container.querySelector('[aria-label="Code editor"]');
      const code = container.querySelector(".cm-editor");
      // Reserve three spacing-10 units of code, in addition to the editor's
      // measured toolbars and notices. Output can never consume that space.
      // The room's notices are left out: the output would move each time one
      // comes or goes.
      const minimumCode =
        parseFloat(getComputedStyle(container).getPropertyValue("--spacing-10")) * 3 || 120;
      const passing = editor?.querySelector("[data-room-notices]");
      const chrome =
        editor && code
          ? Math.max(
              0,
              editor.getBoundingClientRect().height -
                code.getBoundingClientRect().height -
                (passing?.getBoundingClientRect().height ?? 0)
            )
          : 0;
      const output = container.querySelector(".contest-terminal-panel");
      const floor =
        direction === "vertical" && output
          ? parseFloat(getComputedStyle(output).minHeight) || 0
          : 0;
      const ceiling =
        direction === "vertical" && code
          ? Math.max(
              minimumCode,
              next - chrome - minimumCode - (ref.current?.getBoundingClientRect().height ?? 0)
            )
          : Infinity;
      if (next > 0)
        setGeometry((previous) =>
          previous.extent === next &&
          previous.outputFloor === floor &&
          (previous.outputCeiling === ceiling || Math.abs(previous.outputCeiling - ceiling) < 0.5)
            ? previous
            : { extent: next, outputFloor: floor, outputCeiling: ceiling }
        );
    };
    // Toolbar/banner sizes are observed directly; text edits do not trigger
    // synchronous measurements, and replaced editors are explicitly released.
    return observeWorkspaceGeometry(container, measure);
  }, [containerSelector, direction]);
  useEffect(() => {
    const page = ref.current?.closest("[data-contest-page]");
    return () => {
      page?.removeAttribute("data-resizing");
    };
  }, []);
  const effectiveMax = Math.min(max, (outputCeiling / extent) * 100);
  const effectiveMin = Math.min(Math.max(min, (outputFloor / extent) * 100), effectiveMax);
  const bounded = Math.min(effectiveMax, Math.max(effectiveMin, value));
  const shownRef = useRef(bounded);
  shownRef.current = bounded;
  const changed = useCallback(
    (pixels: number) => {
      // Collapse keeps the last expanded height for the header toggle to restore.
      if (pixels === 0 && onCollapse) return;
      const next = Math.min(effectiveMax, Math.max(effectiveMin, (pixels / extent) * 100));
      // Only what moves the panel is a choice. Astryx also reports a size that it was
      // given to follow the page, and a key or a drag against the limit.
      if (Math.abs(next - shownRef.current) < 0.01) return;
      shownRef.current = next;
      callbackRef.current(next);
    },
    [extent, effectiveMin, effectiveMax, onCollapse]
  );
  const region = useResizable({
    defaultSize: 300,
    minSizePx: (extent * effectiveMin) / 100,
    maxSizePx: (extent * effectiveMax) / 100,
    onSizeChange: changed,
    collapsible: Boolean(onCollapse),
    collapsedSize: (extent * effectiveMin) / 100,
    onCollapseChange: (collapsed) => {
      if (collapsed) onCollapse?.();
    },
  });
  useEffect(() => {
    const pixels = (extent * bounded) / 100;
    if (Math.abs(region.size - pixels) > 0.5) region.resize(pixels);
  }, [bounded, extent, region.size, region.resize]);
  useEffect(() => {
    if (direction !== "vertical") return;
    const container = ref.current?.closest<HTMLElement>(containerSelector);
    container?.style.setProperty("--contest-output-limit", `${effectiveMax}%`);
  }, [containerSelector, direction, effectiveMax]);
  return (
    <ResizeHandle
      ref={ref}
      className={className}
      direction={direction}
      resizable={{
        ...region.props,
        _onResizeStart: () => {
          ref.current?.closest("[data-contest-page]")?.setAttribute("data-resizing", "true");
          region.props._onResizeStart();
        },
        _onResizeEnd: () => {
          ref.current?.closest("[data-contest-page]")?.removeAttribute("data-resizing");
          region.props._onResizeEnd();
        },
      }}
      isReversed={reversed}
      label={label}
      aria-valuetext={`${Math.round(bounded)} percent`}
      hasDivider
      pillPlacement="center"
    />
  );
}
