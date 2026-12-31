import type { CSSProperties, ReactNode } from "react";
import { LegalBackLink } from "./legal-back-link";

type LegalSection = {
  title: string;
  body: ReactNode;
};

type LegalPageProps = {
  eyebrow: string;
  title: string;
  description: string;
  effectiveDate: string;
  sections: LegalSection[];
};

const pageStyle: CSSProperties = {
  width: "min(960px, calc(100% - var(--spacing-10)))",
  margin: "0 auto",
  padding: "var(--spacing-12) 0",
};

const COPY: CSSProperties = { fontSize: "var(--font-size-base)", lineHeight: 1.7 };
const BORDER = "var(--border-width) solid var(--color-border)";

function slugifySectionTitle(title: string) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function LegalPage({
  eyebrow,
  title,
  description,
  effectiveDate,
  sections,
}: LegalPageProps) {
  return (
    <main
      className="legal-shell"
      // The body does not scroll, so this has to, and the keyboard scrolls what has the focus.
      tabIndex={0}
      style={{
        height: "100vh",
        overflowY: "auto",
        background: "var(--color-background-body)",
        color: "var(--color-text-primary)",
        fontFamily: "var(--font-sans)",
        transition: "background 260ms var(--ease-cinematic), color 260ms var(--ease-cinematic)",
      }}
    >
      <div style={pageStyle}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--spacing-4)",
            marginBottom: "var(--spacing-6)",
          }}
        >
          <LegalBackLink
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "var(--spacing-2)",
              color: "var(--color-text-accent)",
              fontSize: "var(--font-size-sm)",
              textDecoration: "none",
            }}
          >
            <span aria-hidden="true">{"<"}</span>
            Back to Access
          </LegalBackLink>
        </div>

        <article
          style={{
            border: BORDER,
            background: "var(--color-background-card)",
            borderRadius: "var(--radius-container)",
            boxShadow: "var(--shadow-high)",
          }}
        >
          <header
            style={{
              padding: "var(--spacing-9)",
              borderBottom: BORDER,
            }}
          >
            <p
              style={{
                color: "var(--color-text-accent)",
                fontFamily: "var(--font-mono)",
                fontSize: "var(--font-size-sm)",
                letterSpacing: "0.16em",
                textTransform: "uppercase",
                marginBottom: "var(--spacing-3)",
              }}
            >
              {eyebrow}
            </p>
            <h1
              style={{
                fontSize: "var(--font-size-4xl)",
                lineHeight: 1.05,
                fontWeight: 600,
                letterSpacing: "0",
                marginBottom: "var(--spacing-4)",
              }}
            >
              {title}
            </h1>
            <p style={{ ...COPY, color: "var(--color-text-secondary)", maxWidth: "760px" }}>
              {description}
            </p>
            <p
              style={{
                marginTop: "var(--spacing-6)",
                color: "var(--color-text-secondary)",
                fontFamily: "var(--font-mono)",
                fontSize: "var(--font-size-sm)",
              }}
            >
              Effective date: {effectiveDate}
            </p>
          </header>

          <div style={{ padding: "var(--spacing-2) var(--spacing-9) var(--spacing-9)" }}>
            {sections.map((section, index) => {
              const sectionId = slugifySectionTitle(section.title);

              return (
                <section
                  id={sectionId}
                  key={section.title}
                  style={{
                    paddingTop: "var(--spacing-7)",
                    marginTop: index === 0 ? 0 : "var(--spacing-1)",
                    borderTop: index === 0 ? "none" : BORDER,
                    scrollMarginTop: "var(--spacing-6)",
                  }}
                >
                  <h2
                    style={{
                      fontSize: "var(--font-size-lg)",
                      fontWeight: 600,
                      letterSpacing: "0",
                      marginBottom: "var(--spacing-2)",
                    }}
                  >
                    {section.title}
                  </h2>
                  <div className="legal-copy" style={COPY}>
                    {section.body}
                  </div>
                </section>
              );
            })}
          </div>
        </article>
      </div>
    </main>
  );
}

export function P({ children }: { children: ReactNode }) {
  return <p style={{ marginBottom: "var(--spacing-3)" }}>{children}</p>;
}

export function LegalList({ items }: { items: ReactNode[] }) {
  return (
    <ul
      style={{
        listStyle: "disc",
        paddingLeft: "var(--spacing-5)",
        margin: "var(--spacing-2) 0 var(--spacing-3)",
      }}
    >
      {items.map((item, index) => (
        <li key={index} style={{ marginBottom: "var(--spacing-2)" }}>
          {item}
        </li>
      ))}
    </ul>
  );
}
