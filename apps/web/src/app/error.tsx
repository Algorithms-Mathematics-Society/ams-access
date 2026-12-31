"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@astryxdesign/core/Button";
import { exitToHome } from "@/lib/exit-to-home";
import { crashReport } from "@/lib/crash-report";
import { CLIENT_VERSION } from "@/lib/client-version";
import { stuckScreenStyle } from "./not-found";

// Any screen that throws lands here, possibly mid-setup with the window
// still locked down, so the way out restores settings on the way home.
//
// It also shows what threw. The installed app bundles its own UI and has no
// developer tools, console or crash log, so until this screen said it, a
// candidate's crash was unknowable: "Something went wrong" was the whole of
// the evidence. An invigilator can now read the detail down a phone line.
//
// The colours have a fallback because this screen can also show without the
// theme. The system colours always go together.
export default function AppError({ error, reset }: { error: Error; reset: () => void }) {
  const router = useRouter();
  const [copied, setCopied] = useState(false);
  const report = crashReport(error, {
    version: CLIENT_VERSION,
    path: typeof window === "undefined" ? undefined : window.location.pathname,
    at: new Date(),
  });
  useEffect(() => console.error("[app-error]", error), [error]);
  return (
    <main style={stuckScreenStyle}>
      <h1 style={{ fontSize: "var(--font-size-xl, 1.25rem)", margin: "auto 0 0" }}>
        Something went wrong
      </h1>
      <p style={{ margin: 0, color: "var(--text-soft, CanvasText)" }}>
        Try again, or go back home. Going home puts your settings back first.
      </p>
      <pre
        aria-label="Error detail"
        style={{
          margin: 0,
          flexShrink: 0,
          maxWidth: "min(680px, 90vw)",
          maxHeight: "30vh",
          overflow: "auto",
          padding: "var(--spacing-3, 0.75rem)",
          textAlign: "left",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontSize: "var(--font-size-sm, 0.75rem)",
          lineHeight: 1.5,
          color: "var(--text-soft, CanvasText)",
          background: "var(--surface-1, Canvas)",
          border: "1px solid var(--color-border, GrayText)",
          borderRadius: "var(--radius-container, 0.5rem)",
          userSelect: "text",
        }}
      >
        {report}
      </pre>
      <Button label="Try again" variant="primary" onClick={reset} />
      <Button
        label={copied ? "Copied" : "Copy details"}
        variant="secondary"
        onClick={() => {
          // Clipboard access can be refused; the text is on screen either way.
          void navigator.clipboard?.writeText(report).then(
            () => setCopied(true),
            () => setCopied(false)
          );
        }}
      />
      <Button
        label="Back to Home"
        variant="secondary"
        onClick={() => void exitToHome(router)}
        style={{ marginBottom: "auto" }}
      />
    </main>
  );
}
