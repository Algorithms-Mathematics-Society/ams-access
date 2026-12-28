"use client";

import type { CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@astryxdesign/core/Button";
import { exitToHome } from "@/lib/exit-to-home";

// Shared with error.tsx and global-error.tsx, which can show without the theme:
// hence the system colours and the values beside the tokens.
export const stuckScreenStyle: CSSProperties = {
  minHeight: "100vh",
  background: "var(--surface-0, Canvas)",
  color: "var(--theme-text, CanvasText)",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "var(--spacing-4, 1rem)",
  padding: "var(--spacing-6, 1.5rem)",
  textAlign: "center",
  fontFamily: "var(--font-sans, system-ui, sans-serif)",
};

export default function NotFound() {
  const router = useRouter();
  return (
    <main style={stuckScreenStyle}>
      <h1 style={{ fontSize: "var(--font-size-xl)", margin: 0 }}>Page not found</h1>
      <p style={{ margin: 0, color: "var(--text-soft)" }}>
        This screen does not exist. Going home puts your settings back first.
      </p>
      <Button label="Back to Home" variant="primary" onClick={() => void exitToHome(router)} />
    </main>
  );
}
