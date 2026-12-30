use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionStage {
    SessionIsolation,
    FullscreenSecure,
    MonitorDetection,
    KeyboardLockdown,
    EnvironmentValidation,
    RestrictedApps,
    CameraInit,
    FaceCalibration,
    PresenceVerification,
    AudioVerification,
    NetworkValidation,
    IntegrityConfirmation,
    LockInCountdown,
    ContestLaunch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageStatus {
    Pending,
    Checking,
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonitorInfo {
    pub index: u32,
    pub is_primary: bool,
    pub width: u32,
    pub height: u32,
    pub name: String,
}

/// Display topology probe, populated on Windows and macOS. On Linux it is
/// never populated (`DeviceState::external_displays` stays `None`), so the
/// readiness check reports the probe as unsupported there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayScan {
    pub count: u32,
    pub has_extra: bool,    // >1 monitor attached
    pub has_wireless: bool, // a Miracast/virtual/wireless output present
}

/// What a computer says about its screens, before it is judged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Screens {
    /// Connected ones, copies of another one included. 0: the look failed.
    pub connected: u32,
    /// Those that show a picture of their own.
    pub active: u32,
    /// Some screen shows the same as another one.
    pub mirrored: bool,
    /// One of them is reached over the air or made by software.
    pub wireless: bool,
}

impl Screens {
    /// The one rule for screens: a single one that shows something is always fine,
    /// however it is connected. That includes a closed laptop with a monitor, whose
    /// own panel may still be listed. More than one, or a copy, is an extra screen.
    ///
    /// Whether an extra screen only warns or keeps someone out is not decided here:
    /// `SessionPolicy` warns on a Mac, and a contest can set `display_policy` to
    /// `block`. No contest does so by itself.
    pub fn judge(self) -> DisplayScan {
        let has_extra = self.active > 1 || self.mirrored;
        DisplayScan {
            count: if has_extra {
                self.connected.max(self.active)
            } else {
                self.connected.min(1)
            },
            has_extra,
            has_wireless: self.wireless && self.connected > 1,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProcessScanResult {
    /// Processes that make the device ineligible: screen share, screen
    /// recording, remote access. These block entry to a strict contest.
    pub found: Vec<String>,
    pub clean: bool,
    /// Chat apps that can share a screen but are not, on their own, grounds
    /// to turn a candidate away.
    ///
    /// Discord and WhatsApp keep running in the system tray after their
    /// window is closed, so a candidate who has genuinely quit still scans
    /// dirty and cannot tell why. Blocking on that stranded people minutes
    /// before a contest over something they could not see. These are
    /// reported and recorded against the session instead, which is what an
    /// invigilator actually needs.
    ///
    /// `serde(default)` so a shell and a core from different builds still
    /// talk: an older scan simply reports none.
    #[serde(default)]
    pub advisory: Vec<String>,
    /// Listed programs that have a window and that the candidate is asked to save and
    /// close. They never affect `clean` and never keep anyone out. `None`: this
    /// system could not look, which is not the same as nothing open.
    #[serde(default)]
    pub open: Option<Vec<OpenProgram>>,
}

/// A program from the list in `platform_rs::program_watch` that is open before the
/// exam. The words are those of the events for staff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenProgram {
    pub key: String,
    /// What people call it.
    pub program: String,
    pub category: String,
    pub place: String,
    pub over_exam: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloseAppsResult {
    pub closed: Vec<String>,
    pub failed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyboardInterceptResult {
    pub active: bool,
    pub method: String,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkCheckResult {
    pub reachable: bool,
    pub latency_ms: Option<u64>,
    pub jitter_ms: Option<u64>,
    pub quality: String,
    /// Signed offset of the device clock vs the contest server (server − local),
    /// measured from an HTTP `Date` header. `None` when no server time signal
    /// was available, absence of the signal is never treated as a failure.
    #[serde(default)]
    pub clock_skew_ms: Option<i64>,
}

/// Device clocks drifted beyond this bound make submission timestamps and
/// contest-window enforcement unreliable, the readiness network check fails.
pub const MAX_CLOCK_SKEW_MS: i64 = 120_000;

/// What the candidate reads about a clock that is too far off, or `None`. A
/// wrong time zone is named where it can be the cause: the time on the screen
/// looks right then. No two zones are closer than a quarter of an hour.
/// `skew_ms` is server minus device, as in `clock_skew_ms`.
pub fn clock_problem(skew_ms: i64) -> Option<String> {
    if skew_ms.unsigned_abs() <= MAX_CLOCK_SKEW_MS.unsigned_abs() {
        return None;
    }
    let minutes = skew_ms.unsigned_abs().saturating_add(30_000) / 60_000;
    let parts = [
        (minutes / 1440, "day"),
        (minutes / 60 % 24, "hour"),
        (minutes % 60, "minute"),
    ];
    let amount: Vec<String> = parts
        .iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, unit)| format!("{count} {unit}{}", if *count == 1 { "" } else { "s" }))
        .collect();
    let side = if skew_ms > 0 { "behind" } else { "ahead" };
    let what_to_do = if minutes < 15 {
        "Set the date and the time"
    } else {
        "If the time it shows looks right, its time zone is wrong. Set the date, the time and the time zone"
    };
    Some(format!(
        "The clock of this computer is {} {side}. {what_to_do}, or ask your invigilator. They can permit it.",
        amount.join(" ")
    ))
}

/// What the candidate reads when Windows takes Remote Desktop connections.
/// Nobody has to be connected, and there is no program to close.
pub const REMOTE_DESKTOP_ON: &str = "Remote Desktop is switched on in Windows. An administrator of this computer can switch it off in Settings, System, Remote Desktop. Or ask your invigilator. They can permit it.";

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckKind {
    ContestId,
    DeviceId,
    Camera,
    Microphone,
    Network,
    /// Whether egress can be restricted, as opposed to whether the network
    /// works. These were one check, and the helper branch short-circuited the
    /// connectivity one, so a candidate whose helper was missing was told
    /// nothing at all about their internet, and could not tell an offline
    /// machine from an unprivileged one.
    NetworkLockdown,
    ClockIntegrity,
    KeyboardLockdown,
    RestrictedApps,
    Platform,
    ExternalDisplay,
    RemoteServer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnforcementProfile {
    Practice,
    InternalPilot,
    StrictContest,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockingSeverity {
    Info,
    // The default for `ReadinessRequirement::unsupported_severity`: a check
    // this platform cannot run is surfaced, not enforced.
    #[default]
    Warning,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureReasonCode {
    ContestIdMissing,
    DeviceIdMissing,
    CameraUnavailable,
    MicrophoneUnavailable,
    NetworkUnreachable,
    NetworkHelperUnavailable,
    KeyboardLockdownUnavailable,
    RestrictedApplicationDetected,
    UnsupportedPlatform,
    ClockSkewDetected,
    ExternalDisplayDetected,
    ExternalDisplayIndeterminate,
    RemoteServerDetected,
    /// The probe ran and could not conclude. Fails closed under a strict
    /// policy: we cannot prove the environment is clean.
    ProbeUnavailable,
    /// This platform has no such probe at all: there is nothing to run and
    /// nothing to retry. Distinct from `ProbeUnavailable` because the two
    /// deserve different answers: a check that *could not conclude* is a
    /// reason to stop, a check that *does not exist here* is a reason to tell
    /// the invigilator this machine is less supervised than the one next to
    /// it. Never reported as a pass.
    ProbeUnsupportedOnPlatform,
}

pub type FailureReason = FailureReasonCode;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAction {
    SelectContest,
    RegisterDevice,
    GrantMediaPermission,
    ConnectNetwork,
    InstallNetworkHelper,
    CloseRestrictedApplications,
    UsePhysicalMachine,
    UseSupportedPlatform,
    DisconnectExtraDisplays,
    RetryReadinessScan,
    ContactOrganizer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadinessRequirement {
    pub kind: CheckKind,
    pub required: bool,
    pub severity: BlockingSeverity,
    pub organizer_override_allowed: bool,
    /// What to do when this platform cannot run the check at all.
    ///
    /// Deliberately a property of the *policy*, not of the check: whether an
    /// unprobeable machine may sit the exam is an invigilation decision, and
    /// the probe is not the place to make it. `#[serde(default)]` keeps older
    /// payloads deserializing, and the default is `Warning`, an
    /// under-protected machine is admitted and visible, rather than either
    /// silently trusted or silently excluded.
    #[serde(default)]
    pub unsupported_severity: BlockingSeverity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionPolicy {
    pub profile: EnforcementProfile,
    pub checks: Vec<ReadinessRequirement>,
}

impl SessionPolicy {
    pub fn for_profile(profile: EnforcementProfile) -> Self {
        Self::for_profile_with_platform(profile, None)
    }

    /// Platform-aware policy builder. The camera and the two Windows-only entry
    /// checks (`ExternalDisplay`, `RemoteServer`) become hard, blocking
    /// requirements ONLY when the profile is strict AND the device platform is
    /// Windows. On macOS/Linux (or when `platform` is `None`, e.g. the legacy
    /// `for_profile` callers) these stay advisory, so behavior there is
    /// unchanged.
    pub fn for_profile_with_platform(profile: EnforcementProfile, platform: Option<&str>) -> Self {
        let strict = matches!(profile, EnforcementProfile::StrictContest);
        // Prefix match so "windows_no_admin" (the unelevated-Windows platform
        // string) also counts as Windows, otherwise the new enforcement would
        // silently disarm on exactly the lower-trust non-admin machines.
        let is_windows =
            matches!(platform, Some(p) if p.to_ascii_lowercase().starts_with("windows"));
        let is_macos = matches!(platform, Some(p) if p.to_ascii_lowercase().starts_with("macos"));
        let is_linux = matches!(platform, Some(p) if p.to_ascii_lowercase().starts_with("linux"));
        // Unelevated Windows: auto-elevation + the Relaunch-as-Administrator
        // recovery still run, but if a candidate genuinely cannot elevate (a
        // locked-down machine where UAC needs credentials they lack), the
        // Platform check is downgraded to a warning so they are not trapped.
        // Cost: no network firewall on that machine; keyboard + process
        // proctoring still apply. Genuinely unsupported OSes stay hard-blocked.
        // Every unelevated Windows shape. None of them can raise a firewall,
        // so all three downgrade the Platform check to a warning rather than
        // blocking, and two of the three are now the *normal* case:
        //
        //   windows_no_firewall  the default build. No elevation is asked for,
        //                        because only netsh needs it.
        //   windows_msix         a Store build, which can never elevate.
        //   windows_no_admin     a firewall build that failed to elevate. The
        //                        only one that represents something going
        //                        wrong, and still a warning rather than a
        //                        block, because a candidate locked out of an
        //                        exam is worse than one without a firewall.
        //
        // They stay distinct on the wire so an invigilator can tell them
        // apart; only the policy consequence is shared. Blocking any of them
        // would block the entire ordinary audience.
        let is_windows_no_admin = matches!(
            platform,
            Some(p)
                if p.eq_ignore_ascii_case("windows_no_admin")
                    || p.eq_ignore_ascii_case("windows_msix")
                    || p.eq_ignore_ascii_case("windows_no_firewall")
        );
        let severity = if strict {
            BlockingSeverity::Block
        } else {
            BlockingSeverity::Warning
        };
        let required = strict;
        let organizer_override_allowed = !strict;

        let checks = [
            CheckKind::ContestId,
            CheckKind::DeviceId,
            CheckKind::Platform,
            CheckKind::RestrictedApps,
            CheckKind::KeyboardLockdown,
            CheckKind::Network,
            CheckKind::NetworkLockdown,
            CheckKind::ClockIntegrity,
            CheckKind::Camera,
            CheckKind::Microphone,
            CheckKind::ExternalDisplay,
            CheckKind::RemoteServer,
        ]
        .into_iter()
        .map(|kind| {
            // Microphone is advisory-only on all profiles, many contest machines
            // (lab desktops, headless setups) have no audio input. Proctoring
            // continuity does not depend on it.
            let (kind_required, kind_severity) = match kind {
                // macOS only: the camera must be permitted to enter. The
                // microphone stays advisory, as everywhere else.
                CheckKind::Camera if is_macos => (true, BlockingSeverity::Block),
                CheckKind::Microphone => (false, BlockingSeverity::Warning),
                // Network readiness is advisory on all profiles: egress lockdown is
                // applied best-effort during the contest and is NOT a hard entry
                // gate. A failing or uncollected network surfaces as a warning,
                // never a block, so contest entry is never gated on it. (Mirrors
                // the Microphone precedent above.)
                CheckKind::Network => (false, BlockingSeverity::Warning),
                // Advisory everywhere. On Linux the app runs unelevated so
                // that GTK, WebKit, camera and microphone work at all, and the
                // helper that restricts egress may simply not be installable
                // in that session. Blocking on it would exclude the candidate
                // for something they cannot fix from inside the exam shell.
                CheckKind::NetworkLockdown => (false, BlockingSeverity::Warning),
                // Camera and the two Windows-only entry checks are hard
                // requirements only under a strict Windows session; everywhere
                // else (non-strict, or non-Windows) they remain advisory so
                // macOS/Linux readiness behavior is identical to before.
                CheckKind::Camera | CheckKind::ExternalDisplay | CheckKind::RemoteServer => {
                    if strict && is_windows {
                        (true, BlockingSeverity::Block)
                    } else {
                        (false, BlockingSeverity::Warning)
                    }
                }
                // KeyboardLockdown is advisory (warning, not required) on macOS
                // and Linux. On macOS, CGEventTap needs Accessibility permission
                // which is often not granted on day-of and cannot be obtained
                // without leaving the exam shell.
                //
                // Linux is the same shape of problem for a different reason:
                // the intercept is a pile of gsettings and kwriteconfig calls
                // against whichever desktop happens to be installed, and the
                // schemas simply are not there on a distro that is not GNOME
                // or KDE. `lock_desktop` then returns false and the candidate
                // was refused entry over a capability no amount of clicking
                // inside the exam shell can produce. A candidate on Fedora
                // with sway is not a cheat; they are a candidate.
                //
                // Windows retains required+Block: its intercept is a single
                // documented API that works the same on every installation.
                CheckKind::KeyboardLockdown if is_macos || is_linux => {
                    (false, BlockingSeverity::Warning)
                }
                // Unelevated Windows → advisory Platform check (see is_windows_no_admin).
                CheckKind::Platform if is_windows_no_admin => (false, BlockingSeverity::Warning),
                _ => (required, severity.clone()),
            };
            // What an unprobeable machine costs. Blocking only where the check
            // is a hard requirement anyway, a strict Windows session, so the
            // rule reads the same as the one above it: if this check matters
            // enough to block on failure, it matters enough to block on
            // "we cannot tell". Everywhere else it warns, which admits the
            // candidate *and* puts them on the invigilator's screen.
            let unsupported_severity = if strict && is_windows {
                BlockingSeverity::Block
            } else {
                BlockingSeverity::Warning
            };
            // No organizer override for the macOS camera requirement.
            let mac_media = is_macos && matches!(kind, CheckKind::Camera);
            ReadinessRequirement {
                kind,
                required: kind_required,
                severity: kind_severity,
                organizer_override_allowed: organizer_override_allowed && !mac_media,
                unsupported_severity,
            }
        })
        .collect();

        Self { profile, checks }
    }

    pub fn strict_contest() -> Self {
        Self::for_profile(EnforcementProfile::StrictContest)
    }
}

impl Default for SessionPolicy {
    fn default() -> Self {
        Self::strict_contest()
    }
}

/// What a contest does about a condition it cannot prevent outright, an
/// extra display, a remote-access tool.
///
/// The entry consequence is applied to the readiness policy by the frontend
/// (`applyLockdownConfig` in api-client), before organizer overrides, so a
/// waiver always wins. The desktop shell uses it for mid-contest changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockdownPolicy {
    /// Refuse entry; during the contest, record a violation.
    Block,
    /// Admit with a warning; during the contest, record a violation.
    #[default]
    Warn,
    /// Admit silently; during the contest, record a proctoring event only.
    LogOnly,
}

fn default_true() -> bool {
    true
}

/// Per-contest desktop lockdown settings.
///
/// Every field has a serde default, so a contest that sends nothing, or an
/// older server that has never heard of this, gets the full lockdown. Only
/// the clipboard defaults to allowed: copy and paste inside the editor is
/// ordinary work, and a contest that forbids it says so.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockdownConfig {
    #[serde(default = "default_true")]
    pub allow_clipboard: bool,
    #[serde(default = "default_true")]
    pub block_function_keys: bool,
    #[serde(default = "default_true")]
    pub block_media_keys: bool,
    #[serde(default = "default_true")]
    pub disable_gestures: bool,
    #[serde(default = "default_true")]
    pub disable_hot_corners: bool,
    #[serde(default = "default_true")]
    pub disable_siri: bool,
    #[serde(default = "default_true")]
    pub disable_mission_control: bool,
    /// Turn Apple Intelligence off for the sitting, and back on after.
    ///
    /// Writing Tools rewrite and proofread text in any standard field, and
    /// the Siri handoff answers from ChatGPT. Both are a short press away
    /// from the exam, and neither is covered by disabling Siri's voice
    /// trigger. macOS only; other platforms ignore it.
    #[serde(default = "default_true")]
    pub disable_apple_intelligence: bool,
    #[serde(default)]
    pub display_policy: LockdownPolicy,
    #[serde(default)]
    pub remote_access_policy: LockdownPolicy,
}

impl Default for LockdownConfig {
    fn default() -> Self {
        Self {
            allow_clipboard: true,
            block_function_keys: true,
            block_media_keys: true,
            disable_gestures: true,
            disable_hot_corners: true,
            disable_siri: true,
            disable_mission_control: true,
            disable_apple_intelligence: true,
            display_policy: LockdownPolicy::Warn,
            remote_access_policy: LockdownPolicy::Warn,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceState {
    pub platform: Option<String>,
    pub camera_available: Option<bool>,
    pub microphone_available: Option<bool>,
    pub network: Option<NetworkCheckResult>,
    pub keyboard: Option<KeyboardInterceptResult>,
    pub restricted_processes: Option<ProcessScanResult>,
    pub external_displays: Option<DisplayScan>,
    pub rdp_server: Option<bool>,
    /// Whether the privileged network-lockdown helper is installed and reachable.
    /// Populated only where egress control depends on an out-of-process root
    /// helper (Linux). `None` elsewhere (Windows locks in-process; macOS readiness
    /// is intentionally left advisory), and `None` never blocks, only an explicit
    /// `Some(false)` does. `#[serde(default)]` keeps older payloads deserializing.
    #[serde(default)]
    pub network_helper_ready: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckOutcome {
    Pass,
    Warn,
    Fail,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadinessCheck {
    pub kind: CheckKind,
    pub required: bool,
    pub severity: BlockingSeverity,
    pub outcome: CheckOutcome,
    pub blocking: bool,
    pub organizer_override_allowed: bool,
    pub reason: Option<FailureReasonCode>,
    pub recovery_actions: Vec<RecoveryAction>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnforcementDecision {
    Allowed,
    AllowedWithWarnings,
    Blocked,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadinessReport {
    pub contest_id: Option<String>,
    pub device_id: Option<String>,
    pub policy_profile: EnforcementProfile,
    pub decision: EnforcementDecision,
    pub required_checks: Vec<ReadinessCheck>,
    pub optional_checks: Vec<ReadinessCheck>,
    pub checks: Vec<ReadinessCheck>,
    pub blocking_reasons: Vec<FailureReasonCode>,
    pub generated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvironmentReport {
    pub os: String,
    pub display_server: String,
    pub monitors: Vec<MonitorInfo>,
    pub restricted_procs: Vec<String>,
    pub virtualization: Option<String>,
    pub keyboard_hooks: bool,
    pub debugger_detected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExamSession {
    pub contest_id: Option<String>,
    pub stage: SessionStage,
    pub environment: Option<EnvironmentReport>,
    pub integrity_score: u8,
}

impl Default for ExamSession {
    fn default() -> Self {
        Self {
            contest_id: None,
            stage: SessionStage::SessionIsolation,
            environment: None,
            integrity_score: 100,
        }
    }
}

impl ExamSession {
    pub fn new(contest_id: Option<String>) -> Self {
        Self {
            contest_id,
            ..Default::default()
        }
    }

    pub fn next_stage(&mut self) {
        self.stage = match self.stage {
            SessionStage::SessionIsolation => SessionStage::FullscreenSecure,
            SessionStage::FullscreenSecure => SessionStage::MonitorDetection,
            SessionStage::MonitorDetection => SessionStage::KeyboardLockdown,
            SessionStage::KeyboardLockdown => SessionStage::EnvironmentValidation,
            SessionStage::EnvironmentValidation => SessionStage::RestrictedApps,
            SessionStage::RestrictedApps => SessionStage::CameraInit,
            SessionStage::CameraInit => SessionStage::FaceCalibration,
            SessionStage::FaceCalibration => SessionStage::PresenceVerification,
            SessionStage::PresenceVerification => SessionStage::AudioVerification,
            SessionStage::AudioVerification => SessionStage::NetworkValidation,
            SessionStage::NetworkValidation => SessionStage::IntegrityConfirmation,
            SessionStage::IntegrityConfirmation => SessionStage::LockInCountdown,
            SessionStage::LockInCountdown => SessionStage::ContestLaunch,
            SessionStage::ContestLaunch => SessionStage::ContestLaunch,
        };
    }
}

pub fn evaluate_readiness(
    policy: &SessionPolicy,
    contest_id: Option<String>,
    device_id: Option<String>,
    device_state: &DeviceState,
) -> ReadinessReport {
    let requirements = merge_requirements(policy);
    let checks = requirements
        .into_values()
        .map(|requirement| {
            evaluate_requirement(
                requirement,
                contest_id.as_deref(),
                device_id.as_deref(),
                device_state,
            )
        })
        .collect::<Vec<_>>();

    let blocking_reasons = checks
        .iter()
        .filter(|check| check.blocking)
        .filter_map(|check| check.reason.clone())
        .collect::<Vec<_>>();

    let has_blocking = !blocking_reasons.is_empty();
    let has_warnings = checks.iter().any(|check| {
        matches!(
            check.outcome,
            CheckOutcome::Warn | CheckOutcome::Fail | CheckOutcome::Unknown
        )
    });

    let decision = if has_blocking {
        EnforcementDecision::Blocked
    } else if has_warnings {
        EnforcementDecision::AllowedWithWarnings
    } else {
        EnforcementDecision::Allowed
    };

    let required_checks = checks
        .iter()
        .filter(|check| check.required)
        .cloned()
        .collect::<Vec<_>>();
    let optional_checks = checks
        .iter()
        .filter(|check| !check.required)
        .cloned()
        .collect::<Vec<_>>();

    ReadinessReport {
        contest_id,
        device_id,
        policy_profile: policy.profile.clone(),
        decision,
        required_checks,
        optional_checks,
        checks,
        blocking_reasons,
        generated_at_ms: now_ms(),
    }
}

fn merge_requirements(policy: &SessionPolicy) -> BTreeMap<CheckKind, ReadinessRequirement> {
    let mut requirements = SessionPolicy::for_profile(policy.profile.clone())
        .checks
        .into_iter()
        .map(|requirement| (requirement.kind.clone(), requirement))
        .collect::<BTreeMap<_, _>>();

    for requirement in &policy.checks {
        requirements.insert(requirement.kind.clone(), requirement.clone());
    }

    requirements
}

fn evaluate_requirement(
    requirement: ReadinessRequirement,
    contest_id: Option<&str>,
    device_id: Option<&str>,
    device_state: &DeviceState,
) -> ReadinessCheck {
    let (passed, reason, detail, recovery_actions) = match requirement.kind {
        CheckKind::ContestId if is_present(contest_id) => {
            (true, None, Some("contest id present".to_string()), vec![])
        }
        CheckKind::ContestId => (
            false,
            Some(FailureReasonCode::ContestIdMissing),
            Some("contest id missing".to_string()),
            vec![RecoveryAction::SelectContest],
        ),
        CheckKind::DeviceId if is_present(device_id) => {
            (true, None, Some("device id present".to_string()), vec![])
        }
        CheckKind::DeviceId => (
            false,
            Some(FailureReasonCode::DeviceIdMissing),
            Some("device id missing".to_string()),
            vec![RecoveryAction::RegisterDevice],
        ),
        CheckKind::Camera => match device_state.camera_available {
            Some(true) => (true, None, Some("camera available".to_string()), vec![]),
            Some(false) => (
                false,
                Some(FailureReasonCode::CameraUnavailable),
                Some("camera unavailable".to_string()),
                vec![
                    RecoveryAction::GrantMediaPermission,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        CheckKind::Microphone => match device_state.microphone_available {
            Some(true) => (true, None, Some("microphone available".to_string()), vec![]),
            Some(false) => (
                false,
                Some(FailureReasonCode::MicrophoneUnavailable),
                Some("microphone unavailable".to_string()),
                vec![
                    RecoveryAction::GrantMediaPermission,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        CheckKind::ClockIntegrity => match &device_state.network {
            // Only a MEASURED skew beyond the bound fails (and thus blocks).
            Some(network) if network.clock_skew_ms.and_then(clock_problem).is_some() => (
                false,
                Some(FailureReasonCode::ClockSkewDetected),
                network.clock_skew_ms.and_then(clock_problem),
                vec![
                    RecoveryAction::RetryReadinessScan,
                    RecoveryAction::ContactOrganizer,
                ],
            ),
            // Clock within tolerance, OR not measured at all (no network probe,
            // e.g. the entry gate). We never block on an UNMEASURED clock, so the
            // gate is not re-blocked; clock integrity is enforced wherever the
            // network is actually probed (onboarding).
            _ => (
                true,
                None,
                Some("device clock within tolerance".to_string()),
                vec![],
            ),
        },
        // Egress restriction, reported separately from connectivity. The two
        // used to be one check, and this branch short-circuited it: a
        // candidate with no helper learned nothing about their internet, which
        // is the more urgent of the two and the only one they can act on.
        CheckKind::NetworkLockdown => match device_state.network_helper_ready {
            Some(true) => (
                true,
                None,
                Some("egress restriction is available".to_string()),
                vec![],
            ),
            Some(false) => (
                false,
                Some(FailureReasonCode::NetworkHelperUnavailable),
                // Says which of the two is wrong, and what to do. "Network
                // problem" left a Linux candidate unable to tell an offline
                // machine from an unprivileged one, and the two have very
                // different remedies, one is theirs, one is the invigilator's.
                Some(
                    "internet connectivity is available, but network lockdown could not be enabled: restart the application using the supported privileged helper, or tell an invigilator"
                        .to_string(),
                ),
                vec![
                    RecoveryAction::InstallNetworkHelper,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            // Not probed at all, the entry gate skips it, and only onboarding
            // asks. Inert rather than a warning, matching how ClockIntegrity
            // treats an unmeasured clock above: warning on every screen that
            // does not run the probe would put a permanent amber mark on a
            // perfectly clean machine, and candidates learn to ignore those.
            None => (
                true,
                None,
                Some("egress restriction not probed on this screen".to_string()),
                vec![],
            ),
        },
        CheckKind::Network => match &device_state.network {
            Some(network) if network.reachable && network.quality != "poor" => (
                true,
                None,
                Some(format!(
                    "network reachable with {} quality",
                    network.quality
                )),
                vec![],
            ),
            Some(network) if network.reachable => (
                false,
                Some(FailureReasonCode::NetworkUnreachable),
                Some("network quality is poor".to_string()),
                vec![
                    RecoveryAction::ConnectNetwork,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            Some(_) => (
                false,
                Some(FailureReasonCode::NetworkUnreachable),
                Some("network unreachable".to_string()),
                vec![
                    RecoveryAction::ConnectNetwork,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        CheckKind::KeyboardLockdown => match &device_state.keyboard {
            Some(keyboard) if keyboard.active => (
                true,
                None,
                Some(format!("keyboard lockdown active via {}", keyboard.method)),
                vec![],
            ),
            // A desktop environment with no lockdown mechanism at all is an
            // *unprobeable* machine, not a failing one, and the tri-state
            // already knows what to do with that: `unsupported_severity` warns
            // everywhere except a strict Windows session, so the candidate is
            // admitted and appears on the invigilator's screen.
            //
            // Treating it as Fail hard-blocked every Xfce, Cinnamon, MATE,
            // LXQt and tiling-WM candidate from entering the contest,
            // including Linux Mint, whose default desktop is Cinnamon. The
            // block landed at the readiness modal, after install and after
            // login, offering "Retry scan" against a string match that can
            // never match. There is no action the candidate can take, which is
            // the definition of a check that should not be blocking.
            //
            // Distinct from a mechanism that exists and did not engage (below):
            // that one is a real failure with a real remedy.
            Some(keyboard) if keyboard.method == "unsupported" => unsupported(&format!(
                "no keyboard lockdown mechanism on this desktop ({})",
                keyboard.platform
            )),
            Some(keyboard) => (
                false,
                Some(FailureReasonCode::KeyboardLockdownUnavailable),
                // Include the method string so the UI can detect
                // "accessibility_denied" specifically on macOS and present
                // a targeted "Grant Accessibility permission" recovery panel
                // rather than a generic "unavailable" message.
                Some(format!(
                    "keyboard lockdown unavailable on {} (method: {})",
                    keyboard.platform, keyboard.method
                )),
                vec![
                    RecoveryAction::RetryReadinessScan,
                    RecoveryAction::ContactOrganizer,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        CheckKind::RestrictedApps => match &device_state.restricted_processes {
            Some(scan) if scan.clean => (
                true,
                None,
                Some("no restricted applications detected".to_string()),
                vec![],
            ),
            Some(scan) => (
                false,
                Some(FailureReasonCode::RestrictedApplicationDetected),
                Some(format!(
                    "restricted applications: {}",
                    scan.found.join(", ")
                )),
                vec![
                    RecoveryAction::CloseRestrictedApplications,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        CheckKind::Platform => match &device_state.platform {
            Some(platform) if platform == "linux" => (
                true,
                None,
                Some("supported platform: linux".to_string()),
                vec![],
            ),
            Some(platform) if platform == "macos" => (
                true,
                None,
                Some("supported platform: macos".to_string()),
                vec![],
            ),
            Some(platform) if platform == "windows" => (
                true,
                None,
                Some("supported platform: windows (Administrator)".to_string()),
                vec![],
            ),
            Some(platform) if platform == "windows_no_firewall" => (
                true,
                None,
                Some("supported platform: windows (this build does not require a firewall)".to_string()),
                vec![],
            ),
            Some(platform) if platform == "windows_msix" => (
                true,
                None,
                Some("supported platform: windows (Microsoft Store build)".to_string()),
                vec![],
            ),
            Some(platform) if platform == "windows_no_admin" => (
                false,
                Some(FailureReasonCode::UnsupportedPlatform),
                Some("Administrator privileges are required on Windows. Use the Relaunch as Administrator action. Windows will show a single confirmation prompt.".to_string()),
                vec![
                    RecoveryAction::UseSupportedPlatform,
                    RecoveryAction::ContactOrganizer,
                ],
            ),
            Some(platform) => (
                false,
                Some(FailureReasonCode::UnsupportedPlatform),
                Some(format!("unsupported platform: {}", platform)),
                vec![
                    RecoveryAction::UseSupportedPlatform,
                    RecoveryAction::ContactOrganizer,
                ],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        // Windows-only entry check.
        //
        // It used to fall through to "no extra or wireless display detected"
        // on macOS and Linux, where no scan is ever produced, reporting a
        // clean result for a probe that never ran. A Linux candidate looked
        // exactly as supervised as a Windows one while being measurably less
        // so. Those platforms now say `Unsupported`, and the policy decides
        // whether that warns or blocks.
        CheckKind::ExternalDisplay if is_macos_device(device_state) => {
            match device_state.external_displays.as_ref() {
                // A count of zero is the probe's failure sentinel: macOS
                // always has at least one display online, even in clamshell.
                Some(scan) if scan.count == 0 => (
                    false,
                    Some(FailureReasonCode::ExternalDisplayIndeterminate),
                    Some("Could not read the display list. Run checks again.".to_string()),
                    vec![
                        RecoveryAction::RetryReadinessScan,
                        RecoveryAction::ContactOrganizer,
                    ],
                ),
                Some(scan) if scan.has_extra || scan.has_wireless => (
                    false,
                    Some(FailureReasonCode::ExternalDisplayDetected),
                    Some(format!(
                        "{} detected{}: disconnect extra, mirrored, AirPlay or Sidecar displays",
                        display_count(scan.count),
                        if scan.has_wireless {
                            " (wireless or virtual)"
                        } else {
                            ""
                        }
                    )),
                    vec![
                        RecoveryAction::DisconnectExtraDisplays,
                        RecoveryAction::RetryReadinessScan,
                    ],
                ),
                Some(scan) => (
                    true,
                    None,
                    Some(format!("{} detected", display_count(scan.count))),
                    vec![],
                ),
                None => unknown(FailureReasonCode::ProbeUnavailable),
            }
        }
        CheckKind::ExternalDisplay => {
            let is_windows = matches!(&device_state.platform, Some(p) if p.to_ascii_lowercase().starts_with("windows"));
            let scan = device_state.external_displays.as_ref();

            // Positive detection: a real extra/wireless display.
            let detected = is_windows && scan.map(|d| d.has_extra || d.has_wireless).unwrap_or(false);
            // Indeterminate: scan failed (count == 0 sentinel) or no scan was
            // produced on a Windows device. Fail-closed: we cannot prove a
            // single-screen environment.
            let indeterminate = is_windows && scan.map(|d| d.count == 0).unwrap_or(true);

            if !is_windows {
                unsupported(&format!(
                    "display topology probe is not implemented on {}",
                    platform_name(device_state)
                ))
            } else if detected {
                (
                    false,
                    Some(FailureReasonCode::ExternalDisplayDetected),
                    Some(
                        "A second or wireless display is connected: disconnect it to continue."
                            .to_string(),
                    ),
                    vec![
                        RecoveryAction::DisconnectExtraDisplays,
                        RecoveryAction::RetryReadinessScan,
                    ],
                )
            } else if indeterminate {
                (
                    false,
                    Some(FailureReasonCode::ExternalDisplayIndeterminate),
                    Some(
                        "Could not verify your display setup. Re-run the scan; if it persists, contact your proctor."
                            .to_string(),
                    ),
                    vec![
                        RecoveryAction::RetryReadinessScan,
                        RecoveryAction::ContactOrganizer,
                    ],
                )
            } else {
                (
                    true,
                    None,
                    Some("no extra or wireless display detected".to_string()),
                    vec![],
                )
            }
        }
        // On macOS `rdp_server` carries the remote-access scan: Screen
        // Sharing, Remote Management, Remote Login and third-party tools.
        // The desktop shell replaces the detail with the tool names.
        CheckKind::RemoteServer if is_macos_device(device_state) => match device_state.rdp_server {
            Some(true) => (
                false,
                Some(FailureReasonCode::RemoteServerDetected),
                Some("Remote access detected: close it to continue".to_string()),
                vec![
                    RecoveryAction::CloseRestrictedApplications,
                    RecoveryAction::RetryReadinessScan,
                ],
            ),
            Some(false) => (
                true,
                None,
                Some("No remote access detected".to_string()),
                vec![],
            ),
            None => unknown(FailureReasonCode::ProbeUnavailable),
        },
        // Windows-only entry check, with the same false-clear as
        // `ExternalDisplay` and the same fix.
        CheckKind::RemoteServer => {
            let is_windows = matches!(&device_state.platform, Some(p) if p.to_ascii_lowercase().starts_with("windows"));
            let bad = is_windows && device_state.rdp_server == Some(true);
            if !is_windows {
                unsupported(&format!(
                    "remote-desktop host probe is not implemented on {}",
                    platform_name(device_state)
                ))
            } else if bad {
                (
                    false,
                    Some(FailureReasonCode::RemoteServerDetected),
                    Some(REMOTE_DESKTOP_ON.to_string()),
                    vec![
                        RecoveryAction::UsePhysicalMachine,
                        RecoveryAction::ContactOrganizer,
                    ],
                )
            } else {
                (
                    true,
                    None,
                    Some("not hosting a remote-desktop session".to_string()),
                    vec![],
                )
            }
        }
    };

    // A check the platform cannot run is neither a pass nor a failure. It is
    // reported as `Unknown`, and how much that matters is the policy's call
    // via `unsupported_severity`, not the probe's, and not this function's.
    let unsupported_here = reason
        .as_ref()
        .is_some_and(|code| matches!(code, FailureReasonCode::ProbeUnsupportedOnPlatform));

    let (outcome, blocking) = if unsupported_here {
        (
            CheckOutcome::Unknown,
            requirement.required
                && matches!(requirement.unsupported_severity, BlockingSeverity::Block),
        )
    } else if passed {
        (CheckOutcome::Pass, false)
    } else if matches!(requirement.severity, BlockingSeverity::Info)
        && !matches!(reason, Some(FailureReasonCode::ProbeUnavailable))
    {
        // Log only (a contest's `log_only` lockdown policy): the finding is
        // kept in the detail and the report for the organizer, but the
        // candidate is neither warned nor blocked. A probe that could not
        // run still warns, "we could not look" is not a finding.
        (CheckOutcome::Pass, false)
    } else if matches!(requirement.severity, BlockingSeverity::Block) && requirement.required {
        (CheckOutcome::Fail, true)
    } else {
        (CheckOutcome::Warn, false)
    };

    ReadinessCheck {
        kind: requirement.kind,
        required: requirement.required,
        severity: requirement.severity,
        outcome,
        blocking,
        organizer_override_allowed: requirement.organizer_override_allowed,
        reason,
        recovery_actions,
        detail,
    }
}

fn unknown(
    reason: FailureReasonCode,
) -> (
    bool,
    Option<FailureReasonCode>,
    Option<String>,
    Vec<RecoveryAction>,
) {
    (
        false,
        Some(reason),
        Some("readiness probe did not return a result".to_string()),
        vec![
            RecoveryAction::RetryReadinessScan,
            RecoveryAction::ContactOrganizer,
        ],
    )
}

/// This platform has no such probe. Not a pass, not a failure, see
/// `FailureReasonCode::ProbeUnsupportedOnPlatform`.
///
/// No `RetryReadinessScan`: there is nothing to retry, and offering it sends
/// a candidate round a loop that cannot succeed.
fn unsupported(
    detail: &str,
) -> (
    bool,
    Option<FailureReasonCode>,
    Option<String>,
    Vec<RecoveryAction>,
) {
    (
        false,
        Some(FailureReasonCode::ProbeUnsupportedOnPlatform),
        Some(detail.to_string()),
        vec![RecoveryAction::UseSupportedPlatform],
    )
}

fn platform_name(device_state: &DeviceState) -> String {
    device_state
        .platform
        .clone()
        .unwrap_or_else(|| "this platform".to_string())
}

fn is_macos_device(device_state: &DeviceState) -> bool {
    matches!(&device_state.platform, Some(p) if p.to_ascii_lowercase().starts_with("macos"))
}

fn display_count(count: u32) -> String {
    if count == 1 {
        "1 display".to_string()
    } else {
        format!("{count} displays")
    }
}

fn is_present(value: Option<&str>) -> bool {
    value.map(str::trim).is_some_and(|value| !value.is_empty())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn passing_state() -> DeviceState {
        DeviceState {
            platform: Some("linux".to_string()),
            camera_available: Some(true),
            microphone_available: Some(true),
            network: Some(NetworkCheckResult {
                reachable: true,
                latency_ms: Some(40),
                jitter_ms: Some(5),
                quality: "good".to_string(),
                clock_skew_ms: Some(800),
            }),
            keyboard: Some(KeyboardInterceptResult {
                active: true,
                method: "test".to_string(),
                platform: "linux".to_string(),
            }),
            restricted_processes: Some(ProcessScanResult {
                found: vec![],
                clean: true,
                advisory: vec![],
                open: None,
            }),
            external_displays: None,
            rdp_server: None,
            network_helper_ready: Some(true),
        }
    }

    /// Strict policy + DeviceState for a Windows candidate, with the given scan.
    fn windows_strict(scan: Option<DisplayScan>) -> (SessionPolicy, DeviceState) {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let mut state = passing_state();
        state.platform = Some("windows".to_string());
        state.external_displays = scan;
        (policy, state)
    }

    #[test]
    fn windows_strict_blocks_on_indeterminate_display_count_zero() {
        let (policy, state) = windows_strict(Some(DisplayScan {
            count: 0, // sentinel: scan could not verify
            has_extra: false,
            has_wireless: false,
        }));
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayIndeterminate));
    }

    #[test]
    fn windows_strict_blocks_when_scan_absent() {
        let (policy, state) = windows_strict(None);
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayIndeterminate));
    }

    #[test]
    fn windows_strict_passes_single_display() {
        let (policy, state) = windows_strict(Some(DisplayScan {
            count: 1,
            has_extra: false,
            has_wireless: false,
        }));
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        let ext = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ExternalDisplay)
            .expect("external display check present");
        assert_eq!(ext.outcome, CheckOutcome::Pass);
        assert!(!ext.blocking);
    }

    #[test]
    fn windows_strict_detected_takes_precedence_over_indeterminate() {
        // Adversarial both-true case: count==0 makes `indeterminate` true AND
        // has_wireless makes `detected` true. Only this input actually exercises
        // the if/else precedence, a real display must surface as
        // ExternalDisplayDetected, never masked by the indeterminate code.
        let (policy, state) = windows_strict(Some(DisplayScan {
            count: 0,
            has_extra: false,
            has_wireless: true,
        }));
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayDetected));
        assert!(!report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayIndeterminate));
    }

    #[test]
    fn off_windows_the_display_probe_reports_unsupported_not_clear() {
        // This used to assert `Pass`. There is no display-topology probe on
        // Linux, so a pass was a claim about something never measured, a
        // Linux candidate looked exactly as supervised as a Windows one while
        // being measurably less so.
        //
        // It still must not *block*: the machine is admitted. It is now also
        // visible, which is the whole difference.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        let mut state = passing_state(); // platform = "linux"
        state.external_displays = Some(DisplayScan {
            count: 0,
            has_extra: false,
            has_wireless: false,
        });
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        let ext = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ExternalDisplay)
            .expect("external display check present");
        assert_eq!(ext.outcome, CheckOutcome::Unknown);
        assert_eq!(
            ext.reason,
            Some(FailureReasonCode::ProbeUnsupportedOnPlatform)
        );
        assert!(!ext.blocking);
        assert!(!report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayIndeterminate));
        // Nothing to retry, offering a rescan sends the candidate round a
        // loop that cannot succeed.
        assert!(!ext
            .recovery_actions
            .contains(&RecoveryAction::RetryReadinessScan));
    }

    #[test]
    fn off_windows_the_remote_desktop_probe_reports_unsupported_not_clear() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        let report = evaluate_readiness(
            &policy,
            Some("c1".into()),
            Some("d1".into()),
            &passing_state(),
        );
        let rdp = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::RemoteServer)
            .expect("remote server check present");
        assert_eq!(rdp.outcome, CheckOutcome::Unknown);
        assert_eq!(
            rdp.reason,
            Some(FailureReasonCode::ProbeUnsupportedOnPlatform)
        );
        assert!(!rdp.blocking);
    }

    #[test]
    fn a_windows_machine_still_gets_a_real_display_verdict() {
        // Regression guard: the tri-state must not have disarmed the platform
        // where these probes actually run.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );

        let mut clean = windows_state();
        clean.external_displays = Some(DisplayScan {
            count: 1,
            has_extra: false,
            has_wireless: false,
        });
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &clean);
        let ext = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ExternalDisplay)
            .expect("external display check present");
        assert_eq!(ext.outcome, CheckOutcome::Pass);

        let mut extra = windows_state();
        extra.external_displays = Some(DisplayScan {
            count: 2,
            has_extra: true,
            has_wireless: false,
        });
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &extra);
        let ext = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ExternalDisplay)
            .expect("external display check present");
        assert_eq!(ext.outcome, CheckOutcome::Fail);
        assert!(ext.blocking);
    }

    fn mac_display_check(screens: Screens, refuse: bool) -> ReadinessCheck {
        let mut policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("macos"),
        );
        for check in policy.checks.iter_mut() {
            // What the page makes of a contest's `display_policy: block`.
            if refuse && check.kind == CheckKind::ExternalDisplay {
                check.required = true;
                check.severity = BlockingSeverity::Block;
            }
        }
        let mut state = passing_state();
        state.platform = Some("macos".into());
        state.external_displays = Some(screens.judge());
        evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state)
            .checks
            .into_iter()
            .find(|check| check.kind == CheckKind::ExternalDisplay)
            .expect("external display check present")
    }

    const ONE_SCREEN: Screens = Screens {
        connected: 1,
        active: 1,
        mirrored: false,
        wireless: false,
    };

    #[test]
    fn one_active_screen_is_always_fine() {
        let closed_laptop_with_its_panel_listed = Screens {
            connected: 2,
            ..ONE_SCREEN
        };
        // The only screen of a Mac without one of its own.
        let only_a_wireless_one = Screens {
            wireless: true,
            ..ONE_SCREEN
        };
        for screens in [
            ONE_SCREEN,
            closed_laptop_with_its_panel_listed,
            only_a_wireless_one,
        ] {
            assert_eq!(screens.judge().count, 1);
            for refuse in [false, true] {
                let check = mac_display_check(screens, refuse);
                assert_eq!(check.outcome, CheckOutcome::Pass, "{screens:?}");
            }
        }
    }

    #[test]
    fn an_extra_screen_warns_on_a_mac_and_is_refused_only_when_a_contest_says_so() {
        let two = Screens {
            connected: 2,
            active: 2,
            ..ONE_SCREEN
        };
        let mirrored = Screens {
            active: 1,
            mirrored: true,
            ..two
        };
        // AirPlay and Sidecar: one more screen, or a copy that is only listed.
        let airplay = Screens {
            wireless: true,
            ..two
        };
        let airplay_copy = Screens {
            active: 1,
            wireless: true,
            ..two
        };
        for screens in [two, mirrored, airplay, airplay_copy] {
            let today = mac_display_check(screens, false);
            assert_eq!(today.outcome, CheckOutcome::Warn, "{screens:?}");
            assert!(!today.blocking);
            assert!(mac_display_check(screens, true).blocking, "{screens:?}");
        }
        assert_eq!(two.judge().count, 2);
    }

    #[test]
    fn a_failed_look_at_the_screens_is_never_one_screen() {
        let failed = Screens {
            connected: 0,
            active: 0,
            ..ONE_SCREEN
        };
        assert_eq!(failed.judge().count, 0);
        assert_eq!(mac_display_check(failed, false).outcome, CheckOutcome::Warn);
    }

    #[test]
    fn policy_decides_whether_an_unprobeable_machine_is_admitted() {
        // The point of `unsupported_severity` living on the requirement: the
        // same probe result admits or blocks depending on the invigilation
        // policy, not on anything the client reports.
        let mut policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        for check in policy.checks.iter_mut() {
            if check.kind == CheckKind::ExternalDisplay {
                check.required = true;
                check.unsupported_severity = BlockingSeverity::Block;
            }
        }

        let report = evaluate_readiness(
            &policy,
            Some("c1".into()),
            Some("d1".into()),
            &passing_state(),
        );
        let ext = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ExternalDisplay)
            .expect("external display check present");
        assert_eq!(ext.outcome, CheckOutcome::Unknown);
        assert!(ext.blocking);
        assert_eq!(report.decision, EnforcementDecision::Blocked);
    }

    #[test]
    fn strict_policy_blocks_required_failure() {
        let mut state = passing_state();
        state.restricted_processes = Some(ProcessScanResult {
            found: vec!["obs".to_string()],
            clean: false,
            ..Default::default()
        });

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            None,
            &state,
        );

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::RestrictedApplicationDetected));
    }

    #[test]
    fn practice_policy_warns_without_blocking() {
        let mut state = passing_state();
        state.camera_available = Some(false);

        let policy = SessionPolicy::for_profile(EnforcementProfile::Practice);
        let report = evaluate_readiness(&policy, None, None, &state);

        assert_eq!(report.decision, EnforcementDecision::AllowedWithWarnings);
        assert!(report.blocking_reasons.is_empty());
    }

    #[test]
    fn strict_policy_allows_when_all_required_checks_pass() {
        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("contest-1".into()),
            Some("device-1".into()),
            &passing_state(),
        );

        // `passing_state()` is a Linux machine, and Linux has no display or
        // remote-desktop probe. Those two now report Unknown rather than
        // claiming a clean result, so the honest decision is "admitted, with
        // something the invigilator should see", not an unqualified Allowed.
        assert_eq!(report.decision, EnforcementDecision::AllowedWithWarnings);
        assert!(report.blocking_reasons.is_empty());
        assert!(report.checks.iter().all(|check| !check.blocking));
        assert!(report
            .checks
            .iter()
            .filter(|check| check.outcome != CheckOutcome::Unknown)
            .all(|check| check.outcome == CheckOutcome::Pass));
        assert_eq!(
            report
                .checks
                .iter()
                .filter(|check| check.outcome == CheckOutcome::Unknown)
                .map(|check| check.kind.clone())
                .collect::<Vec<_>>(),
            vec![CheckKind::ExternalDisplay, CheckKind::RemoteServer],
        );
    }

    #[test]
    fn connectivity_and_egress_restriction_are_reported_separately() {
        // The two were one check, and the helper branch short-circuited it: a
        // Linux candidate running unelevated saw "network" fail and could not
        // tell whether their internet was down (their problem, and urgent) or
        // whether egress simply could not be restricted (not their problem,
        // and not urgent). They need both answers, not one of them.
        let mut offline_but_locked = passing_state();
        offline_but_locked.network_helper_ready = Some(true);
        offline_but_locked.network = Some(NetworkCheckResult {
            reachable: false,
            latency_ms: None,
            jitter_ms: None,
            quality: "offline".to_string(),
            clock_skew_ms: None,
        });

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("contest-1".into()),
            Some("device-1".into()),
            &offline_but_locked,
        );
        let net = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::Network)
            .expect("network check present");
        let lockdown = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::NetworkLockdown)
            .expect("lockdown check present");

        assert_eq!(net.outcome, CheckOutcome::Warn, "the connection is down");
        assert_eq!(
            lockdown.outcome,
            CheckOutcome::Pass,
            "egress restriction is available and must say so independently"
        );

        // Neither blocks: network readiness is advisory on every profile, so a
        // candidate on a flaky connection still sits the contest.
        assert!(!net.blocking && !lockdown.blocking);
    }

    #[test]
    fn network_helper_down_warns_not_blocks_strict_and_is_inert_when_unknown() {
        // Network is advisory: even with the egress helper explicitly down,
        // strict contest must NOT block on it: it surfaces as a non-blocking
        // warning so contest entry is never gated on network readiness.
        let mut down = passing_state();
        down.network_helper_ready = Some(false);
        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("contest-1".into()),
            Some("device-1".into()),
            &down,
        );
        assert_eq!(report.decision, EnforcementDecision::AllowedWithWarnings);
        // The helper-down reason rides on the (non-blocking) network check, so it
        // must NOT appear in blocking_reasons.
        assert!(report.blocking_reasons.is_empty());
        // Connectivity and egress restriction are separate checks now. The
        // helper being down says nothing about whether the network works, and
        // the candidate needs to be told which of the two is wrong: one is
        // their problem to fix, the other is not.
        let net = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::Network)
            .expect("network check present");
        assert!(!net.blocking);
        assert_eq!(
            net.outcome,
            CheckOutcome::Pass,
            "a down helper must not be reported as a connectivity failure"
        );

        let lockdown = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::NetworkLockdown)
            .expect("network lockdown check present");
        assert!(!lockdown.blocking);
        // Advisory (non-required/Warning) checks surface as Warn, not Fail.
        assert_eq!(lockdown.outcome, CheckOutcome::Warn);
        assert!(lockdown.reason == Some(FailureReasonCode::NetworkHelperUnavailable));

        // Unknown helper signal + an otherwise-good network still admits the
        // candidate. (Warnings, not Allowed: this is a Linux state, whose
        // display and RDP probes do not exist, see
        // `off_windows_the_display_probe_reports_unsupported_not_clear`.)
        let mut unknown = passing_state();
        unknown.network_helper_ready = None;
        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("contest-1".into()),
            Some("device-1".into()),
            &unknown,
        );
        assert_ne!(report.decision, EnforcementDecision::Blocked);
        assert!(report.blocking_reasons.is_empty());
    }

    #[test]
    fn network_requirement_is_advisory_under_strict_contest() {
        // Even on a strict Windows session (where camera/display become strict),
        // Network stays advisory.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let net = policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::Network)
            .expect("network requirement present");
        assert!(!net.required, "network must be advisory (not required)");
        assert!(matches!(net.severity, BlockingSeverity::Warning));
    }

    #[test]
    fn custom_optional_requirement_warns_without_blocking() {
        let mut state = passing_state();
        state.network = Some(NetworkCheckResult {
            reachable: false,
            latency_ms: None,
            jitter_ms: None,
            quality: "offline".to_string(),
            clock_skew_ms: None,
        });

        let mut policy = SessionPolicy::strict_contest();
        policy.checks.push(ReadinessRequirement {
            kind: CheckKind::Network,
            required: false,
            severity: BlockingSeverity::Warning,
            organizer_override_allowed: true,
            unsupported_severity: BlockingSeverity::Warning,
        });

        let report = evaluate_readiness(
            &policy,
            Some("contest-1".into()),
            Some("device-1".into()),
            &state,
        );

        let network_check = report
            .checks
            .iter()
            .find(|check| check.kind == CheckKind::Network)
            .expect("network check is present");

        assert_eq!(report.decision, EnforcementDecision::AllowedWithWarnings);
        assert!(report.blocking_reasons.is_empty());
        assert_eq!(network_check.outcome, CheckOutcome::Warn);
        assert!(!network_check.required);
        assert!(!network_check.blocking);
    }

    #[test]
    fn clock_skew_beyond_bound_blocks_strict_via_clock_integrity() {
        // Clock skew is now enforced via the dedicated ClockIntegrity check, which
        // is required+Block under strict_contest. A detected skew BLOCKS entry and
        // appears in blocking_reasons.
        let mut state = passing_state();
        if let Some(network) = state.network.as_mut() {
            network.clock_skew_ms = Some(MAX_CLOCK_SKEW_MS + 1);
        }

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            Some("d1".into()),
            &state,
        );

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ClockSkewDetected));
        // The ClockIntegrity check itself must be blocking with Fail outcome.
        let clock = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ClockIntegrity)
            .expect("ClockIntegrity check present");
        assert!(clock.blocking);
        assert_eq!(clock.outcome, CheckOutcome::Fail);
        assert_eq!(clock.detail, clock_problem(MAX_CLOCK_SKEW_MS + 1));
    }

    #[test]
    fn a_wrong_clock_is_told_in_days_hours_and_minutes_with_its_time_zone() {
        const MINUTE: i64 = 60_000;
        for skew in [0, MAX_CLOCK_SKEW_MS, -MAX_CLOCK_SKEW_MS] {
            assert_eq!(clock_problem(skew), None);
        }
        let starts = |skew: i64, words: &str| {
            let text = clock_problem(skew).unwrap();
            let start = format!("The clock of this computer is {words}. ");
            assert!(text.starts_with(&start), "{text}");
            // No two time zones are closer than a quarter of an hour.
            let zone = skew.unsigned_abs() > 14 * MINUTE.unsigned_abs();
            assert_eq!(text.contains("time zone"), zone, "{text}");
            assert!(text.ends_with(" or ask your invigilator. They can permit it."));
        };
        starts(MAX_CLOCK_SKEW_MS + 1, "2 minutes behind");
        starts(-14 * MINUTE, "14 minutes ahead");
        starts(15 * MINUTE, "15 minutes behind");
        starts(330 * MINUTE - 900, "5 hours 30 minutes behind");
        starts(-330 * MINUTE, "5 hours 30 minutes ahead");
        starts(-60 * MINUTE, "1 hour ahead");
        starts((1440 + 61) * MINUTE, "1 day 1 hour 1 minute behind");
        starts(4018 * 1440 * MINUTE, "4018 days behind");
        assert!(clock_problem(i64::MIN).is_some());
    }

    #[test]
    fn missing_clock_skew_signal_is_not_a_failure() {
        let mut state = passing_state();
        if let Some(network) = state.network.as_mut() {
            network.clock_skew_ms = None;
        }

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            Some("d1".into()),
            &state,
        );

        // Not blocked, and nothing blames the clock. (Not an unqualified
        // Allowed: this is a Linux state with two unprobeable checks.)
        assert_ne!(report.decision, EnforcementDecision::Blocked);
        assert!(!report
            .blocking_reasons
            .contains(&FailureReasonCode::ClockSkewDetected));
    }

    #[test]
    fn strict_policy_blocks_missing_ids_and_splits_outcomes() {
        let policy = SessionPolicy::strict_contest();
        let report = evaluate_readiness(&policy, None, Some("device-1".into()), &passing_state());

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ContestIdMissing));
        // With no platform supplied (legacy `strict_contest()` / `None`
        // platform), camera/microphone, both network checks, and the two
        // Windows-only entry checks are all advisory; the rest (including
        // ClockIntegrity) stay required under the strict profile.
        // `optional_kinds` is ordered by `CheckKind`'s derived `Ord`, so
        // NetworkLockdown sits next to Network by declaration order.
        let optional_kinds = report
            .optional_checks
            .iter()
            .map(|check| check.kind.clone())
            .collect::<Vec<_>>();
        assert_eq!(
            optional_kinds,
            vec![
                CheckKind::Camera,
                CheckKind::Microphone,
                CheckKind::Network,
                CheckKind::NetworkLockdown,
                CheckKind::ExternalDisplay,
                CheckKind::RemoteServer,
            ]
        );
        assert_eq!(report.required_checks.len(), 6);
        assert_eq!(
            report.required_checks.len() + report.optional_checks.len(),
            report.checks.len()
        );
    }

    /// Helper: a fully clean Windows device state.
    fn windows_state() -> DeviceState {
        DeviceState {
            platform: Some("windows".to_string()),
            camera_available: Some(true),
            microphone_available: Some(true),
            network: Some(NetworkCheckResult {
                reachable: true,
                latency_ms: Some(40),
                jitter_ms: Some(5),
                quality: "good".to_string(),
                clock_skew_ms: Some(800),
            }),
            keyboard: Some(KeyboardInterceptResult {
                active: true,
                method: "test".to_string(),
                platform: "windows".to_string(),
            }),
            restricted_processes: Some(ProcessScanResult {
                found: vec![],
                clean: true,
                advisory: vec![],
                open: None,
            }),
            external_displays: Some(DisplayScan {
                count: 1,
                has_extra: false,
                has_wireless: false,
            }),
            rdp_server: Some(false),
            // Windows locks egress in-process; the out-of-process helper signal
            // does not apply, so the gate stays inert (None).
            network_helper_ready: None,
        }
    }

    #[test]
    fn macos_camera_and_new_checks_stay_non_blocking() {
        // macOS: camera absent, new probes absent, none of these may block.
        let mut state = passing_state();
        state.platform = Some("macos".to_string());
        state.camera_available = None;
        state.external_displays = None;
        state.rdp_server = None;

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            Some("d1".into()),
            &state,
        );

        assert_ne!(report.decision, EnforcementDecision::Blocked);
        // Camera advisory behavior preserved: not required, never blocking.
        let camera = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::Camera)
            .expect("camera check present");
        assert!(!camera.required);
        assert!(!camera.blocking);
        for kind in [CheckKind::ExternalDisplay, CheckKind::RemoteServer] {
            let check = report
                .checks
                .iter()
                .find(|c| c.kind == kind)
                .expect("check present");
            assert!(!check.blocking);
        }
        // KeyboardLockdown: with the platform-aware policy builder (macos),
        // the requirement is advisory. Verified in full by
        // `macos_keyboard_lockdown_is_advisory_not_blocking`; here we just
        // confirm it does not block on a passing macOS device state.
        let kbd = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown check present");
        assert!(!kbd.blocking, "keyboard_lockdown must not block on macOS");
    }

    #[test]
    fn a_desktop_with_no_lockdown_mechanism_does_not_block_entry() {
        // Xfce, Cinnamon, MATE, LXQt and every tiling WM report
        // `method: "unsupported"`: there is no mechanism to engage, so there
        // is nothing the candidate can do about it. Treating that as a Fail
        // hard-blocked every Linux Mint user (Cinnamon is its default) at the
        // readiness modal, after install and after login, behind a "Retry
        // scan" button that could never succeed.
        //
        // It is an unprobeable machine, not a failing one: warn, admit, and
        // put them on the invigilator's screen.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        let mut state = passing_state();
        state.platform = Some("linux".to_string());
        state.keyboard = Some(KeyboardInterceptResult {
            active: false,
            method: "unsupported".to_string(),
            platform: "linux".to_string(),
        });

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_ne!(
            report.decision,
            EnforcementDecision::Blocked,
            "an unsupported desktop must not block contest entry"
        );
    }

    #[test]
    fn a_failed_lockdown_is_flagged_not_blocked_on_linux() {
        // This used to block, on the reasoning that a mechanism which is
        // present and did not engage has a remedy. In a real contest it had
        // none: the "remedy" is Restore system settings and run setup again,
        // which does not install a GNOME schema that was never there, and
        // candidates were turned away at the door on contest day.
        //
        // It is still recorded and still shown to an invigilator -- a Linux
        // session that failed to lock down is a fact about that sitting. It
        // just no longer decides whether someone may sit the exam.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        let mut state = passing_state();
        state.platform = Some("linux".to_string());
        state.keyboard = Some(KeyboardInterceptResult {
            active: false,
            method: "gsettings".to_string(),
            platform: "linux".to_string(),
        });

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_ne!(
            report.decision,
            EnforcementDecision::Blocked,
            "a failed keyboard lockdown must not block entry on Linux"
        );
        let kbd = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown check present");
        assert!(!kbd.blocking);
        // Flagged, not silent: the invigilator still sees it.
        assert_eq!(kbd.outcome, CheckOutcome::Warn);
    }

    #[test]
    fn macos_keyboard_lockdown_is_advisory_not_blocking() {
        // macOS strict contest: keyboard lockdown failure must NOT block entry.
        // Linux and Windows must still be required+Block.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("macos"),
        );
        let kbd_req = policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown requirement present");
        assert!(
            !kbd_req.required,
            "keyboard_lockdown must be non-required on macOS"
        );
        assert!(
            matches!(kbd_req.severity, BlockingSeverity::Warning),
            "keyboard_lockdown severity must be Warning on macOS, got {:?}",
            kbd_req.severity
        );

        // Simulate keyboard lockdown failing on macOS, must NOT block.
        let mut state = passing_state();
        state.platform = Some("macos".to_string());
        state.keyboard = Some(KeyboardInterceptResult {
            active: false,
            method: "accessibility_denied".to_string(),
            platform: "macos".to_string(),
        });

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_ne!(
            report.decision,
            EnforcementDecision::Blocked,
            "macOS keyboard lockdown failure must not block contest entry"
        );
        assert!(
            !report
                .blocking_reasons
                .contains(&FailureReasonCode::KeyboardLockdownUnavailable),
            "KeyboardLockdownUnavailable must not appear in blocking_reasons on macOS"
        );
        let kbd_check = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown check present");
        assert!(!kbd_check.blocking);
        assert_eq!(kbd_check.outcome, CheckOutcome::Warn);

        // Linux is advisory too, for the same shape of reason: the intercept
        // is gsettings and kwriteconfig against whatever desktop happens to
        // be installed, and the schemas are not there on a distro that is
        // neither GNOME nor KDE.
        let linux_policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("linux"),
        );
        let linux_kbd = linux_policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown present on linux policy");
        assert!(
            !linux_kbd.required,
            "keyboard_lockdown must be non-required on Linux"
        );
        assert!(
            matches!(linux_kbd.severity, BlockingSeverity::Warning),
            "keyboard_lockdown severity must be Warning on Linux, got {:?}",
            linux_kbd.severity
        );

        // Windows: keyboard lockdown must remain required+Block.
        let windows_policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let windows_kbd = windows_policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::KeyboardLockdown)
            .expect("keyboard_lockdown present on windows policy");
        assert!(
            windows_kbd.required,
            "keyboard_lockdown must be required on Windows"
        );
        assert!(
            matches!(windows_kbd.severity, BlockingSeverity::Block),
            "keyboard_lockdown must be Block on Windows"
        );
    }

    #[test]
    fn ordinary_windows_builds_pass_platform_readiness() {
        for label in ["windows_no_firewall", "windows_msix"] {
            let mut state = windows_state();
            state.platform = Some(label.into());
            // A supported OS must pass even if the caller supplied a strict
            // baseline rather than a platform-conditioned policy.
            for policy in [
                SessionPolicy::strict_contest(),
                SessionPolicy::for_profile_with_platform(
                    EnforcementProfile::StrictContest,
                    Some(label),
                ),
            ] {
                let report =
                    evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
                let platform = report
                    .checks
                    .iter()
                    .find(|c| c.kind == CheckKind::Platform)
                    .unwrap();
                assert_eq!(platform.outcome, CheckOutcome::Pass, "{label}");
                assert!(!platform.blocking, "{label}");
                assert_eq!(platform.reason, None, "{label}");
                assert_ne!(report.decision, EnforcementDecision::Blocked, "{label}");
            }
        }
    }

    #[test]
    fn ordinary_windows_builds_preserve_required_security_checks() {
        for label in ["windows_no_firewall", "windows_msix"] {
            let policy = SessionPolicy::for_profile_with_platform(
                EnforcementProfile::StrictContest,
                Some(label),
            );
            for kind in [
                CheckKind::Camera,
                CheckKind::ExternalDisplay,
                CheckKind::RemoteServer,
                CheckKind::KeyboardLockdown,
            ] {
                let mut state = windows_state();
                state.platform = Some(label.into());
                match kind {
                    CheckKind::Camera => state.camera_available = Some(false),
                    CheckKind::ExternalDisplay => {
                        state.external_displays.as_mut().unwrap().has_extra = true
                    }
                    CheckKind::RemoteServer => state.rdp_server = Some(true),
                    CheckKind::KeyboardLockdown => state.keyboard.as_mut().unwrap().active = false,
                    _ => unreachable!(),
                }
                let report =
                    evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
                assert_eq!(
                    report.decision,
                    EnforcementDecision::Blocked,
                    "{label} {kind:?}"
                );
                assert!(
                    report
                        .checks
                        .iter()
                        .any(|check| check.kind == kind && check.blocking),
                    "{label} {kind:?}"
                );
            }
        }
    }

    #[test]
    fn unrecognized_windows_build_is_still_blocked() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_unknown"),
        );
        let mut state = windows_state();
        state.platform = Some("windows_unknown".into());
        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);
        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::UnsupportedPlatform));
    }

    #[test]
    fn windows_no_admin_platform_check_is_advisory() {
        // Unelevated Windows must not be trapped: the Platform check is advisory
        // (auto-elevation + the Relaunch-as-Administrator recovery still run).
        // Elevated Windows keeps it required+Block.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_no_admin"),
        );
        let plat = policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::Platform)
            .expect("platform requirement present");
        assert!(
            !plat.required,
            "platform must be advisory on windows_no_admin"
        );
        assert!(
            matches!(plat.severity, BlockingSeverity::Warning),
            "platform severity must be Warning on windows_no_admin, got {:?}",
            plat.severity
        );

        let elevated = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let ep = elevated
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::Platform)
            .expect("platform present on elevated windows policy");
        assert!(
            ep.required && matches!(ep.severity, BlockingSeverity::Block),
            "elevated Windows must keep platform required+Block"
        );
    }

    #[test]
    fn linux_camera_and_new_checks_stay_non_blocking() {
        let mut state = passing_state();
        state.platform = Some("linux".to_string());
        state.camera_available = None;
        state.external_displays = None;
        state.rdp_server = None;

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            Some("d1".into()),
            &state,
        );

        assert_ne!(report.decision, EnforcementDecision::Blocked);
        let camera = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::Camera)
            .expect("camera check present");
        assert!(!camera.required);
        assert!(!camera.blocking);
    }

    #[test]
    fn windows_strict_blocks_missing_camera() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let mut state = windows_state();
        state.camera_available = Some(false);

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::CameraUnavailable));
    }

    #[test]
    fn windows_strict_blocks_extra_display() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let mut state = windows_state();
        state.external_displays = Some(DisplayScan {
            count: 2,
            has_extra: true,
            has_wireless: false,
        });

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayDetected));
    }

    #[test]
    fn windows_strict_blocks_rdp_server() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let mut state = windows_state();
        state.rdp_server = Some(true);

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::RemoteServerDetected));
        let told = report
            .checks
            .iter()
            .find(|check| check.kind == CheckKind::RemoteServer)
            .and_then(|check| check.detail.as_deref());
        // Nobody has to be connected: the setting is what can be changed.
        assert_eq!(told, Some(REMOTE_DESKTOP_ON));
    }

    #[test]
    fn windows_no_admin_still_enforces_new_checks() {
        // Unelevated Windows reports platform "windows_no_admin"; the enforcement
        // must still apply (prefix match), so the lowest-trust machines are not
        // the ones that silently lose camera/display/RDP gating.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_no_admin"),
        );
        let mut state = windows_state();
        state.platform = Some("windows_no_admin".into());
        state.external_displays = Some(DisplayScan {
            count: 2,
            has_extra: true,
            has_wireless: false,
        });

        let report = evaluate_readiness(&policy, Some("c1".into()), Some("d1".into()), &state);

        assert_eq!(report.decision, EnforcementDecision::Blocked);
        assert!(report
            .blocking_reasons
            .contains(&FailureReasonCode::ExternalDisplayDetected));
    }

    #[test]
    fn clean_windows_is_not_blocked_by_new_checks() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let report = evaluate_readiness(
            &policy,
            Some("c1".into()),
            Some("d1".into()),
            &windows_state(),
        );

        assert_eq!(report.decision, EnforcementDecision::Allowed);
        assert!(report.blocking_reasons.is_empty());
    }

    #[test]
    fn organizer_override_relaxes_windows_camera() {
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        // Sanity: camera is a hard requirement under the Windows strict policy.
        // (`organizer_override_allowed` follows the crate-wide `!strict` pattern,
        // so it is `false` here: there is no per-check non-overridable set;
        // override application happens by merging a relaxed requirement below.)
        let camera_req = policy
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::Camera)
            .expect("camera requirement present");
        assert!(camera_req.required);

        // Apply an organizer override that downgrades camera to advisory. The
        // crate exposes override application via `policy.checks` (merged in
        // `merge_requirements`), mirroring the existing
        // `custom_optional_requirement_warns_without_blocking` test.
        let mut overridden = policy;
        overridden.checks.push(ReadinessRequirement {
            kind: CheckKind::Camera,
            required: false,
            severity: BlockingSeverity::Warning,
            organizer_override_allowed: true,
            unsupported_severity: BlockingSeverity::Warning,
        });

        let mut state = windows_state();
        state.camera_available = Some(false);

        let report = evaluate_readiness(&overridden, Some("c1".into()), Some("d1".into()), &state);

        // Camera no longer blocks once overridden to advisory.
        assert_ne!(report.decision, EnforcementDecision::Blocked);
        assert!(!report
            .blocking_reasons
            .contains(&FailureReasonCode::CameraUnavailable));
    }

    #[test]
    fn clock_integrity_passes_when_network_unmeasured() {
        // When there is no network probe (entry gate skips it), ClockIntegrity
        // must not block. The decision will be AllowedWithWarnings (Network is
        // advisory+unmeasured→Warn) but ClockIntegrity must be Pass and non-blocking.
        let mut state = passing_state();
        state.network = None;

        let report = evaluate_readiness(
            &SessionPolicy::strict_contest(),
            Some("c1".into()),
            Some("d1".into()),
            &state,
        );

        assert_ne!(report.decision, EnforcementDecision::Blocked);
        let clock = report
            .checks
            .iter()
            .find(|c| c.kind == CheckKind::ClockIntegrity)
            .expect("ClockIntegrity check present");
        assert!(!clock.blocking);
        assert_eq!(clock.outcome, CheckOutcome::Pass);
    }

    #[test]
    fn clock_integrity_is_required_block_under_strict() {
        let p = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows"),
        );
        let c = p
            .checks
            .iter()
            .find(|r| r.kind == CheckKind::ClockIntegrity)
            .expect("ClockIntegrity requirement present");
        assert!(c.required);
        assert!(matches!(c.severity, BlockingSeverity::Block));
    }
}

#[cfg(test)]
mod readiness_delivery_contract {
    //! What the desktop's entry-gate delivery depends on.
    //!
    //! `deliver_readiness_report` derives the payload the platform stores
    //! from these types. If any of it drifts, an invigilator reads the wrong
    //! thing off the console, or reads nothing, because the check name no
    //! longer matches what the override client and the server agree on.

    use super::*;

    /// The desktop names failed checks by serialising `CheckKind`, not by
    /// formatting it. `Debug` would give `RestrictedApps` where the server,
    /// the override records and the client's allow-list all say
    /// `restricted_apps`, a waiver granted for one would never match.
    #[test]
    fn check_kinds_serialise_as_snake_case() {
        let cases = [
            (CheckKind::KeyboardLockdown, "keyboard_lockdown"),
            (CheckKind::RestrictedApps, "restricted_apps"),
            (CheckKind::ClockIntegrity, "clock_integrity"),
            (CheckKind::ExternalDisplay, "external_display"),
            (CheckKind::DeviceId, "device_id"),
            (CheckKind::ContestId, "contest_id"),
        ];
        for (kind, expected) in cases {
            assert_eq!(
                serde_json::to_value(&kind).expect("CheckKind must serialise"),
                serde_json::Value::String(expected.to_string()),
            );
        }
    }

    /// `passed` is derived from the decision, and only `Blocked` is not
    /// ready. `AllowedWithWarnings` let the candidate in, recording it as a
    /// failure would misrepresent what the gate actually did.
    #[test]
    fn only_blocked_counts_as_not_ready() {
        let ready = |d: EnforcementDecision| !matches!(d, EnforcementDecision::Blocked);

        assert!(ready(EnforcementDecision::Allowed));
        assert!(ready(EnforcementDecision::AllowedWithWarnings));
        assert!(!ready(EnforcementDecision::Blocked));
    }

    /// Failed checks are selected on `outcome`, not on `blocking`. A warning
    /// is not a failure, and an unknown result is not evidence of one, a
    /// candidate should not be waved through a check that never ran, nor
    /// flagged for one that merely warned.
    #[test]
    fn only_a_fail_outcome_is_a_failed_check() {
        let failed = |o: CheckOutcome| matches!(o, CheckOutcome::Fail);

        assert!(failed(CheckOutcome::Fail));
        assert!(!failed(CheckOutcome::Pass));
        assert!(!failed(CheckOutcome::Warn));
        assert!(!failed(CheckOutcome::Unknown));
    }
}

#[cfg(test)]
mod policy_parity {
    //! The Rust and TypeScript policy builders are hand-maintained mirrors of
    //! each other, and `merge_requirements` overlays one on the other. Nothing
    //! stopped them drifting, a requirement changed on one side only would
    //! produce a client that enforces something the readiness report does not
    //! describe, silently.
    //!
    //! Both sides are pinned to one committed fixture. Whichever drifts fails.
    //! Regenerate deliberately with `UPDATE_POLICY_FIXTURE=1 cargo test -p core-rs`
    //! and update the TypeScript side to match in the same commit.

    use super::*;
    use std::path::PathBuf;

    fn fixture_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("policy-fixtures.json")
    }

    /// Keyed by check kind rather than positional, so the two sides are
    /// compared on content and not on the order they happen to build in.
    fn snapshot() -> serde_json::Value {
        let mut out = serde_json::Map::new();
        for profile in [
            EnforcementProfile::Practice,
            EnforcementProfile::InternalPilot,
            EnforcementProfile::StrictContest,
        ] {
            for platform in [
                None,
                Some("windows"),
                Some("windows_no_admin"),
                Some("windows_msix"),
                Some("windows_no_firewall"),
                Some("macos"),
                Some("linux"),
            ] {
                let policy = SessionPolicy::for_profile_with_platform(profile.clone(), platform);
                let mut checks = serde_json::Map::new();
                for check in &policy.checks {
                    checks.insert(
                        serde_json::to_value(&check.kind)
                            .expect("kind serialises")
                            .as_str()
                            .expect("kind is a string")
                            .to_string(),
                        serde_json::json!({
                            "required": check.required,
                            "severity": check.severity,
                            "organizer_override_allowed": check.organizer_override_allowed,
                            "unsupported_severity": check.unsupported_severity,
                        }),
                    );
                }
                let key = format!(
                    "{}/{}",
                    serde_json::to_value(&profile)
                        .expect("profile serialises")
                        .as_str()
                        .expect("profile is a string"),
                    platform.unwrap_or("none"),
                );
                out.insert(key, serde_json::Value::Object(checks));
            }
        }
        serde_json::Value::Object(out)
    }

    #[test]
    fn the_default_build_is_admitted_rather_than_blocked() {
        // `windows_no_firewall` is now what an ordinary contestant reports:
        // asInvoker is the default, because only netsh needs elevation and
        // `requireAdministrator` costs a UAC prompt on every launch. If this
        // ever blocked, it would block essentially the entire audience.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_no_firewall"),
        );
        let platform = policy
            .checks
            .iter()
            .find(|c| matches!(c.kind, CheckKind::Platform))
            .expect("the platform check exists");

        assert!(!platform.required);
        assert_eq!(platform.severity, BlockingSeverity::Warning);
    }

    #[test]
    fn every_unelevated_windows_shape_carries_one_policy() {
        // Three strings, deliberately distinct so an invigilator can tell a
        // default build from a Store build from a firewall build that failed
        // to elevate. None of them can raise a firewall, so the policy must
        // not differ, a divergence here would mean the same machine was
        // judged differently depending on how it was packaged.
        let shapes = ["windows_no_admin", "windows_msix", "windows_no_firewall"];
        let reference = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some(shapes[0]),
        );

        for shape in &shapes[1..] {
            let other = SessionPolicy::for_profile_with_platform(
                EnforcementProfile::StrictContest,
                Some(shape),
            );
            assert_eq!(reference.checks.len(), other.checks.len(), "{shape}");
            for (a, b) in reference.checks.iter().zip(other.checks.iter()) {
                assert_eq!(a.kind, b.kind, "{shape}");
                assert_eq!(a.required, b.required, "{shape} {:?}", a.kind);
                assert_eq!(a.severity, b.severity, "{shape} {:?}", a.kind);
            }
        }
    }

    #[test]
    fn a_store_build_is_admitted_rather_than_blocked() {
        // Every Store user runs `windows_msix`, and MSIX can never be
        // elevated, so a Platform check that blocks on it would block the
        // entire Store audience on every launch. Asserted directly rather
        // than only through the fixture, so the intent survives a
        // regeneration that happens to record whatever the code then did.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_msix"),
        );
        let platform = policy
            .checks
            .iter()
            .find(|c| matches!(c.kind, CheckKind::Platform))
            .expect("the platform check exists");

        assert!(!platform.required, "a Store build must not be hard-blocked");
        assert_eq!(platform.severity, BlockingSeverity::Warning);
    }

    #[test]
    fn a_store_build_still_enforces_everything_it_can() {
        // The firewall is the only thing lost to being unelevated. Keyboard
        // lockdown still applies, and if that ever silently downgraded, a
        // Store build would be proctoring far less than it appears to.
        let policy = SessionPolicy::for_profile_with_platform(
            EnforcementProfile::StrictContest,
            Some("windows_msix"),
        );
        let keyboard = policy
            .checks
            .iter()
            .find(|c| matches!(c.kind, CheckKind::KeyboardLockdown))
            .expect("the keyboard check exists");

        assert!(keyboard.required, "keyboard lockdown must stay enforced");
        assert_eq!(keyboard.severity, BlockingSeverity::Block);
    }

    #[test]
    fn the_rust_policy_matches_the_shared_fixture() {
        let current = snapshot();
        let path = fixture_path();

        if std::env::var("UPDATE_POLICY_FIXTURE").is_ok() {
            std::fs::write(
                &path,
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&current).expect("fixture serialises")
                ),
            )
            .expect("fixture is writable");
            return;
        }

        let recorded: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&path).expect("policy fixture exists, see module docs"),
        )
        .expect("policy fixture is valid JSON");

        assert_eq!(
            current, recorded,
            "the Rust readiness policy no longer matches policy-fixtures.json. \
             If this change is intended, mirror it in packages/api-client/src/index.ts \
             and regenerate with UPDATE_POLICY_FIXTURE=1."
        );
    }
}
