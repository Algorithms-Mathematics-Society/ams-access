"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Play, Trash2 } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Spinner } from "@astryxdesign/core/Spinner";

import { AccessDialog } from "@/components/AccessDialog";
import { type CustomCase, MAX_CUSTOM_CASES, canRun, hasContent, newCase } from "../custom-cases";

/**
 * The candidate's own test cases for the active problem.
 *
 * Expected output is a second, optional box rather than a required one. Most
 * of the time someone running their own input wants to see what it prints,
 * not to assert an answer they would have to work out by hand first; making
 * it mandatory would turn a debugging aid into homework. When it is filled
 * in, the case goes through the problem's own checker, so whitespace and
 * float tolerance match a real submission rather than a string compare.
 */
export function CustomCasesPanel({
  cases,
  onChange,
  onRun,
  isRunning,
  readOnly,
  suspended = false,
  runDisabledReason,
  interactive = false,
}: {
  cases: CustomCase[];
  onChange: (next: (previous: CustomCase[]) => CustomCase[]) => void;
  onRun: () => void;
  isRunning: boolean;
  readOnly: boolean;
  /** A screen that has to be seen lies over the room: no question over it. */
  suspended?: boolean;
  runDisabledReason: string | null;
  /** An interactive problem: the input goes to the judge's interactor. */
  interactive?: boolean;
}) {
  const full = cases.length >= MAX_CUSTOM_CASES;
  const runnable = canRun(cases) && !isRunning && !readOnly && !runDisabledReason;

  const update = (id: string, patch: Partial<CustomCase>) =>
    onChange((previous) => previous.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const remove = (id: string) => onChange((previous) => previous.filter((c) => c.id !== id));
  // The case the candidate is asked about before it is removed. Anything that
  // closes the question ends it, so that it never comes back by itself.
  const [asked, setAsked] = useState<string | null>(null);
  const askedIndex = cases.findIndex((c) => c.id === asked);
  const asking = askedIndex >= 0 && !readOnly && !suspended;
  useEffect(() => {
    if (!asking) setAsked(null);
  }, [asking]);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldRestoreFocus = useCallback(() => !suspendedRef.current, []);

  return (
    <VStack
      gap={3}
      padding={4}
      style={{ borderBottom: "var(--border-width) solid var(--color-border)" }}
    >
      <HStack gap={3} align="center" justify="between" wrap="wrap">
        <HStack gap={2} align="center" wrap="wrap">
          <Button
            label="Add case"
            variant="secondary"
            size="sm"
            icon={<Plus size={14} aria-hidden="true" />}
            isDisabled={readOnly || full}
            onClick={() => onChange((previous) => [...previous, newCase()])}
            {...{ title: full ? `At most ${MAX_CUSTOM_CASES} cases` : "Add a case" }}
          />
          <Button
            label="Run custom"
            variant="secondary"
            size="sm"
            icon={isRunning ? <Spinner size="sm" /> : <Play size={14} aria-hidden="true" />}
            isDisabled={!runnable}
            onClick={onRun}
            {...{
              title:
                runDisabledReason ??
                (canRun(cases)
                  ? "Run your code against these cases only"
                  : "Add a case with some input first"),
            }}
          />
        </HStack>
      </HStack>

      {interactive && (
        <Text type="supporting" color="secondary">
          This problem is interactive. A case&rsquo;s input is given to the judge&rsquo;s
          interactor, in the format the interactor reads (often the hidden answer), not typed into
          your program.
        </Text>
      )}

      {cases.length === 0 ? (
        <Text type="supporting" color="secondary">
          Add a case to get started.
        </Text>
      ) : (
        <VStack gap={3}>
          {cases.map((testCase, index) => (
            <VStack
              key={testCase.id}
              gap={2}
              padding={3}
              style={{
                border: "var(--border-width) solid var(--color-border)",
                borderRadius: "var(--radius-element)",
              }}
            >
              <HStack gap={2} align="center" justify="between">
                <Text type="supporting" weight="medium">
                  Case {index + 1}
                </Text>
                <IconButton
                  label={`Remove case ${index + 1}`}
                  variant="secondary"
                  size="sm"
                  isDisabled={readOnly}
                  icon={<Trash2 size={14} aria-hidden="true" />}
                  onClick={() =>
                    hasContent(testCase) ? setAsked(testCase.id) : remove(testCase.id)
                  }
                />
              </HStack>

              <label htmlFor={`${testCase.id}-input`}>
                <Text type="supporting" color="secondary">
                  Input
                </Text>
              </label>
              <textarea
                id={`${testCase.id}-input`}
                value={testCase.input}
                disabled={readOnly}
                rows={3}
                spellCheck={false}
                onChange={(event) => update(testCase.id, { input: event.target.value })}
                style={BOX}
              />

              <HStack gap={2} align="center">
                <input
                  id={`${testCase.id}-judge`}
                  type="checkbox"
                  disabled={readOnly}
                  checked={testCase.expected !== null}
                  onChange={(event) =>
                    update(testCase.id, { expected: event.target.checked ? "" : null })
                  }
                />
                <label htmlFor={`${testCase.id}-judge`}>
                  <Text type="supporting" color="secondary">
                    Check against expected output
                  </Text>
                </label>
              </HStack>

              {testCase.expected !== null && (
                <textarea
                  aria-label={`Expected output for case ${index + 1}`}
                  value={testCase.expected}
                  disabled={readOnly}
                  rows={3}
                  spellCheck={false}
                  onChange={(event) => update(testCase.id, { expected: event.target.value })}
                  style={BOX}
                />
              )}
            </VStack>
          ))}
        </VStack>
      )}
      {!suspended && (
        <AccessDialog
          open={asking}
          onClose={() => setAsked(null)}
          title={`Remove case ${askedIndex + 1}?`}
          subtitle="What is typed in it is deleted and cannot be brought back."
          width="min(100%, calc(var(--spacing-10) * 12))"
          labelId="remove-case-dialog"
          shouldRestoreFocus={shouldRestoreFocus}
        >
          <HStack gap={2} justify="end">
            <Button label="Cancel" onClick={() => setAsked(null)} />
            <Button
              label="Remove case"
              variant="destructive"
              onClick={() => {
                if (asked) remove(asked);
                setAsked(null);
              }}
            />
          </HStack>
        </AccessDialog>
      )}
    </VStack>
  );
}

const BOX: React.CSSProperties = {
  width: "100%",
  minHeight: "calc(var(--spacing-10) * 1.5)",
  padding: "var(--spacing-2)",
  border: "var(--border-width) solid var(--color-border)",
  borderRadius: "var(--radius-element)",
  background: "var(--color-background-body)",
  color: "var(--color-text-primary)",
  fontFamily: "var(--font-family-code)",
  fontSize: "var(--font-size-sm)",
  // Native resize grips can render a white corner in the desktop webview.
  // Keep these compact fields fixed; longer input remains scrollable.
  resize: "none",
};
