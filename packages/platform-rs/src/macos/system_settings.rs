//! Desktop preferences a lockdown used to change, and their guaranteed restore.
//!
//! A lockdown no longer writes any desktop preference. A saved preference
//! survives a power cut, and with AMS Access blocked in Login Items nothing
//! of ours runs at the next login to put it back. Shortcuts, gestures, hot
//! corners, Siri and Writing Tools are blocked by the running app instead
//! (keyboard tap, kiosk presentation, refocus, Siri watch, WebKit setting),
//! all of which end with the process.
//!
//! The snapshot is still written, with no preferences in it: it binds the
//! watchdog to this lockdown (the watchdog lifts the network rules after a
//! crash) and records caffeinate. Snapshots from older releases may still
//! hold changed preferences; those are written back and read back before the
//! snapshot is removed, by the watchdog, an old login agent, the next launch
//! or Restore system settings, whichever runs first.
//!
//! Absent-key reads are ordinary here, so every command uses `bounded_output`:
//! a nonzero `defaults` exit must never be recorded as a readiness failure.

use crate::process_runner::CommandDeadlineExt;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const DEFAULTS: &str = "/usr/bin/defaults";
const KILLALL: &str = "/usr/bin/killall";
// What System Settings runs to push trackpad and Dock preferences into the
// live session. Without it the gesture recognizer keeps what it read at login.
const ACTIVATE_SETTINGS: &str =
    "/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings";

// Keyboard shortcuts are not changed in com.apple.symbolichotkeys either:
// re-importing a domain that never listed a shortcut leaves the hotkey server
// holding it disabled until the next login.

const LOGIN_AGENT_LABEL: &str = "com.ams.access.lockdown-restore";
pub(super) const LOGIN_RESTORE_FLAG: &str = "--lockdown-restore";

/// A preference value as `defaults` stores it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
enum Value {
    Integer(i64),
    Boolean(bool),
    /// Kept as text so restore writes back exactly what was read.
    Float(String),
    String(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedPref {
    domain: String,
    key: String,
    current_host: bool,
    label: String,
    /// `None` means the key did not exist before lockdown.
    original: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Reload {
    dock: bool,
    siri: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Snapshot {
    version: u32,
    active: bool,
    owner_pid: u32,
    created_at_ms: u64,
    prefs: Vec<SavedPref>,
    reload: Reload,
    caffeinate_pid: Option<u32>,
    /// Labels and fix commands of values the last restore could not verify.
    #[serde(default)]
    unrestored: Vec<UnrestoredSetting>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct UnrestoredSetting {
    pub label: String,
    pub fix_command: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct RestoreStatus {
    pub pending: bool,
    pub items: Vec<UnrestoredSetting>,
}

pub(super) enum RestoreOutcome {
    Restored,
    NothingToRestore,
    /// Not restored on purpose: a live lockdown owns the snapshot, or it
    /// belongs to a different app instance than the caller guards.
    Deferred,
    Failed(Vec<String>),
}

/// Which snapshot a caller is entitled to restore.
enum Guard {
    Any,
    /// Background retries: never while a lockdown is live in this process.
    UnlessLockdownActive,
    /// The watchdog: only the snapshot its own app instance wrote.
    OwnedBy {
        pid: u32,
        created_at_ms: u64,
    },
}

// ── defaults(1) wrappers ─────────────────────────────────────────────────────

fn defaults(current_host: bool) -> Command {
    let mut command = Command::new(DEFAULTS);
    if current_host {
        command.arg("-currentHost");
    }
    command
}

/// Absent keys and domains. Older macOS says "does not exist"; current
/// releases say "Could not find key" and "Domain ... not found".
fn is_absent(stderr: &[u8]) -> bool {
    let text = String::from_utf8_lossy(stderr);
    text.contains("does not exist")
        || text.contains("Could not find key")
        || text.contains("not found")
}

/// Ok(None) only when `defaults` positively says the key is absent. Any other
/// failure, or a type we cannot write back faithfully, is an Err: such a key
/// is left untouched rather than changed without a usable original.
fn read_value(domain: &str, key: &str, current_host: bool) -> Result<Option<Value>, String> {
    let unreadable = || format!("could not read {domain} {key}");
    let kind = defaults(current_host)
        .args(["read-type", domain, key])
        .bounded_output()
        .map_err(|_| unreadable())?;
    if !kind.status.success() {
        return if is_absent(&kind.stderr) {
            Ok(None)
        } else {
            Err(unreadable())
        };
    }
    let kind = String::from_utf8_lossy(&kind.stdout)
        .trim()
        .trim_start_matches("Type is ")
        .to_string();
    let raw = defaults(current_host)
        .args(["read", domain, key])
        .bounded_output()
        .map_err(|_| unreadable())?;
    if !raw.status.success() {
        return if is_absent(&raw.stderr) {
            Ok(None)
        } else {
            Err(unreadable())
        };
    }
    let text = String::from_utf8_lossy(&raw.stdout);
    let text = text.strip_suffix('\n').unwrap_or(&text).to_string();
    match kind.as_str() {
        "integer" => text
            .trim()
            .parse::<i64>()
            .map(|value| Some(Value::Integer(value)))
            .map_err(|_| unreadable()),
        "boolean" => Ok(Some(Value::Boolean(text.trim() == "1"))),
        "float" => Ok(Some(Value::Float(text.trim().to_string()))),
        "string" => Ok(Some(Value::String(text))),
        other => Err(format!("{domain} {key} has unsupported type {other}")),
    }
}

fn write_value(domain: &str, key: &str, current_host: bool, value: &Value) -> bool {
    let mut command = defaults(current_host);
    command.args(["write", domain, key]);
    match value {
        Value::Integer(value) => command.args(["-int", &value.to_string()]),
        Value::Boolean(value) => command.args(["-bool", if *value { "true" } else { "false" }]),
        Value::Float(value) => command.args(["-float", value]),
        Value::String(value) => command.args(["-string", value]),
    };
    command
        .bounded_output()
        .is_ok_and(|output| output.status.success())
}

/// True when the key is gone afterwards, including when it already was.
fn delete_value(domain: &str, key: &str, current_host: bool) -> bool {
    match read_value(domain, key, current_host) {
        Ok(None) => return true,
        Err(_) => return false,
        Ok(Some(_)) => {}
    }
    defaults(current_host)
        .args(["delete", domain, key])
        .bounded_output()
        .is_ok_and(|output| output.status.success())
}

fn same_value(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Float(a), Value::Float(b)) => match (a.parse::<f64>(), b.parse::<f64>()) {
            (Ok(a), Ok(b)) => (a - b).abs() < 1e-9,
            _ => a == b,
        },
        (Value::Integer(a), Value::Boolean(b)) | (Value::Boolean(b), Value::Integer(a)) => {
            *a == i64::from(*b)
        }
        _ => actual == expected,
    }
}

fn value_matches(domain: &str, key: &str, current_host: bool, expected: Option<&Value>) -> bool {
    match (read_value(domain, key, current_host), expected) {
        (Ok(None), None) => true,
        (Ok(Some(actual)), Some(expected)) => same_value(&actual, expected),
        _ => false,
    }
}

/// Make written preferences take effect. cfprefsd first, so every reader,
/// including the restarted Dock, starts from what is on disk.
fn reload_services(reload: &Reload) {
    let _ = Command::new(KILLALL).arg("cfprefsd").bounded_output();
    if reload.dock {
        // Restarting the Dock alone left three-finger swipes off after the
        // exam: the values on disk were back, the running session was not.
        let _ = Command::new(ACTIVATE_SETTINGS).arg("-u").bounded_output();
        let _ = Command::new(KILLALL).arg("Dock").bounded_output();
    }
}

// ── Snapshot storage ─────────────────────────────────────────────────────────

pub(super) fn state_dir() -> Option<PathBuf> {
    super::home_dir().map(|home| home.join("Library/Application Support/AMS Access"))
}

fn snapshot_path() -> Option<PathBuf> {
    state_dir().map(|dir| dir.join("lockdown-snapshot.json"))
}

fn login_agent_path() -> Option<PathBuf> {
    super::home_dir().map(|home| {
        home.join("Library/LaunchAgents")
            .join(format!("{LOGIN_AGENT_LABEL}.plist"))
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Publish atomically: a reader sees the old snapshot or the new one, never a
/// torn file, and the rename is durable before any preference is touched.
fn store(path: &Path, snapshot: &Snapshot) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("Missing snapshot directory"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(
        ".lockdown-snapshot-{}-{}.tmp",
        std::process::id(),
        now_ms()
    ));
    let bytes = serde_json::to_vec_pretty(snapshot).map_err(std::io::Error::other)?;
    let result = write_private(&temporary, &bytes)
        .and_then(|()| std::fs::rename(&temporary, path))
        .and_then(|()| std::fs::File::open(parent)?.sync_all());
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

/// Ok(None) when no snapshot exists. A snapshot that exists but cannot be
/// parsed is an `InvalidData` error, told apart from one that cannot be read.
fn load(path: &Path) -> std::io::Result<Option<Snapshot>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// A damaged record was set aside that may have held changed settings.
static LOST_SETTINGS: AtomicBool = AtomicBool::new(false);

/// Whether the candidate has to be told about it. True once.
pub(super) fn take_lost_settings() -> bool {
    LOST_SETTINGS.swap(false, Ordering::SeqCst)
}

/// Records of this release say that they hold no settings; what is left of an
/// older one names the settings, or nothing at all.
fn lost_settings(text: &str) -> bool {
    let text: String = text.split_whitespace().collect();
    !text.contains(r#""prefs":[]"#)
}

pub(super) fn pending() -> bool {
    let Some(path) = snapshot_path() else {
        return true;
    };
    match std::fs::symlink_metadata(&path) {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

/// The owner pid and creation time of the snapshot on disk, for the watchdog
/// to tell its own app's snapshot from one a relaunched instance wrote.
pub(super) fn snapshot_identity() -> Option<(u32, u64)> {
    let snapshot = snapshot_path().and_then(|path| load(&path).ok().flatten())?;
    Some((snapshot.owner_pid, snapshot.created_at_ms))
}

/// Whether the watchdog for (`owner`, `created_at_ms`) still has something to
/// guard: its snapshot is on disk and active. An unreadable snapshot is kept
/// under guard rather than abandoned.
pub(super) fn guards(owner: u32, created_at_ms: u64) -> bool {
    let Some(path) = snapshot_path() else {
        return false;
    };
    match load(&path) {
        Ok(Some(snapshot)) => {
            snapshot.active
                && snapshot.owner_pid == owner
                && snapshot.created_at_ms == created_at_ms
        }
        Ok(None) => false,
        Err(_) => true,
    }
}

/// As long as a restore may take, so a healthy one is always waited for.
const STATE_LOCK_LIMIT: Duration = Duration::from_secs(30);

/// Exclusive cross-process lock on the state directory, released on drop.
/// `None` when it could not be had; callers then proceed under the in-process
/// mutex only, which is no worse than before.
fn lock_state() -> Option<std::fs::File> {
    let dir = state_dir()?;
    std::fs::create_dir_all(&dir).ok()?;
    super::state_lock::acquire(&dir.join(".lockdown.lock"), STATE_LOCK_LIMIT)
}

fn process_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if unsafe { kill(pid as i32, 0) } == 0 {
        return true;
    }
    // EPERM: it exists but belongs to someone else.
    std::io::Error::last_os_error().raw_os_error() == Some(1)
}

/// The snapshot belongs to another live instance of this app, an exam in
/// progress, not a leftover. Restoring under it would unlock that exam.
pub(super) fn owner_alive_elsewhere() -> bool {
    let Some(snapshot) = snapshot_path().and_then(|path| load(&path).ok().flatten()) else {
        return false;
    };
    let owner = snapshot.owner_pid;
    if owner == std::process::id() || owner == 0 || !process_alive(owner) {
        return false;
    }
    let ours = std::env::current_exe().ok();
    let ours = ours.as_deref().and_then(Path::file_name);
    ours.is_some()
        && super::program_of(owner)
            .as_deref()
            .and_then(Path::file_name)
            == ours
}

// ── Login agent ──────────────────────────────────────────────────────────────

/// Agents installed by older releases restore their snapshot at login and
/// remove themselves; this removes one once its snapshot is gone.
pub(super) fn remove_login_agent() {
    if let Some(path) = login_agent_path() {
        let _ = std::fs::remove_file(path);
    }
}

// ── Engage ───────────────────────────────────────────────────────────────────

fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

fn fix_command(pref: &SavedPref) -> String {
    let host = if pref.current_host {
        " -currentHost"
    } else {
        ""
    };
    let domain = shell_quote(&pref.domain);
    let key = shell_quote(&pref.key);
    let restore = match &pref.original {
        None => format!("defaults{host} delete {domain} {key}"),
        Some(Value::Integer(value)) => format!("defaults{host} write {domain} {key} -int {value}"),
        Some(Value::Boolean(value)) => format!("defaults{host} write {domain} {key} -bool {value}"),
        Some(Value::Float(value)) => format!("defaults{host} write {domain} {key} -float {value}"),
        Some(Value::String(value)) => format!(
            "defaults{host} write {domain} {key} -string {}",
            shell_quote(value)
        ),
    };
    format!("{restore}; killall cfprefsd; killall Dock")
}

pub(super) fn engage(caffeinate_pid: Option<u32>) -> Result<(), String> {
    // Another running instance owns the snapshot: that is an exam in
    // progress, and restoring it would unlock that exam.
    if owner_alive_elsewhere() {
        return Err("Another AMS Access window is already running an exam".into());
    }
    // Settings an older release changed are put back before a new exam.
    if pending() {
        if let RestoreOutcome::Failed(items) = restore() {
            return Err(format!(
                "Previous desktop settings still need restoration: {}",
                items.join(", ")
            ));
        }
    }
    let _guard = RESTORE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let _state = lock_state();
    let path = snapshot_path().ok_or("Desktop recovery directory is unavailable")?;
    // Re-checked under the locks: another process may have written one.
    if pending() {
        return Err("Previous desktop settings still need restoration".into());
    }
    let snapshot = Snapshot {
        version: 1,
        active: true,
        owner_pid: std::process::id(),
        created_at_ms: now_ms(),
        prefs: Vec::new(),
        reload: Reload::default(),
        caffeinate_pid,
        unrestored: Vec::new(),
    };
    store(&path, &snapshot)
        .map_err(|error| format!("Could not record the lockdown for crash recovery: {error}"))
}

// ── Restore ──────────────────────────────────────────────────────────────────

static RESTORE_LOCK: Mutex<()> = Mutex::new(());

fn restore_one(pref: &SavedPref) -> bool {
    match &pref.original {
        Some(value) => write_value(&pref.domain, &pref.key, pref.current_host, value),
        None => delete_value(&pref.domain, &pref.key, pref.current_host),
    }
}

fn verify_one(pref: &SavedPref) -> bool {
    value_matches(
        &pref.domain,
        &pref.key,
        pref.current_host,
        pref.original.as_ref(),
    )
}

pub(super) fn restore() -> RestoreOutcome {
    restore_guarded(Guard::Any)
}

/// For background retries: re-checked after taking the locks, because a new
/// lockdown may publish its snapshot while a retry waits for them.
pub(super) fn restore_unless_lockdown_active() -> RestoreOutcome {
    restore_guarded(Guard::UnlessLockdownActive)
}

/// For the watchdog: a relaunched app may already have written its own
/// snapshot, which this watchdog's dead parent never owned.
pub(super) fn restore_owned_by(pid: u32, created_at_ms: u64) -> RestoreOutcome {
    restore_guarded(Guard::OwnedBy { pid, created_at_ms })
}

fn restore_guarded(guard: Guard) -> RestoreOutcome {
    let _guard = RESTORE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    // The app, its watchdog, the login agent and a relaunched instance are
    // separate processes; the in-process mutex alone cannot order them.
    let _state = lock_state();
    if matches!(guard, Guard::UnlessLockdownActive) && super::lockdown_active() {
        return RestoreOutcome::Deferred;
    }
    let _budget = crate::process_runner::Budget::new(STATE_LOCK_LIMIT);
    let Some(path) = snapshot_path() else {
        return RestoreOutcome::Failed(vec!["Desktop recovery directory is unavailable".into()]);
    };
    let mut snapshot = match load(&path) {
        Ok(Some(snapshot)) => snapshot,
        Ok(None) => {
            remove_login_agent();
            return RestoreOutcome::NothingToRestore;
        }
        Err(error) => {
            let kept = std::fs::read_to_string(&path);
            // Nothing can be restored from it, and left in place it refuses
            // every exam. Not for the watchdog, which cannot tell whose it is.
            if error.kind() == std::io::ErrorKind::InvalidData
                && !matches!(guard, Guard::OwnedBy { .. })
                && super::lockdown_recovery::set_aside(&path)
            {
                if lost_settings(kept.as_deref().unwrap_or_default()) {
                    LOST_SETTINGS.store(true, Ordering::SeqCst);
                }
                eprintln!("AMS Access: unreadable lockdown snapshot set aside: {error}");
                remove_login_agent();
                return RestoreOutcome::NothingToRestore;
            }
            return RestoreOutcome::Failed(vec![format!("Lockdown snapshot unreadable: {error}")]);
        }
    };
    if let Guard::OwnedBy { pid, created_at_ms } = guard {
        if snapshot.owner_pid != pid || snapshot.created_at_ms != created_at_ms {
            return RestoreOutcome::Deferred;
        }
    }
    // Write everything back first (newest change first), then reload once,
    // then verify against what the restarted services actually read.
    for pref in snapshot.prefs.iter().rev() {
        let _ = restore_one(pref);
    }
    // A current snapshot changed nothing, so there is nothing to reload.
    if !snapshot.prefs.is_empty() {
        reload_services(&snapshot.reload);
    }
    let mut failed: Vec<&SavedPref> = snapshot
        .prefs
        .iter()
        .filter(|pref| !verify_one(pref))
        .collect();
    // One more pass for anything a racing writer (or the Dock restart) undid.
    if !failed.is_empty() {
        for pref in &failed {
            let _ = restore_one(pref);
        }
        reload_services(&snapshot.reload);
        failed.retain(|pref| !verify_one(pref));
    }

    if failed.is_empty() {
        if let Some(pid) = snapshot.caffeinate_pid {
            super::kill_if_caffeinate(pid);
        }
        let _ = std::fs::remove_file(&path);
        remove_login_agent();
        return RestoreOutcome::Restored;
    }

    let mut labels: Vec<String> = Vec::new();
    snapshot.unrestored = failed
        .iter()
        .map(|pref| {
            if !labels.contains(&pref.label) {
                labels.push(pref.label.clone());
            }
            UnrestoredSetting {
                label: format!("{} ({} {})", pref.label, pref.domain, pref.key).replace(" )", ")"),
                fix_command: fix_command(pref),
            }
        })
        .collect();
    let _ = store(&path, &snapshot);
    RestoreOutcome::Failed(labels)
}

pub fn restore_status() -> RestoreStatus {
    let items = snapshot_path()
        .and_then(|path| load(&path).ok().flatten())
        .map(|snapshot| snapshot.unrestored)
        .unwrap_or_default();
    RestoreStatus {
        pending: pending(),
        items,
    }
}

static RETRYING: AtomicBool = AtomicBool::new(false);

/// Keep retrying a failed restore in the background until it verifies.
pub(super) fn ensure_retry() {
    if RETRYING.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("ams-lockdown-restore-retry".into())
        .spawn(|| {
            loop {
                std::thread::sleep(Duration::from_secs(10));
                // A live lockdown owns the snapshot; never restore under it.
                // Checked again under the locks inside the call.
                match restore_unless_lockdown_active() {
                    RestoreOutcome::Restored => {
                        super::emit_lockdown_notice(
                            "lockdown_restore_completed",
                            "All desktop settings changed for the exam have been restored",
                        );
                        break;
                    }
                    RestoreOutcome::NothingToRestore => break,
                    RestoreOutcome::Deferred => {}
                    RestoreOutcome::Failed(items) => super::emit_lockdown_notice(
                        "lockdown_restore_pending",
                        &format!("Still restoring desktop settings: {}", items.join(", ")),
                    ),
                }
            }
            RETRYING.store(false, Ordering::SeqCst);
        });
    if spawned.is_err() {
        RETRYING.store(false, Ordering::SeqCst);
    }
}
