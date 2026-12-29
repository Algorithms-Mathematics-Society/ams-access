"use client";

/** Credential-slip labels with existing handle and password normalization. */

import { useState, type ChangeEvent, type FormEvent, type SyntheticEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Field } from "@astryxdesign/core/Field";
import { HStack } from "@astryxdesign/core/HStack";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/VStack";

import {
  formatHandle,
  formatPassword,
  HANDLE_SUFFIX,
  handleCaret,
  issuedPassword,
  PASSWORD_LENGTH,
  passwordCaret,
} from "./slip-format";
import styles from "../login.module.css";

/** Writes the shaped text itself: React would put the text cursor at the end, and a
 * character corrected in the middle would land there. */
function shape(field: HTMLInputElement, text: string, caretFor: (raw: string, at: number) => number) {
  const { value, selectionStart } = field;
  if (text === value || typeof selectionStart !== "number") return text;
  const caret = caretFor(value, selectionStart);
  field.value = text;
  field.setSelectionRange(caret, caret);
  return text;
}

export function SlipForm({
  loginId,
  setLoginId,
  password,
  setPassword,
  loading,
  cooldownSeconds = 0,
  error,
  invalidField,
  diagnostic,
  onSubmit,
}: {
  loginId: string;
  setLoginId: (value: string) => void;
  password: string;
  setPassword: (value: string) => void;
  loading: boolean;
  cooldownSeconds?: number;
  error: string | null;
  invalidField?: "handle" | "password" | null;
  /** `host · CODE` for a connection that produced no HTTP response. Rendered
   * quietly under the error: it is for whoever is helping, not the candidate. */
  diagnostic?: string | null;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const errorDescription = error ? "login-error" : undefined;
  // Keep credentials private until the candidate chooses to reveal them.
  const [passwordVisible, setPasswordVisible] = useState(false);

  /** A whole password replaces what is in the field. A full field takes
   * nothing else, unless it goes over a selection. */
  function receivePassword(event: SyntheticEvent<HTMLInputElement>, text: string) {
    if (/^[\r\n]*$/.test(text)) return; // Enter still signs in.
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const whole = issuedPassword(text);
    if (whole) setPassword(whole);
    else if (value.length < PASSWORD_LENGTH || selectionStart !== selectionEnd) return;
    event.preventDefault();
  }

  function changePassword({ target, nativeEvent }: ChangeEvent<HTMLInputElement>) {
    const forwards = (nativeEvent as InputEvent).inputType === "deleteContentForward";
    setPassword(
      shape(target, formatPassword(target.value), (raw, at) => passwordCaret(raw, at, forwards))
    );
  }

  return (
    <form onSubmit={onSubmit} data-login-form noValidate>
      <VStack gap={5}>
        <Field label="Login ID" inputID="login-id" width="100%">
          <HStack
            className={styles.fieldControl}
            align="center"
            gap={0}
            style={{ minHeight: "calc(var(--spacing-10) + var(--spacing-1))" }}
          >
            <input
              id="login-id"
              name="login-id"
              className={styles.fieldInput}
              value={loginId}
              onChange={({ target }) =>
                setLoginId(shape(target, formatHandle(target.value), handleCaret))
              }
              onKeyDown={(event) => {
                if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
                  event.preventDefault();
                }
              }}
              placeholder="e.g. test-student"
              autoComplete="username"
              // Preserve lowercase handles on mobile keyboards.
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              // Leave room for a full handle and keep overlong IDs invalid
              // instead of truncating them into a valid 64-character ID.
              maxLength={256}
              aria-describedby={["login-id-suffix", errorDescription].filter(Boolean).join(" ")}
              aria-invalid={invalidField === "handle" || undefined}
              autoFocus
              required
            />
            <Text
              id="login-id-suffix"
              color="secondary"
              style={{
                flexShrink: 0,
                alignSelf: "stretch",
                display: "flex",
                alignItems: "center",
                paddingInline: "var(--spacing-3)",
                borderLeft: "var(--border-width) solid var(--color-border)",
                userSelect: "text",
              }}
            >
              {HANDLE_SUFFIX}
            </Text>
          </HStack>
        </Field>

        <Field
          label="Password"
          inputID="login-password"
          description="Format: XXXX-XXXX-XXXX"
          descriptionID="login-password-help"
          width="100%"
        >
          <HStack
            className={styles.fieldControl}
            align="center"
            gap={0}
            style={{ minHeight: "calc(var(--spacing-10) + var(--spacing-1))" }}
          >
            <input
              id="login-password"
              name="login-password"
              type={passwordVisible ? "text" : "password"}
              className={styles.fieldInput}
              style={passwordVisible ? { fontFamily: "var(--font-mono), monospace" } : undefined}
              value={password}
              // No maxLength: it would cut a pasted password that has a space
              // in front before formatPassword can drop that space.
              onBeforeInput={(event) => receivePassword(event, event.data)}
              onPaste={(event) =>
                receivePassword(event, event.clipboardData?.getData("text") ?? "")
              }
              onChange={changePassword}
              placeholder="Enter your password"
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              aria-describedby={["login-password-help", errorDescription].filter(Boolean).join(" ")}
              aria-invalid={invalidField === "password" || undefined}
              required
            />
            <IconButton
              type="button"
              label={passwordVisible ? "Hide password" : "Show password"}
              tooltip={passwordVisible ? "Hide" : "Show"}
              aria-controls="login-password"
              variant="secondary"
              size="sm"
              icon={passwordVisible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              onClick={() => setPasswordVisible((visible) => !visible)}
              style={{ flexShrink: 0, marginInlineEnd: "var(--spacing-2)" }}
            />
          </HStack>
        </Field>

        {error && (
          <Banner
            id="login-error"
            status="error"
            role="alert"
            title={error}
            description={
              diagnostic ? (
                <Text type="code" color="secondary" style={{ overflowWrap: "anywhere" }}>
                  {diagnostic}
                </Text>
              ) : undefined
            }
            style={{ minWidth: 0, overflowWrap: "anywhere" }}
          />
        )}

        <Button
          type="submit"
          label={
            loading
              ? "Signing in…"
              : cooldownSeconds > 0
                ? `Try again in ${cooldownSeconds}s`
                : "Sign in"
          }
          variant="primary"
          size="lg"
          width="100%"
          isDisabled={loading || cooldownSeconds > 0}
          isLoading={loading}
          style={{ minHeight: "calc(var(--spacing-10) + var(--spacing-1))" }}
        />
      </VStack>
    </form>
  );
}
