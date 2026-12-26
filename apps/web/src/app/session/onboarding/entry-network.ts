import { isGatingRelaxed, warnGatingRelaxed } from "@/lib/gating";

import { type createEntryAttemptController, EntryCancelledError } from "./entry-attempt";
import { decideNetworkLockdown } from "./network-gate";
import { getNetworkLockdownAllowlistHost, invoke } from "./support";

type Attempts = ReturnType<typeof createEntryAttemptController>;
type Bridge = NonNullable<Window["__TAURI__"]>;

/** Raise the exam firewall and record how that went. It never blocks entry. */
export async function engageNetworkProtection(
  attempts: Attempts,
  attempt: number,
  bridge: Bridge,
  platform: string | undefined
): Promise<void> {
  let engaged = false;
  let lockdownError: string | null = null;
  try {
    // Bound the call: a hung/half-installed helper must not freeze the
    // final stage. The advisory deadline records a timeout while the native operation retains
    // ownership until it actually settles.
    const lockdown = await attempts.runAdvisory(
      attempt,
      "network lockdown",
      () =>
        bridge.core.invoke<boolean>("enable_network_lockdown", {
          allowedDomains: [getNetworkLockdownAllowlistHost()],
        }),
      8000,
      "network lockdown timed out after 8s (helper unresponsive?)",
      async () => {
        // Failed, and the candidate still goes in: macOS and Linux go on trying.
        await bridge.core.invoke("disable_network_lockdown", {
          keepTrying: attempts.current(attempt),
        });
      },
      (platform ?? "").toLowerCase() !== "linux"
    );
    if (lockdown.status === "completed") engaged = lockdown.value;
    else
      lockdownError =
        lockdown.error instanceof Error ? lockdown.error.message : String(lockdown.error);
    // No answer in time, so the record will say that the network is open.
    // These two go on by themselves and record when the protection holds;
    // Windows would remove it.
    if (
      lockdown.status === "timed_out" &&
      ["macos", "linux"].includes((platform ?? "").toLowerCase())
    )
      void bridge.core.invoke("disable_network_lockdown", { keepTrying: true }).catch(() => {});
  } catch (err) {
    if (err instanceof EntryCancelledError) throw err;
    lockdownError = err instanceof Error ? err.message : String(err);
  }

  const gate = decideNetworkLockdown({
    platform: platform ?? null,
    engaged,
    error: lockdownError,
    relaxed: isGatingRelaxed(),
  });

  // Recorded before the block check, not after: the blocked case is the
  // one an invigilator actually needs to read. One record (C-05).
  await attempts.runAdvisory(
    attempt,
    "network event recording",
    () =>
      invoke("log_proctoring_event", {
        kind: gate.eventKind,
        detail: gate.detail,
        payload: {
          allowed_domains: [getNetworkLockdownAllowlistHost()],
          platform: platform ?? null,
          ...(gate.violation && { severity: "warning" }),
        },
      }),
    5000,
    "network event recording timed out"
  );

  // No block. Egress lockdown needs privilege the shell does not hold and
  // the candidate can decline, so gating on it would fail open for anyone
  // unwilling and fall shut on an ordinary machine. The violation above is
  // the control; this is just the local trace of it.
  // The server-side violation above is the control. This is only the local
  // trace, and it must not claim TEST MODE: on a shipping build this path
  // is reached by an ordinary candidate who declined an admin prompt.
  if (gate.violation && isGatingRelaxed()) {
    warnGatingRelaxed(
      `network lockdown NOT engaged at launch (${gate.detail}); entering contest with OPEN internet`
    );
  }
}
