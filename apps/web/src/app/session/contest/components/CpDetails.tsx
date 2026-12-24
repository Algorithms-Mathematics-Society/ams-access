/**
 * The judging facts of a competitive-programming problem, shown under the
 * statement: how input reaches the program, per-language time limits, the
 * interactive protocol reminder, how the contest scores it and, in an IOI
 * contest, the subtask table.
 *
 * Everything here comes from the verified Polygon package, so what the
 * candidate reads is exactly what the judge enforces.
 */

import type { Question } from "./questions";
import { cpLanguageLimitRows } from "../cp-question";
import { problemRule, subtaskRows, type ClassicMode } from "../classic-scoring";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";

const sectionStyle = {
  borderTop: "var(--border-width) solid var(--color-border)",
  paddingTop: "var(--spacing-5)",
} as const;

const cellStyle = {
  padding: "var(--spacing-1) var(--spacing-3)",
  borderBottom: "var(--border-width) solid var(--color-border)",
  textAlign: "left" as const,
};

// The long Scoring column must not squeeze the short ones into split words.
const headStyle = { ...cellStyle, whiteSpace: "nowrap" as const };

export function CpDetails({
  question,
  mode = null,
  confirmed = false,
  penaltyMinutes = null,
}: {
  question: Question;
  /** ICPC or IOI; null in a contest scored any other way. */
  mode?: ClassicMode | null;
  confirmed?: boolean;
  penaltyMinutes?: number | null;
}) {
  const cp = question.cp;
  if (!cp) return null;

  const stdin = !cp.input_file || cp.input_file === "stdin";
  const stdout = !cp.output_file || cp.output_file === "stdout";
  const limitRows = cpLanguageLimitRows(cp);
  // Subtasks earn points in an IOI contest only. An ICPC contest can use a
  // package that has groups, and there every test must pass.
  const subtasks = mode === "ioi" ? subtaskRows(cp, question.points) : [];

  return (
    <VStack as="section" gap={4} aria-label="Judging" style={sectionStyle}>
      <Heading level={4} accessibilityLevel={2}>
        Judging
      </Heading>

      {cp.interactive ? (
        <Text>
          This problem is <strong>interactive</strong>: your program talks to the judge while it
          runs. Flush output after every line you print (<code>fflush(stdout)</code>,{" "}
          <code>cout &lt;&lt; endl</code>, <code>System.out.flush()</code>,{" "}
          <code>print(..., flush=True)</code>), or the judge waits and you get Idleness limit
          exceeded.
        </Text>
      ) : (
        <Text>
          Read from {stdin ? "standard input" : <code>{cp.input_file}</code>} and write to{" "}
          {stdout ? "standard output" : <code>{cp.output_file}</code>}.
        </Text>
      )}

      {limitRows.length > 0 && (
        <VStack gap={2}>
          <Text weight="medium">Time limit by language</Text>
          <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
            <tbody>
              {limitRows.map((row) => (
                <tr key={row.id}>
                  <td style={cellStyle}>{row.name}</td>
                  <td style={cellStyle}>{row.limit}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </VStack>
      )}

      {subtasks.length > 0 && (
        <VStack gap={2}>
          <Text weight="medium">
            Subtasks{question.points ? ` (${question.points} points in total)` : ""}
          </Text>
          <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
            <thead>
              <tr>
                <th style={headStyle}>Subtask</th>
                <th style={headStyle}>Points</th>
                <th style={headStyle}>Tests</th>
                <th style={cellStyle}>Scoring</th>
              </tr>
            </thead>
            <tbody>
              {subtasks.map((s) => (
                <tr key={s.name}>
                  <td style={cellStyle}>{s.name}</td>
                  <td style={cellStyle}>{s.points}</td>
                  <td style={cellStyle}>{s.tests}</td>
                  <td style={cellStyle}>{s.rule}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </VStack>
      )}

      {mode && <Text>{problemRule(mode, confirmed, penaltyMinutes)}</Text>}
    </VStack>
  );
}
