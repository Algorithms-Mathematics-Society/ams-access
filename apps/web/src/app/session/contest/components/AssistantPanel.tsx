import { memo, useEffect, useRef, useState } from "react";
import { Grip, Move, X } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import {
  askDocsAssistant,
  listDocsMessages,
  ProctorApiError,
  type DocsMessage,
} from "../../../../lib/proctor-api";
import { assistantMarkdownToHtml } from "./assistant-markdown";
import { acquireOrdinaryEscape } from "../escape-ownership";
import {
  ASSISTANT_PANEL_LAYOUT_KEY,
  ASSISTANT_PANEL_LAYOUT_RESET_EVENT,
  clampAssistantPanelLayout,
  defaultAssistantPanelLayout,
  readAssistantPanelLayout,
  resizeAssistantPanelLayout,
  type AssistantPanelLayout,
} from "../assistant-panel-layout";
import {
  MAX_QUESTION_CHARS,
  MAX_QUESTION_WORDS,
  askErrorMessage,
  countWords,
  mergeDocsMessages,
} from "../docs-assistant";

// Nothing moves between the chat and the rest of the machine: no copy, cut or
// paste, no drag and drop, no context menu, in either direction.
const block = (event: { preventDefault: () => void }) => event.preventDefault();
const NO_CLIPBOARD = {
  onCopy: block,
  onCut: block,
  onPaste: block,
  onDrop: block,
  onDragOver: block,
  onDragStart: block,
  onContextMenu: block,
};

export interface AssistantPanelProps {
  contestUid: string;
  onClose: () => void;
}

/** The documentation assistant: one chat per contest on the left of the
 * workspace; scroll up for earlier questions. Answers come from ams-api,
 * which only points at documentation and never writes code. */
export const AssistantPanel = memo(function AssistantPanel(props: AssistantPanelProps) {
  // A pending request belongs to the panel instance for its own contest.
  return <ContestAssistantPanel key={props.contestUid} {...props} />;
});

// Enter adds a newline; only the modifier chord sends. navigator.platform, not
// the user agent: the desktop app sets its own user agent.
const sendShortcut = () =>
  typeof navigator !== "undefined" && /^Mac/.test(navigator.platform) ? "⌘+Enter" : "Ctrl+Enter";

function ContestAssistantPanel({ contestUid, onClose }: AssistantPanelProps) {
  const [messages, setMessages] = useState<DocsMessage[]>([]);
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [layout, setLayout] = useState<AssistantPanelLayout>({
    left: 0,
    top: 16,
    width: 600,
    height: 720,
  });
  const [layoutReady, setLayoutReady] = useState(false);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const displayLayout = clampAssistantPanelLayout(layout, bounds);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const layoutReadyRef = useRef(false);
  layoutReadyRef.current = layoutReady;
  const interaction = useRef<{
    kind: "move" | "resize";
    pointerId: number;
    x: number;
    y: number;
    layout: AssistantPanelLayout;
    preferred: AssistantPanelLayout;
  } | null>(null);
  const skipHandleClick = useRef(false);
  const panel = useRef<HTMLElement | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const refocus = useRef(false);
  // The textarea is disabled while sending, which drops focus to <body>. Put
  // it back once it is enabled again, so the shortcut works without a click.
  useEffect(() => {
    if (sending || !refocus.current) return;
    refocus.current = false;
    input.current?.focus();
  }, [sending]);

  useEffect(() => {
    let cancelled = false;
    listDocsMessages(contestUid)
      .then((loaded) => {
        if (!cancelled && Array.isArray(loaded)) {
          // The GET snapshot can predate answers that arrived while it was in flight.
          setMessages((previous) => mergeDocsMessages(loaded, previous));
        }
      })
      .catch(() => {
        if (!cancelled)
          setLoadError("Earlier questions could not be loaded. New questions still work.");
      });
    return () => {
      cancelled = true;
    };
  }, [contestUid]);

  const words = countWords(question);
  const tooLong = words > MAX_QUESTION_WORDS || question.length > MAX_QUESTION_CHARS;

  useEffect(() => {
    const body = panel.current?.parentElement;
    if (!body) return;
    const measure = () => {
      const rect = body.getBoundingClientRect();
      const bounds = { width: rect.width, height: rect.height };
      setBounds((current) =>
        current.width === bounds.width && current.height === bounds.height ? current : bounds
      );
      if (!layoutReady) {
        let saved: string | null = null;
        try {
          saved = localStorage.getItem(ASSISTANT_PANEL_LAYOUT_KEY);
        } catch {
          // The contest remains usable when layout preferences cannot be read.
        }
        const next = readAssistantPanelLayout(saved, bounds);
        layoutRef.current = next;
        setLayout(next);
        setLayoutReady(true);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [layoutReady]);

  useEffect(() => {
    if (!layoutReady) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(ASSISTANT_PANEL_LAYOUT_KEY, JSON.stringify(layout));
      } catch {
        // Layout is a convenience; storage failure must not block chat.
      }
    }, 200);
    return () => window.clearTimeout(timer);
  }, [layout, layoutReady]);

  useEffect(() => {
    const reset = () => {
      const body = panel.current?.parentElement;
      if (!body) return;
      interaction.current = null;
      skipHandleClick.current = false;
      const rect = body.getBoundingClientRect();
      const next = defaultAssistantPanelLayout({ width: rect.width, height: rect.height });
      layoutRef.current = next;
      setLayout(next);
      try {
        localStorage.setItem(ASSISTANT_PANEL_LAYOUT_KEY, JSON.stringify(next));
      } catch {
        // Resetting the workspace still works if storage is unavailable.
      }
    };
    window.addEventListener(ASSISTANT_PANEL_LAYOUT_RESET_EVENT, reset);
    return () => window.removeEventListener(ASSISTANT_PANEL_LAYOUT_RESET_EVENT, reset);
  }, []);

  useEffect(
    () => () => {
      if (!layoutReadyRef.current) return;
      try {
        localStorage.setItem(ASSISTANT_PANEL_LAYOUT_KEY, JSON.stringify(layoutRef.current));
      } catch {
        // Closing the panel must not fail if layout storage is unavailable.
      }
    },
    []
  );

  function beginInteraction(kind: "move" | "resize", event: React.PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    skipHandleClick.current = true;
    interaction.current = {
      kind,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      layout:
        kind === "move"
          ? { ...layout, left: displayLayout.left, top: displayLayout.top }
          : displayLayout,
      preferred: layout,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function updateInteraction(event: React.PointerEvent<HTMLButtonElement>) {
    const active = interaction.current;
    const body = panel.current?.parentElement;
    if (!active || active.pointerId !== event.pointerId || !body) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    const rect = body.getBoundingClientRect();
    const preferred =
      active.kind === "move"
        ? {
            ...clampAssistantPanelLayout(
              { ...active.layout, left: active.layout.left + dx, top: active.layout.top + dy },
              { width: rect.width, height: rect.height }
            ),
            width: active.preferred.width,
            height: active.preferred.height,
          }
        : resizeAssistantPanelLayout(
            active.preferred,
            active.layout,
            { x: dx, y: dy },
            { width: rect.width, height: rect.height }
          );
    layoutRef.current = preferred;
    setLayout(preferred);
  }

  function finishInteraction() {
    try {
      localStorage.setItem(ASSISTANT_PANEL_LAYOUT_KEY, JSON.stringify(layoutRef.current));
    } catch {
      // Layout persistence is best-effort.
    }
    interaction.current = null;
    window.setTimeout(() => {
      skipHandleClick.current = false;
    }, 0);
  }

  function adjustWithKeyboard(
    kind: "move" | "resize",
    event: React.KeyboardEvent<HTMLButtonElement>
  ) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const body = panel.current?.parentElement;
    if (!body) return;
    event.preventDefault();
    const step = event.shiftKey ? 40 : 16;
    const delta = {
      x: event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0,
      y: event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0,
    };
    const rect = body.getBoundingClientRect();
    const current = layoutRef.current;
    const preferred =
      kind === "move"
        ? {
            ...clampAssistantPanelLayout(
              { ...current, left: displayLayout.left + delta.x, top: displayLayout.top + delta.y },
              { width: rect.width, height: rect.height }
            ),
            width: current.width,
            height: current.height,
          }
        : resizeAssistantPanelLayout(current, displayLayout, delta, {
            width: rect.width,
            height: rect.height,
          });
    layoutRef.current = preferred;
    setLayout(preferred);
  }

  function nudgeFromClick(kind: "move" | "resize") {
    if (skipHandleClick.current) return;
    const body = panel.current?.parentElement;
    if (!body) return;
    const rect = body.getBoundingClientRect();
    const current = layoutRef.current;
    const preferred =
      kind === "move"
        ? {
            ...clampAssistantPanelLayout(
              { ...current, left: displayLayout.left + 16 },
              { width: rect.width, height: rect.height }
            ),
            width: current.width,
            height: current.height,
          }
        : resizeAssistantPanelLayout(
            current,
            displayLayout,
            { x: 16, y: 0 },
            {
              width: rect.width,
              height: rect.height,
            }
          );
    layoutRef.current = preferred;
    setLayout(preferred);
  }

  // Native lockdown swallows Escape at window capture; own it while focus is
  // in this panel, the way ReferencePanel does.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const releaseEscape = acquireOrdinaryEscape();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = document.activeElement;
      if (!active?.closest(".contest-assistant-panel")) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      releaseEscape();
    };
  }, []);

  // Keep the newest exchange in view; earlier ones are a scroll up.
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [messages.length, sending]);

  async function send() {
    const text = question.trim();
    if (!text || tooLong || sending) return;
    setSending(true);
    setError("");
    try {
      const answer = await askDocsAssistant(contestUid, text);
      const exchange = { ...answer, question: text, asked_at: new Date().toISOString() };
      setMessages((previous) => mergeDocsMessages(previous, [exchange]));
      setQuestion("");
    } catch (caught) {
      setError(
        askErrorMessage(
          caught instanceof ProctorApiError
            ? { status: caught.status, message: caught.message, detail: caught.detail }
            : {}
        )
      );
    } finally {
      setSending(false);
      refocus.current = true;
    }
  }

  return (
    <VStack
      as="aside"
      gap={0}
      className="contest-assistant-panel"
      aria-label="Documentation assistant"
      {...NO_CLIPBOARD}
      ref={(el: HTMLElement | null) => {
        panel.current = el;
      }}
      style={{
        position: "absolute",
        left: displayLayout.left,
        top: displayLayout.top,
        width: displayLayout.width,
        height: displayLayout.height,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        border: "var(--border-width) solid var(--color-border)",
        borderRadius: "var(--radius-container)",
        background: "var(--color-background-body)",
        boxShadow: "var(--shadow-high)",
        zIndex: 5,
      }}
    >
      <HStack
        padding={4}
        gap={2}
        align="center"
        justify="between"
        style={{ flexShrink: 0, borderBottom: "var(--border-width) solid var(--color-border)" }}
      >
        <VStack gap={1} style={{ minWidth: 0 }}>
          <Text type="label">Docs assistant</Text>
        </VStack>
        <HStack gap={1} align="center">
          <IconButton
            label="Move docs assistant"
            tooltip="Drag to move; use arrow keys to nudge"
            variant="ghost"
            size="sm"
            icon={<Move size={16} />}
            onClick={() => nudgeFromClick("move")}
            onPointerDown={(event: React.PointerEvent<HTMLButtonElement>) =>
              beginInteraction("move", event)
            }
            onPointerMove={updateInteraction}
            onPointerUp={finishInteraction}
            onPointerCancel={finishInteraction}
            onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) =>
              adjustWithKeyboard("move", event)
            }
          />
          <IconButton
            label="Resize docs assistant"
            tooltip="Drag to resize; use arrow keys to adjust"
            variant="ghost"
            size="sm"
            icon={<Grip size={16} />}
            onClick={() => nudgeFromClick("resize")}
            onPointerDown={(event: React.PointerEvent<HTMLButtonElement>) =>
              beginInteraction("resize", event)
            }
            onPointerMove={updateInteraction}
            onPointerUp={finishInteraction}
            onPointerCancel={finishInteraction}
            onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) =>
              adjustWithKeyboard("resize", event)
            }
          />
        </HStack>
        <IconButton
          label="Close docs assistant"
          tooltip="Close"
          variant="secondary"
          size="sm"
          icon={<X size={16} />}
          onClick={onClose}
        />
      </HStack>

      <div
        ref={log}
        role="log"
        aria-live="polite"
        aria-label="Chat messages"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: "var(--spacing-3)",
          userSelect: "none",
          WebkitUserSelect: "none",
        }}
      >
        <VStack gap={4}>
          {loadError && <Banner status="warning" title={loadError} />}
          {messages.length === 0 && !sending && (
            <Text type="supporting" color="secondary">
              Ask about a function, class or header, for example “What does std::lower_bound
              return?”. You can ask follow-up questions; scroll up to see earlier ones.
            </Text>
          )}
          {messages.map((message) => (
            <Exchange key={message.exchange_uid} message={message} />
          ))}
          {sending && (
            <Text type="supporting" color="secondary">
              Looking it up…
            </Text>
          )}
        </VStack>
      </div>

      <VStack
        gap={2}
        padding={3}
        style={{ flexShrink: 0, borderTop: "var(--border-width) solid var(--color-border)" }}
      >
        {error && <Banner status="error" title={error} />}
        <TextArea
          label="Question"
          placeholder="Ask about the documentation…"
          value={question}
          onChange={setQuestion}
          isDisabled={sending}
          ref={(el: HTMLTextAreaElement | null) => {
            input.current = el;
          }}
          hasSpellCheck={false}
          rows={3}
          onKeyDown={(event: React.KeyboardEvent) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <Text type="supporting" color="secondary">
          Questions and answers are logged for audit. {sendShortcut()} sends.
        </Text>
        <HStack gap={2} align="center" justify="between">
          <Text
            type="supporting"
            color={tooLong ? "inherit" : "secondary"}
            style={tooLong ? { color: "var(--color-error)" } : undefined}
            hasTabularNumbers
            aria-live="polite"
          >
            {words} / {MAX_QUESTION_WORDS} words · {question.length} / {MAX_QUESTION_CHARS}{" "}
            characters{tooLong ? " — shorten your question" : ""}
          </Text>
          <Button
            label={sending ? "Sending…" : "Send"}
            variant="primary"
            size="sm"
            isDisabled={!question.trim() || tooLong || sending}
            onClick={() => void send()}
          />
        </HStack>
      </VStack>
    </VStack>
  );
}

function Exchange({ message }: { message: DocsMessage }) {
  const answer =
    message.text ??
    (message.outcome === "error" ? "The assistant could not answer this question." : "No answer.");
  return (
    <VStack gap={2}>
      <div
        style={{
          alignSelf: "flex-end",
          maxWidth: "90%",
          padding: "var(--spacing-2) var(--spacing-3)",
          borderRadius: "var(--radius-element)",
          background: "var(--color-background-secondary, var(--color-background-muted))",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        <Text>{message.question}</Text>
      </div>
      <VStack gap={2} style={{ minWidth: 0 }}>
        <div
          className="pb-body"
          style={{ overflowWrap: "anywhere" }}
          dangerouslySetInnerHTML={{
            __html: assistantMarkdownToHtml(
              answer,
              message.reference?.url ?? null,
              Array.isArray(message.images)
                ? message.images.filter((url): url is string => typeof url === "string")
                : []
            ),
          }}
        />
        {message.reference && (
          <VStack gap={0} style={{ minWidth: 0 }}>
            <Text type="label">
              {message.reference.title} · {message.reference.source}
            </Text>
            {/* Text, not a link: the lockdown blocks external browsing. */}
            <Text type="supporting" color="secondary" style={{ overflowWrap: "anywhere" }}>
              {message.reference.url}
            </Text>
          </VStack>
        )}
        {message.example && (
          <CodeBlock
            code={message.example}
            language="cpp"
            isWrapped
            hasCopyButton={false}
            width="100%"
            size="sm"
            container="section"
          />
        )}
      </VStack>
    </VStack>
  );
}
