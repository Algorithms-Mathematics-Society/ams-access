import { STORAGE_KEYS } from "../constants/storage-keys.ts";

export type LoginNotice = "revoked";

/** What the login page should say after the room signed this participant out. */
export const LOGIN_NOTICE_TEXT: Record<LoginNotice, string> = {
  revoked:
    "Your login was revoked by the organisers, so signing in again will not work. Contact the organisers or the staff in the room.",
};

export function rememberLoginNotice(notice: LoginNotice): void {
  try {
    sessionStorage.setItem(STORAGE_KEYS.LOGIN_NOTICE, notice);
  } catch {
    // Storage can be unavailable; the login attempt still explains a revoked login.
  }
}

/** Read once: a later visit to the login page starts clean. */
export function takeLoginNotice(): LoginNotice | null {
  try {
    const value = sessionStorage.getItem(STORAGE_KEYS.LOGIN_NOTICE);
    sessionStorage.removeItem(STORAGE_KEYS.LOGIN_NOTICE);
    return value === "revoked" ? value : null;
  } catch {
    return null;
  }
}
