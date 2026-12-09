/**
 * The judging facts of a competitive-programming problem, shown under the
 * statement: how input reaches the program, per-language time limits, the
 * interactive protocol reminder and, for IOI problems, the subtask table.
 *
 * Everything here comes from the verified Polygon package, so what the
 * candidate reads is exactly what the judge enforces.
 */

import type { Question } from "./questions";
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

function seconds(ms: number): string {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(2).replace(/0+$/, "")} s`;
}

function testRange(tests: number[] | number): string {
  if (typeof tests === "number") return `${tests} tests`;
  if (tests.length === 0) return "none";
  const sorted = [...tests].sort((a, b) => a - b);
  const contiguous = sorted.every((t, i) => i === 0 || t === sorted[i - 1] + 1);
  if (contiguous && sorted.length > 1) return `${sorted[0]} to ${sorted[sorted.length - 1]}`;
  return sorted.length === 1 ? `${sorted[0]}` : `${sorted.length} tests`;
}

export function CpDetails({ question }: { question: Question }) {
  const cp = question.cp;
  if (!cp) return null;

  const stdin = !cp.input_file || cp.input_file === "stdin";
  const stdout = !cp.output_file || cp.output_file === "stdout";
  const limitsDiffer = cp.languages.some((l) => l.time_limit_ms !== cp.time_limit_ms);
  const subtasks = cp.subtasks ?? [];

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

      {limitsDiffer && cp.languages.length > 0 && (
        <VStack gap={2}>
          <Text weight="medium">Time limit by language</Text>
          <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
            <tbody>
              {cp.languages.map((l) => (
                <tr key={l.id}>
                  <td style={cellStyle}>{l.name}</td>
                  <td style={cellStyle}>{seconds(l.time_limit_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </VStack>
      )}

      {subtasks.length > 0 && (
        <VStack gap={2}>
          <Text weight="medium">
            Subtasks{cp.max_score ? ` (${cp.max_score} points in total)` : ""}
          </Text>
          <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
            <thead>
              <tr>
                <th style={cellStyle}>Subtask</th>
                <th style={cellStyle}>Points</th>
                <th style={cellStyle}>Tests</th>
              </tr>
            </thead>
            <tbody>
              {subtasks.map((s, i) => (
                <tr key={s.name || i}>
                  <td style={cellStyle}>{s.name || i + 1}</td>
                  <td style={cellStyle}>{s.points ?? "-"}</td>
                  <td style={cellStyle}>{testRange(s.tests)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Text type="supporting">
            A subtask scores only when every one of its tests passes. Your best submission counts
            for each problem.
          </Text>
        </VStack>
      )}
    </VStack>
  );
}
