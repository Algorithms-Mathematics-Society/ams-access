"use client";

import type { CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@astryxdesign/core/Button";
import { exitToHome } from "@/lib/exit-to-home";

// Shared with error.tsx and global-error.tsx, which can show without the theme:
// hence the system colours and the values beside the tokens. The body does not scroll,
// so this does. The first and last child bring the space that centres them: centred by
// the frame, a detail that is too tall would lose its top.
export const stuckScreenStyle: CSSProperties = {
  boxSizing: "border-box",
  height: "100vh",
  overflowY: "auto",
  background: "var(--surface-0, Canvas)",
  color: "var(--theme-text, CanvasText)",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: "var(--spacing-4, 1rem)",
  padding: "var(--spacing-6, 1.5rem)",
  textAlign: "center",
  fontFamily: "var(--font-sans, system-ui, sans-serif)",
};

export default function NotFound() {
  const router = useRouter();
  return (
    <main style={stuckScreenStyle}>
      <h1 style={{ fontSize: "var(--font-size-xl)", margin: "auto 0 0" }}>Page not found</h1>
      <p style={{ margin: 0, color: "var(--text-soft)" }}>
        This screen does not exist. Going home puts your settings back first.
      </p>
      <Button
        label="Back to Home"
        variant="primary"
        onClick={() => void exitToHome(router)}
        style={{ marginBottom: "auto" }}
      />
    </main>
  );
}
