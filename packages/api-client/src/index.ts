import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";

/**
 * Subscribe to a native Tauri event. apps/web must route all Tauri access
 * through this package (never import @tauri-apps/api directly).
 */
export function listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (!(globalThis as { __TAURI__?: unknown }).__TAURI__) {
    return Promise.resolve(() => {}); // no-op unlisten in a non-Tauri (browser) context
  }
  return tauriListen<T>(event, (e) => handler(e.payload as T));
}

// Only process-constant metadata is cached. Live telemetry and enforcement
// commands always reach native. Keying by bridge also isolates preview/test shells.
const metadataByBridge = new WeakMap<Function, Map<string, Promise<unknown>>>();

export async function invoke<T = unknown>(
  command: string,
  args?: Record<string, unknown>
): Promise<T> {
  const tauri = (
    globalThis as unknown as {
      __TAURI__?: {
        core?: { invoke?: (cmd: string, payload?: Record<string, unknown>) => Promise<T> };
      };
    }
  ).__TAURI__;
  const fn = tauri?.core?.invoke;
  if (!fn) {
    throw new Error("Tauri bridge unavailable");
  }
  if (args === undefined && (command === "get_platform" || command === "plugin:app|version")) {
    let cache = metadataByBridge.get(fn);
    if (!cache) {
      cache = new Map();
      metadataByBridge.set(fn, cache);
    }
    const existing = cache.get(command);
    if (existing) return existing as Promise<T>;
    const request = fn(command).catch((error: unknown) => {
      cache.delete(command); // A transient bridge failure must remain retryable.
      throw error;
    });
    cache.set(command, request);
    return request;
  }
  return fn(command, args);
}

export type CheckKind =
  | "contest_id"
  | "device_id"
  | "camera"
  | "microphone"
  | "network"
  | "network_lockdown"
  | "clock_integrity"
  | "keyboard_lockdown"
  | "restricted_apps"
  | "platform"
  | "external_display"
  | "remote_server";

export type EnforcementProfile = "practice" | "internal_pilot" | "strict_contest";
export type BlockingSeverity = "info" | "warning" | "block";
export type CheckOutcome = "pass" | "warn" | "fail" | "unknown";
export type EnforcementDecision = "allowed" | "allowed_with_warnings" | "blocked";

export type FailureReasonCode =
  | "contest_id_missing"
  | "device_id_missing"
  | "camera_unavailable"
  | "microphone_unavailable"
  | "network_unreachable"
  | "network_helper_unavailable"
  | "keyboard_lockdown_unavailable"
  | "restricted_application_detected"
  | "unsupported_platform"
  // This platform has no such probe at all. Distinct from
  // "probe_unavailable" (ran, could not conclude): there is nothing to retry,
  // and it must never be presented as a pass. Mirrors core-rs
  // FailureReasonCode::ProbeUnsupportedOnPlatform.
  | "probe_unsupported_on_platform"
  | "clock_skew_detected"
  | "external_display_detected"
  | "external_display_indeterminate"
  | "remote_server_detected"
  | "probe_unavailable";

export type RecoveryAction =
  | "select_contest"
  | "register_device"
  | "grant_media_permission"
  | "connect_network"
  | "install_network_helper"
  | "close_restricted_applications"
  | "use_physical_machine"
  | "use_supported_platform"
  | "disconnect_extra_displays"
  | "retry_readiness_scan"
  | "contact_organizer";

export type ReadinessRequirement = {
  kind: CheckKind;
  required: boolean;
  severity: BlockingSeverity;
  organizer_override_allowed: boolean;
  /** What to do when this platform cannot run the check at all. Optional so
   * payloads written before the tri-state still parse; absent means warn. */
  unsupported_severity?: BlockingSeverity;
};

export type SessionPolicy = {
  profile: EnforcementProfile;
  checks: ReadinessRequirement[];
};

export type NetworkCheckResult = {
  reachable: boolean;
  latency_ms: number | null;
  jitter_ms: number | null;
  quality: string;
  /** Device clock vs contest server (server − local, ms); null = no signal. */
  clock_skew_ms?: number | null;
};

export type KeyboardInterceptResult = {
  active: boolean;
  method: string;
  platform: string;
};

export type ProcessScanResult = {
  /** Apps that block entry: screen share, recording, remote access. */
  found: string[];
  clean: boolean;
  /**
   * Chat apps. Reported and recorded, never a reason to turn someone away:
   * they keep a tray process alive after their window closes, so a candidate
   * who has genuinely quit still scans dirty with nothing left to click.
   *
   * Optional because an older shell does not send it.
   */
  advisory?: string[];
};

export type DeviceState = {
  platform: string | null;
  camera_available: boolean | null;
  microphone_available: boolean | null;
  network: NetworkCheckResult | null;
  keyboard: KeyboardInterceptResult | null;
  restricted_processes: ProcessScanResult | null;
  /** Linux only: whether the privileged egress-lockdown helper is installed and
   *  reachable. Flows opaquely back into evaluate_session_readiness; `Some(false)`
   *  hard-blocks a strict contest. `null`/absent on other platforms (inert). */
  network_helper_ready?: boolean | null;
  /** Windows and macOS: display topology. `count === 0` means the probe failed. */
  external_displays?: { count: number; has_extra: boolean; has_wireless: boolean } | null;
  /** Windows: an inbound RDP host. macOS: any remote-access tool or service. */
  rdp_server?: boolean | null;
};

/** What a contest does about an extra display or a remote-access tool. */
export type LockdownPolicy = "block" | "warn" | "log_only";

/**
 * Per-contest desktop lockdown settings, the TS mirror of
 * `LockdownConfig` in core-rs. Every field is optional; the native side
 * fills anything missing with the full lockdown (clipboard allowed).
 */
export type LockdownConfig = {
  allow_clipboard?: boolean;
  block_function_keys?: boolean;
  block_media_keys?: boolean;
  disable_gestures?: boolean;
  disable_hot_corners?: boolean;
  disable_siri?: boolean;
  disable_mission_control?: boolean;
  /** macOS only; other platforms ignore it. */
  disable_apple_intelligence?: boolean;
  display_policy?: LockdownPolicy;
  remote_access_policy?: LockdownPolicy;
};

/** System settings lockdown changed that have not been put back yet. */
export type RestoreStatus = {
  pending: boolean;
  items: { label: string; fix_command: string }[];
};

export type ReadinessCheck = {
  kind: CheckKind;
  required: boolean;
  severity: BlockingSeverity;
  outcome: CheckOutcome;
  blocking: boolean;
  organizer_override_allowed: boolean;
  reason: FailureReasonCode | null;
  recovery_actions: RecoveryAction[];
  detail: string | null;
};

export type ReadinessReport = {
  contest_id: string | null;
  device_id: string | null;
  policy_profile: EnforcementProfile;
  decision: EnforcementDecision;
  checks: ReadinessCheck[];
  required_checks: ReadinessCheck[];
  optional_checks: ReadinessCheck[];
  blocking_reasons: FailureReasonCode[];
  generated_at_ms: number;
};

const POLICY_CHECKS: CheckKind[] = [
  "contest_id",
  "device_id",
  "platform",
  "restricted_apps",
  "keyboard_lockdown",
  "network",
  "network_lockdown",
  "clock_integrity",
  "camera",
  "microphone",
  "external_display",
  "remote_server",
];

/**
 * Platform-aware policy builder, the TS mirror of
 * `SessionPolicy::for_profile_with_platform` in core-rs/src/exam/mod.rs.
 *
 * The Rust side re-seeds the non-windows baseline in `merge_requirements` and
 * overlays `policy.checks`, so the policy emitted here is what makes Windows
 * enforcement real: on a strict Windows session, `camera`, `external_display`
 * and `remote_server` are required + block; everywhere else (non-strict, or
 * non-Windows) they stay advisory so macOS/Linux readiness is unchanged.
 */
export function sessionPolicy(profile: EnforcementProfile, platform?: string): SessionPolicy {
  const strict = profile === "strict_contest";
  // Prefix match so "windows_no_admin" (unelevated Windows) is still treated as
  // Windows, mirrors core-rs; otherwise enforcement disarms on non-admin machines.
  const isWindows = typeof platform === "string" && platform.toLowerCase().startsWith("windows");
  const isMacos = typeof platform === "string" && platform.toLowerCase().startsWith("macos");
  const isLinux = typeof platform === "string" && platform.toLowerCase().startsWith("linux");
  // Every unelevated Windows shape, mirroring core-rs. `windows_no_firewall`
  // is the default build (only netsh needs elevation, so nothing asks for it),
  // `windows_msix` is a Store build that can never elevate, and
  // `windows_no_admin` is a firewall build that failed to get elevation, the
  // only one that means something went wrong. None can raise a firewall, so
  // all three downgrade the Platform check; blocking any would block the whole
  // ordinary audience. They stay distinct on the wire so an invigilator can
  // tell them apart.
  const UNELEVATED_WINDOWS = ["windows_no_admin", "windows_msix", "windows_no_firewall"];
  const isWindowsNoAdmin =
    typeof platform === "string" && UNELEVATED_WINDOWS.includes(platform.toLowerCase());
  // What an unprobeable machine costs. Blocking only under a strict Windows
  // session, where these checks are hard requirements anyway: if a check
  // matters enough to block on failure, it matters enough to block on "we
  // cannot tell". Everywhere else it warns, the candidate is admitted and
  // the invigilator can see the machine is under-protected.
  const unsupportedSeverity: BlockingSeverity = strict && isWindows ? "block" : "warning";
  return {
    profile,
    checks: POLICY_CHECKS.map((kind) => {
      // macOS only: the camera must be permitted to enter, with no organizer
      // override. The microphone stays advisory, as everywhere else.
      if (isMacos && kind === "camera") {
        return {
          kind,
          required: true,
          severity: "block" as const,
          organizer_override_allowed: false,
          unsupported_severity: unsupportedSeverity,
        };
      }
      // Microphone is advisory-only on every profile, many contest machines
      // (lab desktops, headless setups) have no audio input.
      if (kind === "microphone") {
        return {
          kind,
          required: false,
          severity: "warning" as const,
          organizer_override_allowed: !strict,
          unsupported_severity: unsupportedSeverity,
        };
      }
      // Network is advisory on every profile: egress lockdown is applied
      // best-effort during the contest and is NOT a hard entry gate. A failing/
      // uncollected network surfaces as a warning, never a block. (Mirrors
      // core-rs SessionPolicy + the Microphone precedent above.)
      // `network_lockdown` is advisory for the same reason, plus one of its
      // own: on Linux the app runs unelevated so GTK, WebKit, camera and
      // microphone work at all, and the helper that restricts egress may not
      // be installable in that session. Blocking would exclude a candidate for
      // something they cannot fix from inside the exam shell.
      if (kind === "network" || kind === "network_lockdown") {
        return {
          kind,
          required: false,
          severity: "warning" as const,
          organizer_override_allowed: !strict,
          unsupported_severity: unsupportedSeverity,
        };
      }
      // Camera and the two Windows-only entry checks (external_display,
      // remote_server) become hard, blocking requirements ONLY under a strict
      // Windows session; everywhere else they remain advisory so macOS/Linux
      // behavior is identical to before.
      if (kind === "camera" || kind === "external_display" || kind === "remote_server") {
        const block = strict && isWindows;
        return {
          kind,
          required: block,
          severity: block ? ("block" as const) : ("warning" as const),
          organizer_override_allowed: !strict,
          unsupported_severity: unsupportedSeverity,
        };
      }
      // KeyboardLockdown is advisory (warning, not required) on macOS and
      // Linux. On macOS, CGEventTap needs Accessibility permission, often
      // unavailable at contest time. On Linux the intercept is gsettings and
      // kwriteconfig against whichever desktop is installed, and the schemas
      // are absent on anything that is not GNOME or KDE -- which turned
      // candidates away at the door rather than flagging them.
      //
      // Windows keeps required+block: one documented API, same everywhere.
      if (kind === "keyboard_lockdown" && (isMacos || isLinux)) {
        return {
          kind,
          required: false,
          severity: "warning" as const,
          organizer_override_allowed: !strict,
          unsupported_severity: unsupportedSeverity,
        };
      }
      // Unelevated Windows: keep auto-elevation + the Relaunch-as-Administrator
      // recovery, but downgrade the platform gate to a warning so a candidate who
      // truly cannot elevate is not trapped (no network firewall there; keyboard +
      // process proctoring still hold). A genuinely unsupported OS stays blocking.
      if (kind === "platform" && isWindowsNoAdmin) {
        return {
          kind,
          required: false,
          severity: "warning" as const,
          organizer_override_allowed: !strict,
          unsupported_severity: unsupportedSeverity,
        };
      }
      return {
        kind,
        required: strict,
        severity: strict ? ("block" as const) : ("warning" as const),
        organizer_override_allowed: !strict,
        unsupported_severity: unsupportedSeverity,
      };
    }),
  };
}

/**
 * Overlay a contest's display and remote-access policies onto a readiness
 * policy. Apply this BEFORE `applyOrganizerOverrides`, so an organizer's
 * waiver still wins over what the contest asked for. Without a config the
 * policy is returned unchanged.
 */
export function applyLockdownConfig(
  policy: SessionPolicy,
  config: LockdownConfig | null | undefined
): SessionPolicy {
  if (!config) return policy;
  const shape = (choice: LockdownPolicy | undefined) =>
    choice === "block"
      ? { required: true, severity: "block" as const }
      : choice === "log_only"
        ? { required: false, severity: "info" as const }
        : choice === "warn"
          ? { required: false, severity: "warning" as const }
          : null;
  const wanted: [CheckKind, ReturnType<typeof shape>][] = [
    ["external_display", shape(config.display_policy)],
    ["remote_server", shape(config.remote_access_policy)],
  ];
  let checks = policy.checks;
  for (const [kind, next] of wanted) {
    if (!next) continue;
    checks = checks.some((check) => check.kind === kind)
      ? checks.map((check) => (check.kind === kind ? { ...check, ...next } : check))
      : [...checks, { kind, ...next, organizer_override_allowed: true }];
  }
  return { ...policy, checks };
}

export function strictContestPolicy(platform?: string): SessionPolicy {
  return sessionPolicy("strict_contest", platform);
}

/** Whether the native (Tauri) bridge exists in this runtime. */
export function hasNativeBridge(globals: unknown = globalThis): boolean {
  return Boolean(
    (globals as { __TAURI__?: { core?: { invoke?: unknown } } } | undefined)?.__TAURI__?.core
      ?.invoke
  );
}

/**
 * What the browser alone can say about the device.
 *
 * Only for running the client outside the Tauri shell, which is how
 * development and manual testing happen. Every field the native layer owns
 * stays `null`, which the readiness evaluator already reads as "not probed"
 * rather than "probed and passed", so this cannot make an unproctored machine
 * look supervised. Camera and microphone are real: the browser genuinely knows
 * those.
 */
export function browserDeviceState(options: {
  cameraAvailable?: boolean | null;
  microphoneAvailable?: boolean | null;
  platform?: string | null;
}): DeviceState {
  return {
    platform: options.platform ?? null,
    camera_available: options.cameraAvailable ?? null,
    microphone_available: options.microphoneAvailable ?? null,
    network: null,
    keyboard: null,
    restricted_processes: null,
    network_helper_ready: null,
  };
}

export async function collectDeviceState(options: {
  networkHost?: string;
  /** Contest API base URL, enables the device-clock skew measurement. */
  apiUrl?: string | null;
  cameraAvailable?: boolean | null;
  microphoneAvailable?: boolean | null;
  activateKeyboard?: boolean;
}): Promise<DeviceState> {
  return invoke<DeviceState>("collect_device_state", {
    networkHost: options.networkHost ?? null,
    apiUrl: options.apiUrl ?? null,
    cameraAvailable: options.cameraAvailable ?? null,
    microphoneAvailable: options.microphoneAvailable ?? null,
    activateKeyboard: options.activateKeyboard ?? false,
  });
}

export async function evaluateSessionReadiness(options: {
  policy?: SessionPolicy | null;
  contestId?: string | null;
  deviceId?: string | null;
  deviceState: DeviceState;
}): Promise<ReadinessReport> {
  return invoke<ReadinessReport>("evaluate_session_readiness", {
    policy: options.policy ?? null,
    contestId: options.contestId ?? null,
    deviceId: options.deviceId ?? null,
    deviceState: options.deviceState,
  });
}

export async function runSessionReadiness(options: {
  networkHost?: string;
  apiUrl?: string | null;
  contestId?: string | null;
  deviceId?: string | null;
  cameraAvailable?: boolean | null;
  microphoneAvailable?: boolean | null;
  activateKeyboard?: boolean;
  policy?: SessionPolicy | null;
}): Promise<ReadinessReport> {
  const deviceState = await collectDeviceState(options);
  return evaluateSessionReadiness({
    policy: options.policy ?? strictContestPolicy(),
    contestId: options.contestId ?? null,
    deviceId: options.deviceId ?? null,
    deviceState,
  });
}

export async function startSecureSession(options: {
  policy?: SessionPolicy | null;
  contestId?: string | null;
  deviceId?: string | null;
  deviceState: DeviceState;
  /** Contest API base URL, the entry-gate readiness report is delivered
   *  there (`POST /participant/contests/:id/readiness-reports`) so the
   *  server has a durable record of what this device claimed, including
   *  when the gate blocked. */
  apiUrl?: string | null;
  /** Participant bearer token. The endpoint is authenticated; without it
   *  nothing is delivered and the report exists only on this machine. */
  token?: string | null;
  /** Per-contest desktop lockdown settings (key blocking, gestures, and
   *  what an extra display or remote-access tool means mid-contest). */
  lockdownConfig?: LockdownConfig | null;
}): Promise<ReadinessReport> {
  return invoke<ReadinessReport>("start_secure_session", {
    lockdownConfig: options.lockdownConfig ?? null,
    policy: options.policy ?? strictContestPolicy(),
    contestId: options.contestId ?? null,
    deviceId: options.deviceId ?? null,
    deviceState: options.deviceState,
    apiUrl: options.apiUrl ?? null,
    token: options.token ?? null,
  });
}

// ── Organizer overrides (live proctor "resolve" channel) ─────────────────────
//
// Organizers can remotely waive a failing readiness check for a specific
// device. The dashboard issues override grants server-side; the candidate app
// fetches them (TLS to the authoritative API is the trust boundary, an
// override only LOOSENS policy, so no client-side signature check is needed)
// and injects them as non-required requirements, which core-rs's
// merge_requirements overlays onto the base policy.

export type OrganizerOverride = {
  check_kind: CheckKind;
  /** Epoch ms after which the grant is ignored. */
  expires_at_ms: number;
  issued_by?: string;
};

/** Identity checks can never be waived remotely. */
const NON_OVERRIDABLE_CHECKS: CheckKind[] = ["contest_id", "device_id"];

const KNOWN_CHECK_KINDS = new Set<string>(POLICY_CHECKS);

/**
 * What staff permit on this device now, or null when the server gave no answer.
 * An empty list means that staff permit nothing; null means that nobody knows,
 * so a caller keeps what it was told before and asks again.
 */
export async function fetchOrganizerOverrides(
  apiUrl: string,
  contestId: string,
  deviceId: string,
  token: string
): Promise<OrganizerOverride[] | null> {
  // Under `/participant` because the staff routers own `/contests/{uid}`,
  // the two collided, and the collision surfaced as a 403 from staff auth,
  // which is a confusing way to discover a routing bug.
  if (!token) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(
      `${apiUrl}/participant/contests/${encodeURIComponent(contestId)}/overrides?device_id=${encodeURIComponent(deviceId)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal }
    );
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (controller.signal.aborted) return null;
    const list = Array.isArray(body) ? body : (body as { overrides?: unknown[] } | null)?.overrides;
    if (!Array.isArray(list)) return null;
    // No expiry check here. The server returns only the grants live by its own
    // clock, and the device clock is the one this product does not trust: a
    // device running ahead dropped a live waiver, clock_integrity included.
    return list.filter((entry): entry is OrganizerOverride => {
      const candidate = entry as Partial<OrganizerOverride> | null;
      return (
        !!candidate &&
        typeof candidate.check_kind === "string" &&
        KNOWN_CHECK_KINDS.has(candidate.check_kind) &&
        // Belt and braces: the server refuses to grant these, and the client
        // refuses to honour them. An identity check that could be waived is
        // not a check.
        !NON_OVERRIDABLE_CHECKS.includes(candidate.check_kind as CheckKind) &&
        typeof candidate.expires_at_ms === "number"
      );
    });
  } catch {
    return null; // Offline, too late, or not JSON.
  } finally {
    clearTimeout(timer); // Includes reading the body, not just receiving headers.
  }
}

export function applyOrganizerOverrides(
  policy: SessionPolicy,
  overrides: OrganizerOverride[]
): SessionPolicy {
  if (overrides.length === 0) return policy;
  return {
    ...policy,
    checks: [
      ...policy.checks,
      // Appended last so merge_requirements lets the override win by kind.
      ...overrides.map((grant) => ({
        kind: grant.check_kind,
        required: false,
        severity: "warning" as const,
        organizer_override_allowed: true,
      })),
    ],
  };
}
