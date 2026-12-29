"use client";

import { Children, forwardRef, isValidElement } from "react";
import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from "react";
import { AlertCircle, CheckCircle, Loader2, XCircle, type LucideIcon } from "lucide-react";
import { Button as SharedButton, HStack, Text } from "@ams/shared-ui";

type ThemeName = "dark" | "light";
type Tone = "neutral" | "success" | "warning" | "danger" | "accent" | "muted";

// The effective root Theme owns these roles, including route dark locks.
const toneTokens: Record<Tone, { text: string; bg: string; border: string; icon: LucideIcon }> = {
  neutral: {
    text: "var(--color-text-secondary)", bg: "var(--color-background-muted)",
    border: "var(--color-border)", icon: AlertCircle,
  },
  success: {
    text: "var(--color-text-green)", bg: "var(--color-success-muted)",
    border: "var(--color-border-green)", icon: CheckCircle,
  },
  warning: {
    text: "var(--color-text-yellow)", bg: "var(--color-warning-muted)",
    border: "var(--color-border-yellow)", icon: AlertCircle,
  },
  danger: {
    text: "var(--color-text-red)", bg: "var(--color-error-muted)",
    border: "var(--color-border-red)", icon: XCircle,
  },
  // A check in progress is neutral; purple is reserved for focus/selection.
  accent: {
    text: "var(--color-text-secondary)", bg: "var(--color-background-muted)",
    border: "var(--color-border)", icon: Loader2,
  },
  muted: {
    text: "var(--color-text-secondary)", bg: "var(--color-background-muted)",
    border: "var(--color-border)", icon: AlertCircle,
  },
};

export function toneStyles(tone: Tone, _theme: ThemeName) {
  return toneTokens[tone];
}

function textContent(children: ReactNode): string {
  return Children.toArray(children).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return textContent(child.props.children);
    return "";
  }).join("").trim();
}

// Retain native HTML props, events and the button ref for existing Home callers.
// New page slices should use @ams/shared-ui's label-based Button directly.
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  children: ReactNode; theme: ThemeName;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "standard" | "small" | "icon";
}>(function Button({
  children, theme: _theme, variant = "secondary", size = "standard",
  disabled = false, type = "button", style, ...props
}, ref) {
  return (
    <SharedButton
      {...props}
      ref={ref}
      type={type}
      label={props["aria-label"] ?? textContent(children)}
      variant={variant === "danger" ? "destructive" : variant}
      size={size === "standard" ? "lg" : "md"}
      isDisabled={disabled}
      // Keep native disabled semantics even when a caller supplies a title.
      style={{
        ...style,
        ...(size === "icon" ? {
          width: "var(--size-element-md)", minWidth: "var(--size-element-md)", padding: 0,
        } : {}),
        // Some legacy consumers pass purple inline fills. Shared primary
        // ownership wins while their page geometry remains unchanged in P1.
        ...(variant === "primary" ? {
          background: "var(--color-background-inverted)",
          color: "var(--color-background-body)",
          borderColor: "var(--color-background-inverted)",
        } : {}),
      }}
    >
      <HStack as="span" gap={2} vAlign="center">{children}</HStack>
    </SharedButton>
  );
});

export function InlineAlert({ children, tone, theme, style }: {
  children: ReactNode; tone: Tone; theme: ThemeName; style?: CSSProperties;
}) {
  const t = toneStyles(tone, theme);
  const Icon = t.icon;
  return (
    <HStack gap={2} padding={3} vAlign="start" style={{
      border: `var(--border-width) solid ${t.border}`,
      background: t.bg, borderRadius: "var(--radius-element)", color: t.text,
      fontSize: "var(--text-supporting-size)", lineHeight: "var(--text-body-leading)", ...style,
    }}>
      <Icon size="var(--spacing-4)" aria-hidden="true" style={{ flexShrink: 0 }} />
      <Text as="div" style={{ color: "inherit", fontSize: "inherit" }}>{children}</Text>
    </HStack>
  );
}
