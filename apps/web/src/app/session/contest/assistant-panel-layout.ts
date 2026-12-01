export type AssistantPanelLayout = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type AssistantPanelBounds = { width: number; height: number };

export const ASSISTANT_PANEL_LAYOUT_KEY = "ams_contest_assistant_layout";
export const ASSISTANT_PANEL_LAYOUT_RESET_EVENT = "ams:assistant-panel-layout-reset";

export function defaultAssistantPanelLayout(bounds: AssistantPanelBounds): AssistantPanelLayout {
  const width = Math.max(0, Math.min(560, bounds.width * 0.42));
  const height = Math.max(0, Math.min(720, bounds.height * 0.88));
  return clampAssistantPanelLayout(
    { left: bounds.width - width - 16, top: 16, width, height },
    bounds
  );
}

export function clampAssistantPanelLayout(
  layout: AssistantPanelLayout,
  bounds: AssistantPanelBounds
): AssistantPanelLayout {
  const width = Math.min(bounds.width, Math.max(Math.min(320, bounds.width), layout.width));
  const height = Math.min(bounds.height, Math.max(Math.min(320, bounds.height), layout.height));
  return {
    left: Math.max(0, Math.min(bounds.width - width, layout.left)),
    top: Math.max(0, Math.min(bounds.height - height, layout.top)),
    width,
    height,
  };
}

export function resizeAssistantPanelLayout(
  preferred: AssistantPanelLayout,
  displayed: AssistantPanelLayout,
  delta: { x: number; y: number },
  bounds: AssistantPanelBounds
): AssistantPanelLayout {
  const resized = clampAssistantPanelLayout(
    {
      ...displayed,
      width: displayed.width + delta.x,
      height: displayed.height + delta.y,
    },
    bounds
  );
  return {
    ...resized,
    width: delta.x === 0 ? preferred.width : resized.width,
    height: delta.y === 0 ? preferred.height : resized.height,
  };
}

export function readAssistantPanelLayout(
  raw: string | null,
  bounds: AssistantPanelBounds
): AssistantPanelLayout {
  if (raw) {
    try {
      const value = JSON.parse(raw) as Partial<AssistantPanelLayout>;
      if (
        Number.isFinite(value.left) &&
        Number.isFinite(value.top) &&
        Number.isFinite(value.width) &&
        Number.isFinite(value.height)
      ) {
        const limit = 100_000;
        return {
          left: Math.max(-limit, Math.min(limit, value.left as number)),
          top: Math.max(-limit, Math.min(limit, value.top as number)),
          width: Math.max(0, Math.min(limit, value.width as number)),
          height: Math.max(0, Math.min(limit, value.height as number)),
        };
      }
    } catch {
      // An invalid saved layout must not keep the assistant from opening.
    }
  }
  return defaultAssistantPanelLayout(bounds);
}
