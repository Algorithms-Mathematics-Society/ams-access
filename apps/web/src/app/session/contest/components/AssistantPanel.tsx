import { memo, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Code } from "@astryxdesign/core/Code";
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
import { splitAnswer, splitInline } from "@/lib/assistant-answer";
import { acquireOrdinaryEscape } from "../escape-ownership";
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
  /** Percent of the contest body. */
  width: number;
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

function ContestAssistantPanel({ contestUid, onClose, width }: AssistantPanelProps) {
  const [messages, setMessages] = useState<DocsMessage[]>([]);
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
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
      width={`${width}%`}
      {...NO_CLIPBOARD}
      style={{
        flexShrink: 0,
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        borderRight: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-body)",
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
        <Answer
          text={
            message.text ??
            (message.outcome === "error"
              ? "The assistant could not answer this question."
              : "No answer.")
          }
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

/** Code in an answer is set as code, not as another sentence.
 *
 *  Nothing here is interpreted beyond the two constructs that carry code; the
 *  answer is text the candidate reads, never markup the panel executes.
 */
function Answer({ text }: { text: string }) {
  return (
    <VStack gap={2} style={{ minWidth: 0 }}>
      {splitAnswer(text).map((segment, index) =>
        segment.kind === "code" ? (
          <CodeBlock
            key={index}
            code={segment.value}
            language={segment.language}
            isWrapped
            hasCopyButton={false}
            width="100%"
            size="sm"
            container="section"
          />
        ) : (
          <Text key={index} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {splitInline(segment.value).map((part, inner) =>
              part.code ? <Code key={inner}>{part.value}</Code> : part.value
            )}
          </Text>
        )
      )}
    </VStack>
  );
}
