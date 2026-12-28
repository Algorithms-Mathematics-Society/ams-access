import { type useRouter } from "next/navigation";
import { Button } from "@astryxdesign/core/Button";
import { exitToHome } from "@/lib/exit-to-home";

export interface ErrorScreenProps {
  error: string;
  fetchResults: () => Promise<void>;
  router: ReturnType<typeof useRouter>;
}

export function ErrorScreen({ error, fetchResults, router }: ErrorScreenProps) {
  return (
    <div
      style={{
        minHeight: "100vh",
        background: "var(--surface-0)",
        color: "var(--theme-text)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "var(--spacing-4)",
        fontFamily: "var(--font-sans)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--spacing-2)",
          animation: "slideDown var(--transition-slow) both",
        }}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"
            stroke="currentColor"
            style={{ color: "var(--theme-error-text)" }}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span style={{ fontSize: "var(--font-size-base)", color: "var(--theme-error-text)" }}>
          {error}
        </span>
      </div>
      <Button label="Retry" variant="primary" onClick={() => void fetchResults()} />
      <Button label="Back to Home" variant="secondary" onClick={() => void exitToHome(router)} />
    </div>
  );
}
