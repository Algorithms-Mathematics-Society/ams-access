/** Every word the in-app update says, and which buttons go with it. */
import type { UpdateKind, UpdateReason, UpdateStatus } from "./app-update.ts";

export type UpdateAction = "start" | "install" | "retry" | "page" | "later" | "cancel";

export type UpdateView = {
  tone: "info" | "warning";
  title: string;
  text: string;
  /** 0 to 1, or null when the size is not known. Left out when nothing runs. */
  progress?: number | null;
  /** What a screen reader is told. It changes seldom, unlike `text`. */
  spoken: string;
  actions: UpdateAction[];
};

const unchanged = (current: string) =>
  current ? `you are still on version ${current}` : "your version has not changed";

const REASONS: Record<UpdateReason, (current: string) => string> = {
  not_configured: () => "This copy of AMS Access is updated from the download page.",
  unsupported_package: () => "This copy of AMS Access is updated from the download page.",
  up_to_date: () => "AMS Access is up to date.",
  not_published: () => "This update can only be installed from the download page for now.",
  busy_setup: () => "Setup is still open, so leave setup first and then try again.",
  busy_contest: () => "A contest is still open on this computer, so update after it ends.",
  busy_restoring: () =>
    "AMS Access is still putting your computer's settings back, so try again in a moment.",
  busy_other: () => "AMS Access is still finishing something else, so try again in a moment.",
  not_writable: () =>
    "AMS Access is not allowed to change its own folder here, so use the download page.",
  system_too_old: () => "This version needs a newer operating system than this computer has.",
  no_space: () => "There is not enough free space, so free some space and try again.",
  network: () =>
    "The update could not be downloaded, so check your internet connection and try again.",
  timeout: () => "The update took too long, so try again or use the download page.",
  bad_file: () => "The downloaded file did not pass its check, so it was not installed.",
  cancelled: (current) => `Nothing was installed, and ${unchanged(current)}.`,
  refused: (current) => `Permission was not given, so ${unchanged(current)}.`,
  install_failed: (current) => `The update could not be installed, so ${unchanged(current)}.`,
};

/** One plain sentence for every reason, and for one this page does not know. */
export function reasonSentence(reason: UpdateReason | null, current: string): string {
  const known = reason !== null && Object.hasOwn(REASONS, reason);
  return known
    ? REASONS[reason](current)
    : `The update could not be finished, so ${unchanged(current)}.`;
}

/** Trying the same thing again would end the same way. */
const FINAL: ReadonlySet<UpdateReason | null> = new Set<UpdateReason | null>([
  "not_configured",
  "unsupported_package",
  "up_to_date",
  "not_published",
  "not_writable",
  "system_too_old",
  "bad_file",
]);

/** Why there is no updater here, when the person can do something about it.
 * Every other reason leaves the plain download notice as it was. */
const EXPLAINED: ReadonlySet<UpdateReason | null> = new Set<UpdateReason | null>([
  "not_writable",
  "system_too_old",
]);

export const isExplained = (status: UpdateStatus): boolean => EXPLAINED.has(status.reason);

/** What this system does and asks when the update is installed. */
const INSTALLING: Record<UpdateKind, string> = {
  nsis: "AMS Access closes, Windows asks for permission, and then the new version opens.",
  // Windows asks only after the app has closed, so "No" leaves nothing open.
  msi: "AMS Access closes first and then Windows asks for permission; if you choose No, open AMS Access again yourself.",
  app: "AMS Access closes and opens again.",
  appimage: "AMS Access closes and opens again, and nothing else is asked.",
};

export const installSentence = (kind: UpdateKind | null): string =>
  kind !== null && Object.hasOwn(INSTALLING, kind)
    ? INSTALLING[kind]
    : "AMS Access closes and opens again.";

const megabytes = (bytes: number) => Math.max(1, Math.round(bytes / 1_000_000));

/** The screen for a status, or null when there is nothing to show.
 * `stalled`: it is still installing, long after the app should have closed. */
export function updateView(status: UpdateStatus, stalled = false): UpdateView | null {
  const name = status.version ? `Version ${status.version}` : "A new version";
  const size = status.size_bytes ? megabytes(status.size_bytes) : null;
  const about = size === null ? "" : `About ${size} MB.`;

  switch (status.state) {
    case "available":
      return {
        tone: "info",
        title: `${name} is available`,
        text: about,
        spoken: `${name} is available. ${about}`.trim(),
        actions: ["start", "later"],
      };
    case "downloading": {
      const done = status.downloaded_bytes ?? 0;
      const progress = status.size_bytes ? Math.min(1, done / status.size_bytes) : null;
      const quarter = Math.min(3, Math.floor((progress ?? 0) * 4)) * 25;
      return {
        tone: "info",
        title: status.version ? `Downloading version ${status.version}` : "Downloading the update",
        text: size === null ? "" : `${Math.min(size, Math.round(done / 1_000_000))} of ${size} MB`,
        progress,
        spoken: quarter > 0 ? `${quarter} percent downloaded` : "Downloading the update",
        actions: ["cancel"],
      };
    }
    case "ready": {
      const text = installSentence(status.kind);
      return {
        tone: "info",
        title: "Ready to install",
        text,
        spoken: `Ready to install. ${text}`,
        actions: ["install", "later"],
      };
    }
    case "installing": {
      const text = stalled
        ? "This is taking long, so answer any question from your computer or use the download page."
        : "AMS Access will close in a moment.";
      return {
        tone: "info",
        title: status.version ? `Installing version ${status.version}` : "Installing the update",
        text,
        spoken: `Installing. ${text}`,
        actions: stalled ? ["page"] : [],
      };
    }
    case "unavailable":
    case "failed": {
      if (status.state === "unavailable" && !isExplained(status)) return null;
      const text = reasonSentence(status.reason, status.current);
      const title = status.reason === "cancelled" ? "Update cancelled" : "Update not installed";
      return {
        tone: status.reason === "cancelled" ? "info" : "warning",
        title,
        text,
        spoken: `${title}. ${text}`,
        actions: FINAL.has(status.reason) ? ["page", "later"] : ["retry", "page", "later"],
      };
    }
    case "idle": {
      // Cancelled by the person: the same offer again, with what happened.
      if (status.reason !== "cancelled") return null;
      const text = reasonSentence("cancelled", status.current);
      return {
        tone: "info",
        title: "Update cancelled",
        text,
        spoken: `Update cancelled. ${text}`,
        actions: ["start", "later"],
      };
    }
    default:
      return null;
  }
}
