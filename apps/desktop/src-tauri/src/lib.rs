mod blocking_probe;
mod boost_reference;
mod cppref;
mod event_recorder;
mod event_store;
mod exam_watch;
mod held_events;
#[cfg(any(target_os = "linux", test))]
mod keyboard_probe;
#[cfg(any(target_os = "linux", test))]
mod keyboard_recovery;
#[cfg(target_os = "linux")]
mod linux_allowlist;
#[cfg(target_os = "linux")]
mod linux_appimage_restart;
#[cfg(target_os = "linux")]
mod linux_display_backend;
#[cfg(target_os = "linux")]
mod linux_front;
#[cfg(target_os = "linux")]
#[cfg_attr(feature = "webdriver", allow(dead_code))]
mod linux_library_loading;
#[cfg(any(target_os = "linux", test))]
mod linux_media_permission;
#[cfg(target_os = "linux")]
mod linux_media_scan;
#[cfg(target_os = "linux")]
mod linux_network;
#[cfg(target_os = "linux")]
mod linux_screen_edges;
#[cfg(target_os = "linux")]
mod linux_touchpad;
mod linux_voice;
mod lockdown_lifecycle;
#[cfg(target_os = "linux")]
static LINUX_NETWORK: linux_network::Coordinator = linux_network::Coordinator::new();
mod network_allowlist;
mod network_probe;
mod reference_navigation;
mod shutdown;
mod updates;
#[cfg(not(feature = "webdriver"))]
mod webview_automation;
#[cfg(target_os = "windows")]
mod windows_firewall;
#[cfg(any(target_os = "windows", test))]
mod windows_media_origin;
#[cfg(any(target_os = "windows", test))]
mod windows_webview;

use base64::Engine as _;
use core_rs::exam::{
    evaluate_readiness, CheckOutcome, DeviceState, EnforcementDecision, KeyboardInterceptResult,
    LockdownConfig, NetworkCheckResult, ProcessScanResult, ReadinessReport, SessionPolicy,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future as _;
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

const MAX_FACE_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_FACE_IMAGE_PIXELS: u64 = 2_000_000;
const EXPECTED_BLAZEFACE_ASSETS: &[(&str, &str, u64)] = &[
    (
        "group1-shard1of1.bin",
        "60b481ab6c19352673cdb21e02e639f90883db1393ac52d07c7ea4e1e11cb2cd",
        401768,
    ),
    (
        "model.json",
        "7b6bb6f35e5a7899232de51dda8bf514ef9664ca7ec58388c9fecc088c883b58",
        64036,
    ),
];
// ── Violation log ─────────────────────────────────────────────────────────────

// SEC-4: every event carries a monotonic `seq` and a hash-chain link
// (`prev_hash` → `hash`). Together they make the local spool tamper-EVIDENT:
// the server (which already receives events in near-real-time and is the system
// of record) can detect suppression (a gap in `seq` that never arrives),
// reordering, or any edit (a broken chain link / mismatched `hash`). The new
// fields default on deserialize so spool files written before this change still
// load. See `next_chain_link` for the digest definition the server re-computes.
#[derive(Serialize, Deserialize, Clone)]
struct ViolationEntry {
    kind: String,
    detail: String,
    ts: u64,
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    prev_hash: String,
    #[serde(default)]
    hash: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct ProctoringEventEntry {
    kind: String,
    detail: String,
    ts: u64,
    payload: serde_json::Value,
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    prev_hash: String,
    #[serde(default)]
    hash: String,
}

static VIOLATION_LOG: OnceLock<Mutex<RecentEventLog<ViolationEntry>>> = OnceLock::new();
static PROCTORING_LOG: OnceLock<Mutex<RecentEventLog<ProctoringEventEntry>>> = OnceLock::new();
// True while a real exam lockdown (lock_desktop) owns the keyboard intercept.
// Readiness probes consult this so they never tear down a live exam lockdown,
// and release the intercept otherwise (a probe must not leave Cmd+Tab/Cmd+Q
// blocked while the candidate is still on the home screen).
static LOCKDOWN_ENGAGED: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static LOCKDOWN_REQUIRES_KEYBOARD: AtomicBool = AtomicBool::new(false);
static LOCKDOWN_GENERATION: AtomicU64 = AtomicU64::new(0);
// Invalidates queued keyboard probes before teardown or a real session start.
static KEYBOARD_PROBE_EPOCH: AtomicU64 = AtomicU64::new(0);

static LOCKDOWN_LIFECYCLE: OnceLock<Mutex<lockdown_lifecycle::Lifecycle>> = OnceLock::new();
fn lockdown_lifecycle() -> &'static Mutex<lockdown_lifecycle::Lifecycle> {
    LOCKDOWN_LIFECYCLE.get_or_init(|| Mutex::new(lockdown_lifecycle::Lifecycle::default()))
}

fn violation_log() -> &'static Mutex<RecentEventLog<ViolationEntry>> {
    VIOLATION_LOG.get_or_init(|| Mutex::new(RecentEventLog::default()))
}

fn proctoring_log() -> &'static Mutex<RecentEventLog<ProctoringEventEntry>> {
    PROCTORING_LOG.get_or_init(|| Mutex::new(RecentEventLog::default()))
}

fn unix_ts_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ── SEC-4: tamper-evident event chain ─────────────────────────────────────────
//
// Within each origin/session, one monotonic hash chain spans BOTH violation
// and proctoring streams. Pre-session events have their own separate chain. The chain is anchored by a
// per-run nonce (the genesis `prev_hash`), so chains from different app runs are
// distinguishable and cannot be spliced together. The server merges both
// streams by `seq`, then verifies: `seq` is contiguous from 0 (a gap that never
// arrives = suppression), each `prev_hash` equals the previous event's `hash`
// (no reordering/insertion), and each `hash` re-computes (no edits).
//
// This is tamper-EVIDENCE, not prevention: a candidate who fully controls the
// machine can rewrite the on-disk spool, but the server already holds what it
// received, so any divergence is detectable. Unforgeable integrity additionally
// needs a server-ISSUED per-session key (HMAC) held only in memory: that is the
// backend half of this fix and is documented in fable-sec-june-12.md (SEC-4).
struct EventChainState {
    seq: u64,
    prev_hash: String,
}

static EVENT_CHAIN: OnceLock<Mutex<HashMap<Option<event_store::SessionBinding>, EventChainState>>> =
    OnceLock::new();
// Serialize config changes with reservation + append, preventing relabel races.
static EVENT_RECORD_LOCK: Mutex<()> = Mutex::new(());
static EVENT_STORE: OnceLock<event_store::EventStore> = OnceLock::new();
static EVENT_RECORDER: OnceLock<Result<event_recorder::Recorder, String>> = OnceLock::new();
static EVENT_INPUT_REJECTIONS: AtomicU64 = AtomicU64::new(0);
fn event_recorder() -> Result<&'static event_recorder::Recorder, String> {
    EVENT_RECORDER
        .get_or_init(|| {
            event_recorder::Recorder::start(128, |error| note_event_error("record event", error))
        })
        .as_ref()
        .map_err(Clone::clone)
}
fn event_input_valid(kind: &str, detail: &str, payload: Option<&serde_json::Value>) -> bool {
    // Bound queued heap, independently of the exact wire-size limit checked on
    // the recorder. Walk the already parsed Value without copying/serializing it.
    fn weight(value: &serde_json::Value) -> usize {
        match value {
            serde_json::Value::String(text) => text.len(),
            serde_json::Value::Array(values) => values.iter().fold(32, |n, value| {
                n.saturating_add(32).saturating_add(weight(value))
            }),
            serde_json::Value::Object(values) => values.iter().fold(32, |n, (key, value)| {
                n.saturating_add(64)
                    .saturating_add(key.len())
                    .saturating_add(weight(value))
            }),
            _ => 32,
        }
    }
    let valid = kind
        .len()
        .saturating_add(detail.len())
        .saturating_add(payload.map_or(0, weight))
        <= 4 * event_store::MAX_EVENT_BYTES;
    if !valid {
        EVENT_INPUT_REJECTIONS.fetch_add(1, Ordering::Relaxed);
    }
    valid
}
fn queue_native_event(work: impl FnOnce() -> Result<(), String> + Send + 'static) {
    if let Some(Ok(recorder)) = EVENT_RECORDER.get() {
        recorder.try_record(work);
    } else {
        EVENT_INPUT_REJECTIONS.fetch_add(1, Ordering::Relaxed);
    }
}
static EVENT_PERSISTENCE_STATUS: OnceLock<Mutex<EventPersistenceStatus>> = OnceLock::new();
const RECENT_EVENT_LIMIT: usize = 1000;

#[derive(Default, Clone, Serialize)]
struct EventPersistenceStatus {
    failed_writes: u64,
    last_error: Option<String>,
    last_error_at: Option<u64>,
    legacy_unbound_preserved: bool,
    quarantine_notices: u64,
    recorder_rejections: u64,
    pending_recorder_operations: u64,
}
fn event_status() -> &'static Mutex<EventPersistenceStatus> {
    EVENT_PERSISTENCE_STATUS.get_or_init(|| Mutex::new(EventPersistenceStatus::default()))
}
fn note_event_error(operation: &str, error: impl std::fmt::Display) {
    let message = format!("{operation}: {error}");
    eprintln!("AMS local event storage: {message}");
    let mut status = event_status()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    status.last_error = Some(message);
    status.last_error_at = Some(unix_ts_ms());
}
#[tauri::command]
fn get_event_persistence_status() -> EventPersistenceStatus {
    let mut status = event_status()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    status.recorder_rejections = EVENT_INPUT_REJECTIONS.load(Ordering::Relaxed)
        + EVENT_RECORDER
            .get()
            .and_then(|result| result.as_ref().ok())
            .map_or(0, event_recorder::Recorder::rejected);
    status.pending_recorder_operations = EVENT_RECORDER
        .get()
        .and_then(|result| result.as_ref().ok())
        .map_or(0, event_recorder::Recorder::pending);
    status
}
fn local_event_store(app: Option<&tauri::AppHandle>) -> &'static event_store::EventStore {
    EVENT_STORE
        .get_or_init(|| event_store::EventStore::new(proctoring_log_dir(app), &gen_run_nonce()))
}

/// Per-run anchor for the event chain. Unique per process run so the server can
/// tell runs apart; not secret (integrity comes from the server already holding
/// received events, not from this value being unpredictable).
fn gen_run_nonce() -> String {
    let pid = u64::from(std::process::id());
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(b"ams-access-run-nonce-v1");
    hasher.update(pid.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hex::encode(hasher.finalize())
}

fn event_chain() -> &'static Mutex<HashMap<Option<event_store::SessionBinding>, EventChainState>> {
    EVENT_CHAIN.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Reserve the next `(seq, prev_hash, hash)` for an event and advance the chain.
/// `payload_digest` is a hex SHA-256 of the proctoring payload (empty for
/// violations); the server re-computes `hash` over exactly these inputs.
fn next_chain_link(
    ts: u64,
    kind: &str,
    detail: &str,
    payload_digest: &str,
) -> (u64, String, String) {
    // Caller holds EVENT_RECORD_LOCK; scope cannot change before append.
    let binding = event_record_binding()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let mut chains = event_chain()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    chain_link_for(&mut chains, binding, ts, kind, detail, payload_digest)
}

fn chain_link_for(
    chains: &mut HashMap<Option<event_store::SessionBinding>, EventChainState>,
    binding: Option<event_store::SessionBinding>,
    ts: u64,
    kind: &str,
    detail: &str,
    payload_digest: &str,
) -> (u64, String, String) {
    let chain = chains.entry(binding).or_insert_with(|| EventChainState {
        seq: 0,
        prev_hash: gen_run_nonce(),
    });
    let seq = chain.seq;
    let prev_hash = chain.prev_hash.clone();

    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(ts.to_le_bytes());
    hasher.update(kind.as_bytes());
    hasher.update([0u8]);
    hasher.update(detail.as_bytes());
    hasher.update([0u8]);
    hasher.update(payload_digest.as_bytes());
    hasher.update([0u8]);
    hasher.update(prev_hash.as_bytes());
    let hash = hex::encode(hasher.finalize());

    chain.seq = seq.wrapping_add(1);
    chain.prev_hash = hash.clone();
    (seq, prev_hash, hash)
}

fn payload_digest(payload: &serde_json::Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(payload.to_string().as_bytes());
    hex::encode(hasher.finalize())
}

fn violation_entry(kind: &str, detail: &str, ts: u64) -> ViolationEntry {
    let (seq, prev_hash, hash) = next_chain_link(ts, kind, detail, "");
    ViolationEntry {
        kind: kind.to_string(),
        detail: detail.to_string(),
        ts,
        seq,
        prev_hash,
        hash,
    }
}

fn proctoring_log_dir(app: Option<&tauri::AppHandle>) -> PathBuf {
    if let Some(app) = app {
        if let Ok(dir) = app.path().app_data_dir() {
            return dir.join("proctoring");
        }
    }

    std::env::temp_dir().join("ams_access").join("proctoring")
}

fn persist_jsonl<T: Serialize>(
    app: Option<&tauri::AppHandle>,
    stream: event_store::EventStream,
    entry: &T,
) -> Result<usize, String> {
    let binding = event_record_binding()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let refused = |error: std::io::Error| {
        event_status()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .failed_writes += 1;
        format!("append audit event: {error}")
    };
    match local_event_store(app).append(binding.as_ref(), stream, entry) {
        Ok(event_store::Appended::Stored(size)) => Ok(size),
        // Kept in memory and sent from there, so the page need not send its copy.
        Ok(event_store::Appended::Held(size, error)) => {
            note_event_error("kept in memory", refused(error));
            if let Some(binding) = binding {
                report_full_storage(app, binding);
            }
            Ok(size)
        }
        Err(error) => Err(refused(error)),
    }
}

/// Tell staff once per session that events may be missing after a restart. The page
/// reports the same of its own storage, but the browser answers from memory and
/// learns of a full disk late or never; this is the first to know. The caller holds
/// `EVENT_RECORD_LOCK`.
fn report_full_storage(app: Option<&tauri::AppHandle>, binding: event_store::SessionBinding) {
    static REPORTED: Mutex<Vec<event_store::SessionBinding>> = Mutex::new(Vec::new());
    {
        let mut reported = REPORTED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if reported.contains(&binding) {
            return;
        }
        reported.push(binding);
    }
    let _ = write_proctoring_event(
        app,
        "device_storage_full",
        "The storage of this device is full or cannot be written. Events are kept in the open app until they are sent, and are lost if it closes first. This is not an action of the candidate.",
        serde_json::json!({ "severity": "info" }),
        unix_ts_ms(),
    );
}

const RECENT_EVENT_BYTES: usize = 4 * 1024 * 1024;
struct RecentEventLog<T> {
    entries: VecDeque<(T, usize)>,
    bytes: usize,
}
impl<T> Default for RecentEventLog<T> {
    fn default() -> Self {
        Self {
            entries: VecDeque::new(),
            bytes: 0,
        }
    }
}
impl<T> RecentEventLog<T> {
    fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
    fn push(&mut self, entry: T, size: usize) {
        if size > event_store::MAX_EVENT_BYTES {
            return;
        }
        self.bytes += size;
        self.entries.push_back((entry, size));
        while self.entries.len() > RECENT_EVENT_LIMIT || self.bytes > RECENT_EVENT_BYTES {
            if let Some((_, size)) = self.entries.pop_front() {
                self.bytes -= size;
            }
        }
    }
}
impl<T: Clone> RecentEventLog<T> {
    fn snapshot(&self) -> Vec<T> {
        self.entries
            .iter()
            .map(|(entry, _)| entry.clone())
            .collect()
    }
}
fn remember_event<T>(log: &Mutex<RecentEventLog<T>>, entry: T, size: usize) {
    log.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(entry, size);
}

fn remember_after_persist<T: Serialize>(
    log: &Mutex<RecentEventLog<T>>,
    entry: T,
    persisted: Result<usize, String>,
) -> Result<(), String> {
    let size = persisted
        .as_ref()
        .copied()
        .unwrap_or_else(|_| serde_json::to_vec(&entry).map_or(usize::MAX, |bytes| bytes.len()));
    remember_event(log, entry, size);
    persisted.map(|_| ())
}

// Native uploads and probes use the platform verifier, just like the webview.
// reqwest 0.13 with rustls uses rustls-platform-verifier by default. Keep
// certificate and hostname validation enabled; no retry with weakened TLS.
fn platform_http_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
}

fn record_violation(app: Option<&tauri::AppHandle>, kind: &str, detail: &str) {
    if !event_input_valid(kind, detail, None) {
        return;
    }
    let (app, kind, detail, ts) = (
        app.cloned(),
        kind.to_owned(),
        detail.to_owned(),
        unix_ts_ms(),
    );
    queue_native_event(move || record_violation_now(app.as_ref(), &kind, &detail, ts));
}
fn record_violation_now(
    app: Option<&tauri::AppHandle>,
    kind: &str,
    detail: &str,
    ts: u64,
) -> Result<(), String> {
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let entry = violation_entry(kind, detail, ts);
    let persisted = persist_jsonl(app, event_store::EventStream::Violation, &entry);
    remember_after_persist(violation_log(), entry, persisted)
}

// ── Session-bound event streaming ────────────────────────────────────────────
// Scope is fixed when recorded; only delivery acknowledgment advances its
// cursor. Legacy/unbound data is preserved and never assigned to a new session.
#[derive(Clone)]
struct EventSyncConfig {
    binding: event_store::SessionBinding,
    api_url: String,
    session_id: String,
    /// Participant bearer token. Every session endpoint requires it: this
    /// app cannot hold the platform's internal secret, because it runs on a
    /// machine the candidate controls and anything shipped inside it is
    /// theirs.
    token: String,
    device_id: Option<reqwest::header::HeaderValue>,
    // Each configuration owns one revocable lease, including token refreshes
    // for the same binding. Stale requests cannot acknowledge a newer lease.
    lease: Arc<tokio::sync::watch::Sender<bool>>,
}

static EVENT_RECORD_BINDING: OnceLock<Mutex<Option<event_store::SessionBinding>>> = OnceLock::new();
fn event_record_binding() -> &'static Mutex<Option<event_store::SessionBinding>> {
    EVENT_RECORD_BINDING.get_or_init(|| Mutex::new(None))
}

static EVENT_SYNC_CONFIG: OnceLock<Mutex<Option<EventSyncConfig>>> = OnceLock::new();

fn event_sync_config() -> &'static Mutex<Option<EventSyncConfig>> {
    EVENT_SYNC_CONFIG.get_or_init(|| Mutex::new(None))
}

/// A disarmed session whose spool still held events. The uploader keeps
/// sending that backlog under the credentials it was armed with until it is
/// empty, the server refuses the token, or `EVENT_DRAIN_WINDOW` passes. Never
/// persisted: whatever is left at exit waits on disk for the next time that
/// session is armed (`next_batch` reads earlier runs of the same session).
struct EventDrain {
    config: EventSyncConfig,
    until: Instant,
}
/// One drain per disarmed session: a later session armed and disarmed on the
/// same machine must not cut off an earlier one's backlog.
static EVENT_DRAINS: Mutex<Vec<EventDrain>> = Mutex::new(Vec::new());
const EVENT_DRAIN_WINDOW: Duration = Duration::from_secs(10 * 60);
// One batch in flight at a time, shared by the background uploader and an
// explicit flush, so the same batch is never sent twice concurrently.
static EVENT_UPLOAD_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Set when the sitting ends (the exit teardown starts) and cleared when a
/// session is armed. While set, native watchers (focus, kiosk, sleep, input,
/// clipboard) record nothing: the device is being released, or was, and the
/// candidate using their own machine is not an incident. Explicit records,
/// such as a failed lockdown cleanup, are still written.
static PROCTORING_WATCHERS_SILENCED: AtomicBool = AtomicBool::new(false);
fn watchers_silenced() -> bool {
    PROCTORING_WATCHERS_SILENCED.load(Ordering::SeqCst)
}
/// The watcher sink: what a background watcher observed, unless the sitting
/// is over.
fn record_watcher_event(
    app: Option<&tauri::AppHandle>,
    kind: &str,
    detail: &str,
    payload: serde_json::Value,
) {
    when_watching(|| record_proctoring_event(app, kind, detail, payload));
}
/// Runs a watcher's record only while the sitting is on.
fn when_watching(record: impl FnOnce()) {
    if !watchers_silenced() {
        record();
    }
}

/// Moves on every configure_event_stream (arm, disarm, token refresh). A
/// loop parked after a 401 waits on this rather than on its config's lease,
/// which a disarm hands to the drain without revoking.
static EVENT_CONFIG_GENERATION: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();
fn config_generation() -> &'static tokio::sync::watch::Sender<u64> {
    EVENT_CONFIG_GENERATION.get_or_init(|| tokio::sync::watch::channel(0).0)
}
fn config_generation_now() -> u64 {
    *config_generation().borrow()
}
#[cfg(not(test))]
const PARKED_DRAIN_INTERVAL: Duration = Duration::from_secs(EVENT_SYNC_INTERVAL_SECS);
#[cfg(test)]
const PARKED_DRAIN_INTERVAL: Duration = Duration::from_millis(200);

const EVENT_SYNC_INTERVAL_SECS: u64 = 5;
const EVENT_SYNC_MAX_BACKOFF_SECS: u64 = 60;
const EVENT_SYNC_MAX_BATCH: usize = 200;

/// Arm (or disarm, with `session_id: None`) the violation/proctoring event
/// uploader. Called by the frontend as soon as a server session id exists.
#[tauri::command]
async fn configure_event_stream(
    api_url: String,
    session_id: Option<String>,
    token: Option<String>,
    device_id: Option<String>,
    preserve_binding: Option<bool>,
) -> Result<(), String> {
    // Disarming must always work.
    let _step = session_id.is_some().then(updates::exam_step).transpose()?;
    event_recorder()?
        .submit(move || {
            configure_event_stream_now(
                api_url,
                session_id,
                token,
                device_id,
                preserve_binding.unwrap_or(false),
            );
            Ok(())
        })
        .await
}
fn configure_event_stream_now(
    api_url: String,
    session_id: Option<String>,
    token: Option<String>,
    device_id: Option<String>,
    preserve_binding: bool,
) {
    // Before the locks below: the watch asks for the binding while it is held.
    if session_id.is_none() && !preserve_binding {
        exam_watch::signed_out();
    }
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut config = event_sync_config()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let token = token.unwrap_or_default();
    let next = session_id
        .filter(|session| !session.trim().is_empty())
        .filter(|_| !api_url.trim().is_empty() && !token.trim().is_empty())
        .and_then(|session| {
            event_store::SessionBinding::new(&api_url, &session)
                .ok()
                .map(|binding| EventSyncConfig {
                    binding,
                    api_url: api_url.trim().trim_end_matches('/').into(),
                    session_id: session.trim().into(),
                    token: token.trim().into(),
                    device_id: device_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .and_then(|value| reqwest::header::HeaderValue::from_str(value).ok()),
                    lease: Arc::new(tokio::sync::watch::channel(false).0),
                })
        });
    let mut recording = event_record_binding()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let next_binding = next
        .as_ref()
        .map(|config| config.binding.clone())
        .or_else(|| preserve_binding.then(|| recording.clone()).flatten());
    if *recording != next_binding {
        if let (Some(previous), Some(store)) = (recording.as_ref(), EVENT_STORE.get()) {
            if let Err(error) = store.close_binding(previous) {
                note_event_error("close previous event run", error);
            }
        }
        violation_log()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
        proctoring_log()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }
    *recording = next_binding;
    let mut drains = EVENT_DRAINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // Drop one session's drain (it is armed again, or replaced by a newer
    // drain of the same session), revoking its in-flight request.
    let take_drain = |drains: &mut Vec<EventDrain>, binding: &event_store::SessionBinding| {
        drains.retain(|drain| {
            let other = &drain.config.binding != binding;
            if !other {
                drain.config.lease.send_replace(true);
            }
            other
        });
    };
    if let Some(armed) = next.as_ref() {
        // A new sitting: its watchers report again.
        PROCTORING_WATCHERS_SILENCED.store(false, Ordering::SeqCst);
        // The same session armed again: its own config uploads the backlog.
        take_drain(&mut drains, &armed.binding);
    }
    if let Some(previous) = config.as_ref() {
        if next
            .as_ref()
            .is_none_or(|armed| armed.binding != previous.binding)
        {
            // Disarmed (or another session armed) with events possibly still
            // spooled: keep delivering them. The drain carries on with the
            // same lease, so a batch already sent (a flush cut off by its
            // limit, say) may still complete and acknowledge rather than be
            // sent a second time.
            take_drain(&mut drains, &previous.binding);
            drains.push(EventDrain {
                config: previous.clone(),
                until: Instant::now() + EVENT_DRAIN_WINDOW,
            });
        } else {
            // The same session re-armed (a token refresh): a new owner.
            previous.lease.send_replace(true);
        }
    }
    *config = next;
    config_generation().send_modify(|generation| *generation = generation.wrapping_add(1));
}

/// The exit teardown has started: native watchers stop recording against the
/// session before the window and lockdown are released (see
/// `PROCTORING_WATCHERS_SILENCED`). Arming a session turns them back on.
#[tauri::command]
fn end_proctoring_watchers(app: tauri::AppHandle) {
    end_proctoring_watchers_now(Some(&app));
}
fn end_proctoring_watchers_now(app: Option<&tauri::AppHandle>) {
    // What is still open ends with the exam, so it is said before the silence.
    if !watchers_silenced() {
        exam_watch::finish(app);
    }
    PROCTORING_WATCHERS_SILENCED.store(true, Ordering::SeqCst);
}

/// The sitting is over and the device released (the finish receipt is on
/// screen): attribute nothing more to this session. Native watchers keep
/// running for as long as the app does (sleep, focus), and a finished
/// candidate using their own machine is not an incident.
///
/// Unlike disarming, the upload configuration and its lease are kept, so
/// everything recorded before this point is still delivered.
#[tauri::command]
async fn stop_event_recording() -> Result<(), String> {
    event_recorder()?
        .submit(|| {
            stop_event_recording_now();
            Ok(())
        })
        .await
}
fn stop_event_recording_now() {
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut recording = event_record_binding()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(previous) = recording.take() else {
        return;
    };
    if let Some(store) = EVENT_STORE.get() {
        if let Err(error) = store.close_binding(&previous) {
            note_event_error("close finished event run", error);
        }
    }
    violation_log()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
    proctoring_log()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
}

// Poll revocation before delivery so an already revoked lease never starts a
// request. Dropping the request future cancels pending I/O; bytes already sent
// cannot be recalled, so acknowledgement is independently guarded below.
async fn while_event_lease_active<T>(
    config: &EventSyncConfig,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    let mut revoked = config.lease.subscribe();
    let cancellation = revoked.wait_for(|revoked| *revoked);
    tokio::pin!(cancellation);
    tokio::pin!(work);
    std::future::poll_fn(|cx| {
        if cancellation.as_mut().poll(cx).is_ready() {
            return std::task::Poll::Ready(None);
        }
        work.as_mut().poll(cx).map(Some)
    })
    .await
}

fn acknowledge_current_event_batch(
    store: &event_store::EventStore,
    config: &EventSyncConfig,
    batch: &event_store::UploadBatch,
) -> std::io::Result<bool> {
    // Keep the ownership check and disk checkpoint atomic with revocation.
    let current = event_sync_config()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let drains = EVENT_DRAINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let owns = |candidate: &EventSyncConfig| Arc::ptr_eq(&candidate.lease, &config.lease);
    if !current.as_ref().is_some_and(owns) && !drains.iter().any(|d| owns(&d.config)) {
        return Ok(false);
    }
    store.acknowledge(&config.binding, batch)?;
    Ok(true)
}

/// What one upload response means for the batch it carried.
#[derive(Debug, PartialEq)]
enum UploadVerdict {
    Delivered,
    /// The server will never accept this batch (e.g. 422). Retrying it would
    /// block every later event, sleep and focus evidence included.
    Refused(u16),
    Unauthorized,
    Retry,
}

fn upload_verdict(status: u16) -> UploadVerdict {
    match status {
        200..=299 => UploadVerdict::Delivered,
        401 => UploadVerdict::Unauthorized,
        408 | 429 => UploadVerdict::Retry,
        400..=499 => UploadVerdict::Refused(status),
        _ => UploadVerdict::Retry,
    }
}

fn event_upload_request(
    client: &reqwest::Client,
    config: &EventSyncConfig,
) -> reqwest::RequestBuilder {
    let url = format!(
        "{}/participant/sessions/{}/events",
        config.api_url, config.session_id
    );
    let request = client
        .post(url)
        .bearer_auth(&config.token)
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    match &config.device_id {
        Some(device_id) => request.header("X-Device-Id", device_id.clone()),
        None => request,
    }
}

fn spawn_event_sync_task(app: tauri::AppHandle) {
    let store = local_event_store(Some(&app));
    let dir = proctoring_log_dir(Some(&app));
    let legacy = [
        "violations.jsonl",
        "proctoring-events.jsonl",
        "sync-state.json",
    ]
    .iter()
    .any(|name| dir.join(name).exists());
    event_status()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .legacy_unbound_preserved = legacy;
    if legacy {
        eprintln!(
            "AMS event storage: legacy unbound audit files preserved; not assigned to this session"
        );
    }
    tauri::async_runtime::spawn(async move {
        let client = match platform_http_client_builder()
            .timeout(Duration::from_secs(10))
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                note_event_error("construct event uploader", error);
                return;
            }
        };
        let mut delay = EVENT_SYNC_INTERVAL_SECS;
        let mut next_cleanup = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            if Instant::now() >= next_cleanup {
                match tauri::async_runtime::spawn_blocking(move || {
                    store.cleanup_acknowledged(std::time::SystemTime::now())
                })
                .await
                {
                    Ok(Ok(_)) => {}
                    error => note_event_error("acknowledged spool retention", format!("{error:?}")),
                }
                // Face thumbnails have their own, shorter clock. The pass
                // above only deletes runs that are closed, thirty days old
                // and fully acknowledged, and it skips `unbound` entirely --
                // so if upload has been failing, or the app crashed before
                // close, the images stayed on disk for good. This one keeps
                // the diagnostic record and removes only the photograph.
                match tauri::async_runtime::spawn_blocking(move || {
                    store.redact_stale_thumbnails(std::time::SystemTime::now())
                })
                .await
                {
                    Ok(Ok(_)) => {}
                    error => note_event_error("thumbnail retention", format!("{error:?}")),
                }
                next_cleanup = Instant::now() + Duration::from_secs(60 * 60);
            }
            let seen = config_generation_now();
            let config = event_sync_config()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            let outcome = match &config {
                Some(config) => upload_next_batch(&client, store, config).await,
                None => BatchOutcome::Idle,
            };
            // Drains move every round, whatever the armed session did.
            prune_drains(Instant::now());
            drain_backlog(&client, store).await;
            match outcome {
                BatchOutcome::Idle | BatchOutcome::Sent => delay = EVENT_SYNC_INTERVAL_SECS,
                BatchOutcome::Revoked => {}
                // Retrying a token the server rejects only spins. Park until
                // the configuration changes (a refresh, another session armed,
                // a disarm), then read it again at once.
                BatchOutcome::Unauthorized => {
                    if let Some(config) = &config {
                        park_after_unauthorized(&client, store, config, seen).await;
                    }
                    delay = 1;
                }
                BatchOutcome::Retry => delay = (delay * 2).min(EVENT_SYNC_MAX_BACKOFF_SECS),
            }
        }
    });
}

/// What one upload attempt did.
#[derive(Debug, PartialEq)]
enum BatchOutcome {
    /// Nothing is spooled for this session.
    Idle,
    /// A batch was delivered (or refused for good and quarantined) and
    /// acknowledged on disk.
    Sent,
    /// The lease was revoked while the batch was in flight; it stays spooled.
    Revoked,
    Unauthorized,
    /// Transient failure; the batch stays spooled.
    Retry,
}

/// Send the next spooled batch of `config`'s session, once.
async fn upload_next_batch(
    client: &reqwest::Client,
    store: &'static event_store::EventStore,
    config: &EventSyncConfig,
) -> BatchOutcome {
    let _gate = EVENT_UPLOAD_GATE.lock().await;
    let binding = config.binding.clone();
    let read = tauri::async_runtime::spawn_blocking(move || {
        store.next_batch(&binding, EVENT_SYNC_MAX_BATCH, event_store::MAX_BATCH_BYTES)
    })
    .await;
    let mut batch = match read {
        Ok(Ok(Some(batch))) => batch,
        Ok(Ok(None)) => return BatchOutcome::Idle,
        error => {
            note_event_error("read event batch", format!("{error:?}"));
            return BatchOutcome::Retry;
        }
    };
    for notice in &batch.notices {
        event_status()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .quarantine_notices += 1;
        note_event_error("audit evidence quarantined / explicit gap", notice);
    }
    let verdict = if batch.events.is_empty() {
        // Only preserved quarantine bytes moved the cursor; no server
        // event is falsely acknowledged and no empty POST is needed.
        UploadVerdict::Delivered
    } else {
        let request = event_upload_request(client, config)
            .body(std::mem::take(&mut batch.body))
            .send();
        match while_event_lease_active(config, request).await {
            None => return BatchOutcome::Revoked,
            Some(Ok(response)) => {
                let status = response.status().as_u16();
                let verdict = upload_verdict(status);
                if verdict != UploadVerdict::Delivered {
                    note_event_error("upload event batch", format!("HTTP {status}"));
                }
                verdict
            }
            Some(Err(error)) => {
                note_event_error("upload event batch", error.without_url());
                UploadVerdict::Retry
            }
        }
    };
    match verdict {
        UploadVerdict::Delivered | UploadVerdict::Refused(_) => {
            let refused = match verdict {
                UploadVerdict::Refused(status) => Some(format!("HTTP {status}")),
                _ => None,
            };
            let config = config.clone();
            match tauri::async_runtime::spawn_blocking(move || {
                if let Some(reason) = &refused {
                    // Without room for the note the events still move on: the ones
                    // behind them would wait for ever.
                    if let Err(error) = store.quarantine_refused(&config.binding, &batch, reason) {
                        note_event_error("note refused events", error);
                    }
                    event_status()
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .quarantine_notices += 1;
                    note_event_error("audit evidence quarantined / refused by server", reason);
                }
                acknowledge_current_event_batch(store, &config, &batch)
            })
            .await
            {
                Ok(Ok(true)) => BatchOutcome::Sent,
                Ok(Ok(false)) => BatchOutcome::Revoked,
                error => {
                    note_event_error("acknowledge event batch", format!("{error:?}"));
                    BatchOutcome::Retry
                }
            }
        }
        UploadVerdict::Unauthorized => BatchOutcome::Unauthorized,
        UploadVerdict::Retry => BatchOutcome::Retry,
    }
}

/// Drop the drains whose window has passed at `now`.
fn prune_drains(now: Instant) {
    EVENT_DRAINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|drain| now < drain.until);
}
/// The drains still within their window.
fn live_drains() -> Vec<EventSyncConfig> {
    prune_drains(Instant::now());
    EVENT_DRAINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .map(|drain| drain.config.clone())
        .collect()
}

/// True once the configuration has moved past `seen` or `config`'s lease is
/// revoked; false when `limit` passes first.
async fn config_changed(config: &EventSyncConfig, seen: u64, limit: Duration) -> bool {
    let mut generation = config_generation().subscribe();
    let mut lease = config.lease.subscribe();
    let moved = generation.wait_for(|now| *now != seen);
    let revoked = lease.wait_for(|revoked| *revoked);
    tokio::pin!(moved);
    tokio::pin!(revoked);
    let either = std::future::poll_fn(|cx| {
        if moved.as_mut().poll(cx).is_ready() || revoked.as_mut().poll(cx).is_ready() {
            return std::task::Poll::Ready(());
        }
        std::task::Poll::Pending
    });
    tokio::time::timeout(limit, either).await.is_ok()
}

/// After a 401: wait for any configuration change, servicing the drains
/// every `PARKED_DRAIN_INTERVAL` meanwhile, so another candidate's sitting
/// and other sessions' backlogs are never held up by a dead token.
async fn park_after_unauthorized(
    client: &reqwest::Client,
    store: &'static event_store::EventStore,
    config: &EventSyncConfig,
    seen: u64,
) {
    while !config_changed(config, seen, PARKED_DRAIN_INTERVAL).await {
        prune_drains(Instant::now());
        drain_backlog(client, store).await;
    }
}
/// Forget a drain whose backlog is delivered or whose token is dead.
fn end_drain(config: &EventSyncConfig) {
    EVENT_DRAINS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|drain| !Arc::ptr_eq(&drain.config.lease, &config.lease));
}

/// One attempt on each disarmed session's backlog. True when any batch went
/// out (the loop then uses its normal interval rather than a backoff).
async fn drain_backlog(client: &reqwest::Client, store: &'static event_store::EventStore) -> bool {
    write_down_held_events(store).await;
    let mut sent = false;
    for config in live_drains() {
        let outcome = upload_next_batch(client, store, &config).await;
        if matches!(outcome, BatchOutcome::Idle | BatchOutcome::Unauthorized) {
            // Delivered in full, or the token is dead: nothing more to do.
            end_drain(&config);
        }
        sent |= outcome == BatchOutcome::Sent;
    }
    sent
}

/// Put on the disk what it refused before, if it has room again. Also for sessions
/// nobody uploads any more. Not while a batch is on its way.
async fn write_down_held_events(store: &'static event_store::EventStore) {
    if !store.waits_for_room() {
        return;
    }
    let _gate = EVENT_UPLOAD_GATE.lock().await;
    let written = tauri::async_runtime::spawn_blocking(|| store.write_down_held()).await;
    if !matches!(written, Ok(Ok(()))) {
        note_event_error("write down held events", format!("{written:?}"));
    }
}

/// How long a flush's upload may keep running in the background after the
/// caller stopped waiting: a request already sent gets this long to be
/// answered and acknowledged before it counts as unsent.
const FLUSH_IN_FLIGHT_WINDOW: Duration = Duration::from_secs(15);

/// Upload everything spooled for `config` now. The caller waits until the
/// spool is empty or `limit` passes, and gets true when nothing is left. The
/// upload itself carries on in the background for up to
/// `FLUSH_IN_FLIGHT_WINDOW`, holding the upload gate, so a batch the server
/// is already answering is acknowledged rather than posted again by the
/// drain. A batch still unanswered after that stays on disk (at least once).
async fn flush_event_backlog(
    client: &reqwest::Client,
    store: &'static event_store::EventStore,
    config: &EventSyncConfig,
    limit: Duration,
) -> bool {
    let (client, config) = (client.clone(), config.clone());
    let work = tauri::async_runtime::spawn(async move {
        tokio::time::timeout(FLUSH_IN_FLIGHT_WINDOW, async {
            loop {
                match upload_next_batch(&client, store, &config).await {
                    BatchOutcome::Idle => return true,
                    BatchOutcome::Sent => {}
                    _ => return false,
                }
            }
        })
        .await
        .unwrap_or(false)
    });
    matches!(tokio::time::timeout(limit, work).await, Ok(Ok(true)))
}

/// Send what every session still holds, within one total `limit`: the armed
/// session first, then each disarmed session's drain (a drain emptied here
/// ends). True when nothing is left anywhere.
async fn flush_all_backlogs(
    client: &reqwest::Client,
    store: &'static event_store::EventStore,
    limit: Duration,
) -> bool {
    let deadline = Instant::now() + limit;
    let armed = event_sync_config()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let mut everything = true;
    for (config, drain) in armed
        .into_iter()
        .map(|config| (config, false))
        .chain(live_drains().into_iter().map(|config| (config, true)))
    {
        let left = deadline.saturating_duration_since(Instant::now());
        let done = !left.is_zero() && flush_event_backlog(client, store, &config, left).await;
        if done && drain {
            end_drain(&config);
        }
        everything &= done;
    }
    everything
}

/// The bound a caller may ask a flush to hold an exit for: 3 s by default,
/// never more than 5 s.
fn flush_limit(timeout_ms: Option<u64>) -> Duration {
    Duration::from_millis(timeout_ms.unwrap_or(3000).min(5000))
}

/// The flush's client. Its request timeout is the in-flight window, not the
/// caller's wait: the caller stops waiting at its limit, but a request
/// already sent must be allowed to complete (see `flush_event_backlog`).
fn event_upload_client() -> Result<reqwest::Client, String> {
    platform_http_client_builder()
        .timeout(FLUSH_IN_FLIGHT_WINDOW)
        .build()
        .map_err(|error| error.to_string())
}

/// Send what is spooled before an exit (Leave, sign-out, quit): the armed
/// session and every drain. Bounded by `timeout_ms` (see `flush_limit`).
/// Whatever is left keeps uploading in the background while the app runs
/// (see `EventDrain`). Resolves to true when nothing is left.
#[tauri::command]
async fn flush_event_stream(
    app: tauri::AppHandle,
    timeout_ms: Option<u64>,
) -> Result<bool, String> {
    let limit = flush_limit(timeout_ms);
    let client = event_upload_client()?;
    Ok(flush_all_backlogs(&client, local_event_store(Some(&app)), limit).await)
}

/// The app is exiting: one bounded attempt to send every session's spool
/// (quitting would otherwise end the drains). Runs on its own thread and is
/// abandoned after `limit`: it never holds the exit longer, and a panic in it
/// is contained. Whatever is left stays on disk for the next time that
/// session is armed.
fn flush_spool_on_exit(store: Option<&'static event_store::EventStore>, limit: Duration) {
    let Some(store) = store else {
        return;
    };
    run_bounded_on_own_thread(limit, move || {
        tauri::async_runtime::block_on(async {
            // First: what is only in memory ends with the app.
            write_down_held_events(store).await;
            if let Ok(client) = event_upload_client() {
                flush_all_backlogs(&client, store, limit).await;
            }
        })
    });
}
/// Runs `work` on its own thread and waits for it at most `limit` plus a
/// small margin; a panic in it is contained. The work is abandoned, not
/// cancelled, when the wait ends.
fn run_bounded_on_own_thread(limit: Duration, work: impl FnOnce() + Send + 'static) {
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let spawned = std::thread::Builder::new()
        .name("ams-exit-event-flush".into())
        .spawn(move || {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
            let _ = done.send(());
        });
    if spawned.is_ok() {
        let _ = finished.recv_timeout(limit + Duration::from_millis(250));
    }
}

fn record_proctoring_event(
    app: Option<&tauri::AppHandle>,
    kind: &str,
    detail: &str,
    payload: serde_json::Value,
) {
    if !event_input_valid(kind, detail, Some(&payload)) {
        return;
    }
    let (app, kind, detail, ts) = (
        app.cloned(),
        kind.to_owned(),
        detail.to_owned(),
        unix_ts_ms(),
    );
    queue_native_event(move || {
        record_proctoring_event_now(app.as_ref(), &kind, &detail, payload, ts)
    });
}
fn record_proctoring_event_now(
    app: Option<&tauri::AppHandle>,
    kind: &str,
    detail: &str,
    payload: serde_json::Value,
    ts: u64,
) -> Result<(), String> {
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    write_proctoring_event(app, kind, detail, payload, ts)
}
/// The caller holds `EVENT_RECORD_LOCK`.
fn write_proctoring_event(
    app: Option<&tauri::AppHandle>,
    kind: &str,
    detail: &str,
    payload: serde_json::Value,
    ts: u64,
) -> Result<(), String> {
    let (detail, payload) = exam_watch::with_tail(kind, detail, payload, ts);
    let digest = payload_digest(&payload);
    let (seq, prev_hash, hash) = next_chain_link(ts, kind, &detail, &digest);
    let entry = ProctoringEventEntry {
        kind: kind.to_owned(),
        detail,
        ts,
        payload,
        seq,
        prev_hash,
        hash,
    };
    let persisted = persist_jsonl(app, event_store::EventStream::Proctoring, &entry);
    remember_after_persist(proctoring_log(), entry, persisted)
}

#[cfg(target_os = "windows")]
fn severity_str(s: platform_rs::kiosk::Severity) -> &'static str {
    use platform_rs::kiosk::Severity::{High, Info, Low, Medium};
    match s {
        Info => "info",
        Low => "low",
        Medium => "medium",
        High => "high",
    }
}

#[cfg(target_os = "windows")]
fn execute_kiosk_action(
    app: &tauri::AppHandle,
    exam_hwnd: isize,
    action: platform_rs::kiosk::Action,
) {
    use platform_rs::kiosk::Action;
    use tauri::{Emitter, Manager};
    match action {
        Action::ReassertFullscreen => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_fullscreen(true);
            }
            // Without effect while the window counts as full screen, also when
            // the display has another size by now.
            platform_rs::windows::cover_display(exam_hwnd);
        }
        Action::ReassertAlwaysOnTop => {
            // The window library does nothing when it believes the window is on
            // top already.
            platform_rs::windows::put_on_top(exam_hwnd);
        }
        Action::NudgeForeground => platform_rs::windows::set_exam_foreground(exam_hwnd),
        Action::Report {
            event,
            severity,
            detail,
        } => {
            // One record per incident. Both streams upload to the same
            // route, so writing to both sent every report twice.
            record_watcher_event(
                Some(app),
                event,
                &detail,
                serde_json::json!({ "severity": severity_str(severity), "source": "kiosk" }),
            );
            tell_page_about_lockdown(app, event, &detail);
        }
        Action::ResumeBannerAndReport {
            ever_locked,
            duration_ms,
        } => {
            let detail = format!("away {}s", duration_ms / 1000);
            record_watcher_event(
                Some(app),
                "focus_resumed",
                &detail,
                serde_json::json!({
                    "severity": "info",
                    "duration_ms": duration_ms,
                    "ever_locked": ever_locked,
                    "source": "kiosk"
                }),
            );
            let _ = app.emit(
                "lockdown-event",
                serde_json::json!({
                    "kind": "focus_resumed",
                    "detail": detail,
                    "duration_ms": duration_ms,
                    "ever_locked": ever_locked,
                }),
            );
        }
    }
}

#[cfg(target_os = "windows")]
fn tell_page_about_lockdown(app: &tauri::AppHandle, event: &str, detail: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "lockdown-event",
        serde_json::json!({ "kind": event, "detail": detail }),
    );
}

/// Does what the focus watch decided. What staff already read in another entry is only
/// told to the page.
#[cfg(target_os = "windows")]
fn run_kiosk_action(
    app: &tauri::AppHandle,
    exam_hwnd: isize,
    action: platform_rs::kiosk::Action,
    leaving: &mut platform_rs::leaving::Leaving,
) {
    match &action {
        platform_rs::kiosk::Action::Report { event, detail, .. }
            if !leaving.has_to_be_recorded(event) =>
        {
            tell_page_about_lockdown(app, event, detail);
        }
        _ => execute_kiosk_action(app, exam_hwnd, action),
    }
}

/// Records a change around the exam. Nothing here stops the candidate.
#[cfg(target_os = "windows")]
fn record_surroundings_change(app: &tauri::AppHandle, change: platform_rs::surroundings::Change) {
    use platform_rs::surroundings::Change;
    use tauri::Emitter;
    let (kind, detail, payload) = match change {
        // The Mac app tells the page the same way: it shows a notice, reports
        // the incident and asks the server for the time.
        Change::Slept { secs } => {
            let detail = format!("The computer was asleep for {secs}s during the exam");
            let _ = app.emit(
                "lockdown-event",
                serde_json::json!({
                    "kind": "system_woke",
                    "detail": detail,
                    "payload": { "slept_secs": secs, "computer": "The Windows computer" },
                }),
            );
            (
                "system_sleep",
                detail,
                serde_json::json!({ "slept_secs": secs, "source": "platform_power" }),
            )
        }
        Change::Displays { before, now } => (
            "display_configuration_changed",
            format!("Displays connected: {before} before, {now} now"),
            serde_json::json!({
                "severity": if now > before { "warning" } else { "info" },
                "before": before,
                "now": now,
            }),
        ),
        Change::Mirrored {
            before,
            now,
            certain,
        } => {
            let doubt = match certain {
                true => "",
                false => ". Windows is not sure that they are there",
            };
            let detail = format!(
                "Screens that repeat the picture of another one: {before} before, {now} now{doubt}"
            );
            (
                "display_configuration_changed",
                detail,
                serde_json::json!({
                    "severity": if now > before && certain { "warning" } else { "info" },
                    "mirrored_before": before,
                    "mirrored": now,
                }),
            )
        }
        Change::RemoteStarted => (
            "remote_session_started",
            "The exam is shown on another computer through Remote Desktop".to_owned(),
            serde_json::json!({ "severity": "high" }),
        ),
        Change::RemoteEnded => (
            "remote_session_ended",
            "The exam is shown on this computer again".to_owned(),
            serde_json::json!({ "severity": "info" }),
        ),
    };
    record_watcher_event(Some(app), kind, &detail, payload);
}

/// Whether this build asks for elevation, decided at compile time by
/// `AMS_FIREWALL=1` in build.rs.
///
/// False by default. The only thing on Windows that needs elevation is
/// `netsh advfirewall`; everything else in the proctoring surface runs as a
/// normal user, and `requireAdministrator` costs a UAC prompt on *every*
/// launch rather than one at install. Builds that do not want the firewall
/// must therefore not try to elevate and must not call netsh, otherwise they
/// raise the prompt this exists to remove, and then get refused anyway.
//
// Compared as bytes rather than with `matches!(.., Some("1"))`: matching on
// `str` in a constant is still unstable, and this has to be a `const` so the
// dead branch is removed at compile time rather than evaluated per call.
#[cfg(target_os = "windows")]
const WANTS_FIREWALL: bool = match option_env!("AMS_FIREWALL_BUILD") {
    Some(value) => {
        let bytes = value.as_bytes();
        bytes.len() == 1 && bytes[0] == b'1'
    }
    None => false,
};

/// The platform label the readiness policy keys on.
///
/// Not `std::env::consts::OS`. Policy has to tell an ordinary unelevated
/// release apart from a build that asked for elevation and did not get it,
/// and `"windows"` cannot say which. Both the home screen and the onboarding
/// gate read this, so the two cannot disagree about what machine they are on.
/// They did, and the home screen hard-failed the platform check on every
/// no-firewall build because it was reading the coarse value.
///
/// Three states, not two. A Store build is unelevated *by construction* and
/// no amount of clicking will change that, whereas `windows_no_admin` is a
/// machine where elevation was possible and did not happen, one is a known
/// property of the build, the other is a candidate an invigilator may be
/// able to help. Collapsing them would make the console unable to tell a
/// deliberately reduced client from a failed setup.
/// What an invigilator needs to tell apart, in the order it matters:
///
///   windows_msix     a Store build. Can never elevate, so never a firewall.
///   windows          elevated: a firewall build, running as intended.
///   windows_no_admin a firewall build that did NOT get elevation. This is
///                    the only one that is a *problem*, the candidate was
///                    meant to have a firewall and does not.
///
/// A default (no-firewall) build reports `windows_no_firewall` rather than
/// `windows_no_admin`. They are both unelevated, but conflating them would
/// put every ordinary contestant on the invigilator's screen wearing the
/// label that used to mean "this one needs help", and the label would stop
/// meaning anything within one contest.
fn platform_label() -> String {
    #[cfg(target_os = "windows")]
    {
        if platform_rs::windows::is_packaged() {
            "windows_msix".to_string()
        } else if platform_rs::windows::is_elevated() {
            "windows".to_string()
        } else if WANTS_FIREWALL {
            "windows_no_admin".to_string()
        } else {
            "windows_no_firewall".to_string()
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::consts::OS.to_string()
    }
}

/// Dispatch `platform_rs::<os>::$func(args…)` for the compiled target OS,
/// with `$fallback` as the expression for unsupported platforms. Exactly one
/// branch survives cfg-stripping, so the macro is usable in expression
/// position and replaces the hand-rolled `#[cfg(target_os = …)]` ladders that
/// every cross-platform command used to repeat.
macro_rules! platform_dispatch {
    ($func:ident ( $($arg:expr),* $(,)? ), else $fallback:expr) => {{
        #[cfg(target_os = "linux")]
        {
            platform_rs::linux::$func($($arg),*)
        }
        #[cfg(target_os = "windows")]
        {
            platform_rs::windows::$func($($arg),*)
        }
        #[cfg(target_os = "macos")]
        {
            platform_rs::macos::$func($($arg),*)
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        {
            $fallback
        }
    }};
}

/// Whether this process still holds a protection of an exam or its setup.
#[cfg(feature = "updater")]
fn protections_active() -> bool {
    platform_dispatch!(protections_active(), else false)
}

/// Off the main thread: macOS starts a program for it, and a slow one would
/// freeze the window.
#[tauri::command]
async fn get_battery_status() -> Option<platform_rs::BatteryStatus> {
    tauri::async_runtime::spawn_blocking(|| platform_dispatch!(battery_status(), else None))
        .await
        .ok()
        .flatten()
}

/// What the last macOS scan found, kept so the readiness report can name the
/// displays and remote-access tools. `DeviceState` only carries a count and a
/// bool, and it makes a round trip through the webview between the scan and
/// the evaluation, so the names are held here instead.
#[cfg(target_os = "macos")]
#[derive(Clone)]
struct MacScanCache {
    displays: platform_rs::macos::DisplayReport,
    remote_tools: Vec<String>,
}

#[cfg(target_os = "macos")]
static MAC_SCAN: Mutex<Option<MacScanCache>> = Mutex::new(None);

fn collect_fast_device_state() -> DeviceState {
    let platform = Some(platform_label());

    // macOS: one process snapshot feeds both the restricted-apps and the
    // remote-access checks, so the two can never disagree about what runs.
    #[cfg(target_os = "macos")]
    let (restricted_processes, rdp_server, external_displays) = {
        let (processes, remote_tools) = platform_rs::macos::scan_processes_and_remote();
        let displays = platform_rs::macos::scan_displays();
        let scan = displays.to_scan();
        let rdp = !remote_tools.is_empty();
        *MAC_SCAN
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(MacScanCache {
            displays,
            remote_tools,
        });
        (Some(processes), Some(rdp), Some(scan))
    };
    #[cfg(not(target_os = "macos"))]
    let restricted_processes = Some(native_scan_processes());

    // Windows-only native probes for the readiness policy: extra/wireless displays
    // and an active inbound RDP listener. Linux leaves them None so the policy
    // reports them unsupported there (matches core-rs DisplayScan/rdp_server
    // semantics); macOS fills them from the scan above.
    #[cfg(target_os = "windows")]
    let external_displays = Some(platform_rs::windows::detect_external_displays());
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let external_displays = None;
    #[cfg(target_os = "windows")]
    let rdp_server = Some(platform_rs::windows::detect_rdp_server());
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let rdp_server = None;

    DeviceState {
        platform,
        camera_available: None,
        microphone_available: None,
        network: None,
        keyboard: None,
        restricted_processes,
        external_displays,
        rdp_server,
        // Populated for real in collect_device_state_inner (Linux only); the fast
        // path leaves it unknown so it never blocks on its own.
        network_helper_ready: None,
    }
}

async fn collect_device_state_inner(
    network_host: Option<String>,
    api_url: Option<String>,
    camera_available: Option<bool>,
    microphone_available: Option<bool>,
    activate_keyboard: bool,
) -> Result<DeviceState, String> {
    let probe_epoch = KEYBOARD_PROBE_EPOCH.load(Ordering::SeqCst);
    let mut state = blocking_probe::run(blocking_probe::Priority::Readiness, move || -> Result<DeviceState, String> {
        let mut state = {
            let budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
            let state = collect_fast_device_state();
            if let Some(error) = budget.failure() { return Err(format!("Device scan could not complete: {error}. Retry device setup.")); }
            state
        };
        state.camera_available = camera_available;
        state.microphone_available = microphone_available;
        if activate_keyboard {
            // Setup/teardown and this entire probe share one owner lock. A probe
            // cannot release an intercept while a real entry is in flight.
            let owner = lockdown_lifecycle().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if KEYBOARD_PROBE_EPOCH.load(Ordering::SeqCst) != probe_epoch {
                return Err("Device probe was superseded by desktop entry or recovery.".into());
            }
            #[cfg(target_os = "linux")]
            let result = {
                if owner.active {
                    return Err("A secure session owns desktop controls; a setup probe cannot change them.".into());
                }
                keyboard_probe::probe_with_cleanup(
                    || KEYBOARD_PROBE_EPOCH.load(Ordering::SeqCst) == probe_epoch,
                    native_enable_keyboard_intercept,
                    end_keyboard_probe,
                )?
            };
            #[cfg(not(target_os = "linux"))]
            let result = {
                let result = native_enable_keyboard_intercept();
                if !owner.active {
                    platform_dispatch!(disable_keyboard_intercept(), else ());
                }
                result
            };
            state.keyboard = Some(result);
        }
        // This IPC can block on the privileged helper, so it belongs on the
        // bounded blocking pool too. Policy still decides its consequence.
        #[cfg(target_os = "linux")]
        {
            state.network_helper_ready = Some(platform_rs::linux::network_helper_status().is_ok());
        }
        Ok(state)
    }).await??;
    if let Some(host) = network_host.filter(|host| !host.trim().is_empty()) {
        state.network = Some(check_network_stability(host, api_url).await);
    }
    Ok(state)
}

// ── Tauri commands ────────────────────────────────────────────────────────────

/// Collect native and browser-supplied readiness facts without deciding policy in React.
#[tauri::command]
async fn collect_device_state(
    network_host: Option<String>,
    api_url: Option<String>,
    camera_available: Option<bool>,
    microphone_available: Option<bool>,
    activate_keyboard: Option<bool>,
) -> Result<DeviceState, String> {
    collect_device_state_inner(
        network_host,
        api_url,
        camera_available,
        microphone_available,
        activate_keyboard.unwrap_or(false),
    )
    .await
}

/// Evaluate a session policy against a device-state snapshot.
#[tauri::command]
fn evaluate_session_readiness(
    policy: Option<SessionPolicy>,
    contest_id: Option<String>,
    device_id: Option<String>,
    device_state: DeviceState,
) -> ReadinessReport {
    let policy = policy.unwrap_or_default();
    let mut report = evaluate_readiness(&policy, contest_id, device_id, &device_state);
    enrich_report(&mut report, &device_state);
    report
}

/// Name what the macOS scan found in the display and remote-access rows.
///
/// core-rs only sees a count and a bool, so its detail says "2 displays
/// detected" or "Remote access detected", true, but a candidate cannot act
/// on it without knowing which display or which tool. The cached scan has the
/// names. It is used only when it agrees with the device state being
/// evaluated: a scan from a different moment must not describe this one.
fn enrich_report(report: &mut ReadinessReport, device_state: &DeviceState) {
    #[cfg(target_os = "macos")]
    {
        use core_rs::exam::CheckKind;
        let is_macos = device_state
            .platform
            .as_deref()
            .is_some_and(|p| p.to_ascii_lowercase().starts_with("macos"));
        let Some(cache) = MAC_SCAN
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        else {
            return;
        };
        if !is_macos {
            return;
        }
        let display_detail = device_state
            .external_displays
            .as_ref()
            .filter(|scan| scan.count > 0 && scan.count == cache.displays.count)
            .map(|_| cache.displays.describe());
        let remote_detail = device_state
            .rdp_server
            .filter(|found| *found != cache.remote_tools.is_empty())
            .map(|found| {
                if found {
                    // Built-in services are not apps to quit; they are switches
                    // in Sharing settings, and saying "close" alone sends the
                    // candidate looking for a window that does not exist.
                    let builtin = cache.remote_tools.iter().any(|tool| {
                        let tool = tool.to_ascii_lowercase();
                        ["screen sharing", "remote management", "remote login", "ssh"]
                            .iter()
                            .any(|service| tool.contains(service))
                    });
                    let mut detail = format!("Close: {}", cache.remote_tools.join(", "));
                    if builtin {
                        detail.push_str(
                            ": turn built-in sharing off in System Settings → General → Sharing",
                        );
                    }
                    detail
                } else {
                    "No remote access detected".to_string()
                }
            });
        let apply = |check: &mut core_rs::exam::ReadinessCheck| match check.kind {
            CheckKind::ExternalDisplay => {
                if let Some(detail) = &display_detail {
                    check.detail = Some(detail.clone());
                }
            }
            CheckKind::RemoteServer => {
                if let Some(detail) = &remote_detail {
                    check.detail = Some(detail.clone());
                }
            }
            _ => {}
        };
        report
            .checks
            .iter_mut()
            .chain(report.required_checks.iter_mut())
            .chain(report.optional_checks.iter_mut())
            .for_each(apply);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (report, device_state);
}

/// Final native gate before entering the contest surface.
// Tauri commands take their IPC arguments positionally; a struct would change
// the JS call shape every existing caller uses.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn start_secure_session(
    app: tauri::AppHandle,
    policy: Option<SessionPolicy>,
    contest_id: Option<String>,
    device_id: Option<String>,
    device_state: DeviceState,
    api_url: Option<String>,
    token: Option<String>,
    lockdown_config: Option<LockdownConfig>,
) -> Result<ReadinessReport, String> {
    let _step = updates::exam_step()?;
    let entry_generation = lockdown_lifecycle()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .generation;
    let policy = policy.unwrap_or_default();
    let mut report = evaluate_readiness(&policy, contest_id, device_id, &device_state);
    enrich_report(&mut report, &device_state);
    // The contest's lockdown choices (which keys, gestures and shortcuts) are
    // read by the native lockdown, so they are set before it engages. The
    // display/remote entry consequences are already in `policy`.
    #[cfg(target_os = "macos")]
    platform_rs::macos::set_lockdown_config(lockdown_config.unwrap_or_default());
    #[cfg(not(target_os = "macos"))]
    let _ = lockdown_config;

    // Delivered before the block check, not after. A blocked report is the
    // one an invigilator actually needs: it is what they read off the
    // console to decide whether to waive a check. Returning early first
    // meant the only reports the platform ever saw were the ones where
    // nothing had gone wrong.
    deliver_readiness_report(&app, &report, api_url, token).await;

    if report.decision == EnforcementDecision::Blocked {
        return Err(
            serde_json::to_string(&report).unwrap_or_else(|_| "readiness blocked".to_string())
        );
    }
    let require_keyboard = lockdown_lifecycle::keyboard_required(&policy, &device_state);
    engage_desktop(app, require_keyboard, entry_generation).await.map_err(|reason| format!(
        "We couldn't prepare the required desktop protections. In Settings, select Restore system settings, then run device setup again. If it still fails, ask your invigilator for help. Details: {reason}"
    ))?;
    Ok(report)
}

/// Short-term readiness attestation: deliver the full evaluated report to the
/// backend so the server has a durable record of what this device claimed at
/// the entry gate (`POST /contests/:id/readiness-reports`). The server, not
/// this client, decides whether to gate session activation on it, so
/// delivery is best-effort here: a failure is logged as a proctoring event
/// (and will reach the organizer via the event stream) but never blocks entry
/// client-side. Long-term this becomes a device-key-signed report; see
/// BACKLOG.md.
async fn deliver_readiness_report(
    app: &tauri::AppHandle,
    report: &ReadinessReport,
    api_url: Option<String>,
    token: Option<String>,
) {
    let Some(api) = api_url
        .as_deref()
        .map(|u| u.trim().trim_end_matches('/'))
        .filter(|u| !u.is_empty())
    else {
        return;
    };
    let Some(contest_id) = report.contest_id.as_deref() else {
        return;
    };
    // The endpoint is authenticated, so without a token there is nothing to
    // deliver. Reporting it as a failure would be misleading, nobody tried.
    let Some(token) = token.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
        return;
    };

    // Under `/participant`: the staff routers own `/contests/{uid}`, and the
    // two paths collided.
    let url = format!("{api}/participant/contests/{contest_id}/readiness-reports");

    // The checks the client itself judged failing. This is what an
    // invigilator reads off the console before granting a waiver, so it has
    // to name the check rather than just say "not ready".
    //
    // The kind is serialised rather than formatted: `CheckKind` is
    // `rename_all = "snake_case"`, so serde produces exactly the identifier
    // the server stores and the override client matches on. `Debug` would
    // give `RestrictedApps` where every other layer says `restricted_apps`.
    let failed_checks: Vec<serde_json::Value> = report
        .checks
        .iter()
        .filter(|check| matches!(check.outcome, CheckOutcome::Fail))
        .filter_map(|check| serde_json::to_value(&check.kind).ok())
        .collect();

    // Checks this platform cannot run at all, reported separately because
    // they are neither passes nor failures. Without this the tri-state exists
    // in the client and dies here: the invigilation screen would show a Linux
    // machine as clean, which is exactly the fiction the tri-state removed.
    let unsupported_checks: Vec<serde_json::Value> = report
        .checks
        .iter()
        .filter(|check| matches!(check.outcome, CheckOutcome::Unknown))
        .filter_map(|check| serde_json::to_value(&check.kind).ok())
        .collect();

    let delivered = match platform_http_client_builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(client) => client
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({
                "contest_uid": contest_id,
                "device_fingerprint": report.device_id,
                // Blocked is the only decision that is not "ready".
                // AllowedWithWarnings still let the candidate in, and
                // recording it as a failure would misrepresent the gate.
                "passed": !matches!(report.decision, EnforcementDecision::Blocked),
                "failed_checks": failed_checks,
                "unsupported_checks": unsupported_checks,
                // The schema has always accepted these and the client has
                // never sent them, so every stored report reads "" for the
                // two fields that say which build on which OS produced it.
                "os_name": std::env::consts::OS,
                "app_version": app.package_info().version.to_string(),
                "report": report,
            }))
            .send()
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false),
        Err(_) => false,
    };

    record_proctoring_event(
        Some(app),
        if delivered {
            "readiness_report_delivered"
        } else {
            "readiness_report_delivery_failed"
        },
        &format!("entry-gate readiness report → {url}"),
        serde_json::json!({
            "decision": report.decision,
            "delivered": delivered,
        }),
    );
}

async fn checked_informational_probe<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    blocking_probe::run(blocking_probe::Priority::Informational, move || {
        let budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
        let result = work();
        if let Some(error) = budget.failure() {
            Err(format!(
                "Device scan could not complete: {error}. Retry device setup."
            ))
        } else {
            Ok(result)
        }
    })
    .await?
}

/// Scan running processes for known restricted applications.
#[tauri::command]
async fn scan_processes() -> Result<exam_watch::Scan, String> {
    // macOS, in the exam: a Screen Sharing or SSH session started after entry
    // counts too. Setup's Restricted apps step is unchanged.
    #[cfg(target_os = "macos")]
    if LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
        return checked_informational_probe(platform_rs::macos::scan_processes_in_exam)
            .await
            .map(exam_watch::Scan::new);
    }
    checked_informational_probe(native_scan_processes)
        .await
        .map(exam_watch::Scan::new)
}

fn native_scan_processes() -> ProcessScanResult {
    platform_dispatch!(scan_processes(), else ProcessScanResult {
        found: vec![],
        clean: true,
        advisory: vec![],
        open: None,
    })
}

/// Open a URL in the candidate's own browser, outside the exam shell.
///
/// Exists for exactly one thing: the Install button on the update prompt,
/// which is shown on the login screen before any exam has begun. There is no
/// opener plugin in this app and `window.open` inside a locked-down webview
/// either does nothing or navigates the shell itself, neither of which gets
/// somebody to a download page.
///
/// Only https, and only the hosts that serve the client. A command that
/// takes an arbitrary string from the web layer and hands it to the shell is
/// a way out of the lockdown, so this one does not.
fn validated_external_url(input: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(input.trim()).map_err(|_| "invalid URL".to_string())?;
    let host = url.host_str().unwrap_or_default();
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !(host == "amsaccess.com" || host.ends_with(".amsaccess.com"))
    {
        return Err(format!("refusing to open {host}"));
    }
    Ok(url)
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    if LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
        return Err("external URLs are unavailable during an active exam".into());
    }
    let parsed = validated_external_url(&url)?;

    #[cfg(target_os = "linux")]
    let (program, args): (&str, Vec<&str>) = ("xdg-open", vec![parsed.as_str()]);
    #[cfg(target_os = "macos")]
    let (program, args): (&str, Vec<&str>) = ("open", vec![parsed.as_str()]);
    #[cfg(target_os = "windows")]
    let (program, args): (&str, Vec<&str>) = ("explorer.exe", vec![parsed.as_str()]);

    std::process::Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("could not open browser: {error}"))
}

#[cfg(test)]
mod external_url_tests {
    use super::validated_external_url;

    #[test]
    fn external_url_validation_uses_canonical_https_hosts() {
        for allowed in [
            "https://amsaccess.com/download",
            "https://www.amsaccess.com/download",
            "  https://updates.amsaccess.com/client?channel=stable  ",
        ] {
            assert!(validated_external_url(allowed).is_ok(), "{allowed}");
        }

        for denied in [
            "http://amsaccess.com/",
            "https://amsaccess.com.evil.invalid/",
            "https://amsaccess.com@evil.invalid/",
            "https://evil.invalid\\@foo.amsaccess.com/",
            "https://foo.amsaccess.com:444/",
            "https://user@foo.amsaccess.com/",
            "https://foo.amsaccess.com@evil.invalid/",
        ] {
            assert!(validated_external_url(denied).is_err(), "{denied}");
        }
    }
}

/// Install platform-level keyboard intercept.
#[tauri::command]
async fn enable_keyboard_intercept() -> Result<KeyboardInterceptResult, String> {
    let _step = updates::exam_step()?;
    let epoch = KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let queued_at = std::time::Instant::now();
    blocking_probe::run(blocking_probe::Priority::Readiness, move || {
        let owner = lockdown_lifecycle()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if KEYBOARD_PROBE_EPOCH.load(Ordering::SeqCst) != epoch
            || queued_at.elapsed() > Duration::from_secs(20)
        {
            return Err("Keyboard probe expired or was superseded. Retry setup.".into());
        }
        #[cfg(target_os = "linux")]
        {
            if owner.active {
                return Err("A secure session already owns desktop controls.".into());
            }
            // Linux Stage 3 is a reversible capability probe. Never leave a
            // timed-out/unmounted UI owning persistent desktop mutations.
            keyboard_probe::probe_with_cleanup(
                || KEYBOARD_PROBE_EPOCH.load(Ordering::SeqCst) == epoch,
                native_enable_keyboard_intercept,
                end_keyboard_probe,
            )
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _owner = owner;
            Ok(native_enable_keyboard_intercept())
        }
    })
    .await?
}

/// Put the shortcuts back after a keyboard check. The restore repeats what did
/// not work by itself, so what is left here needs the candidate.
#[cfg(target_os = "linux")]
fn end_keyboard_probe() -> Result<(), String> {
    platform_rs::linux::disable_keyboard_intercept();
    if platform_rs::linux::keyboard_recovery_pending() {
        return Err(
            "Some of your keyboard shortcuts could not be put back after the check. AMS Access keeps a record of them. Close other programs and try again. If this message stays, select Restore system settings. You find it where contest entry is blocked, and in Settings on the home screen. If that does not help, select Discard saved keyboard recovery there."
                .into(),
        );
    }
    Ok(())
}

fn native_enable_keyboard_intercept() -> KeyboardInterceptResult {
    platform_dispatch!(enable_keyboard_intercept(), else KeyboardInterceptResult {
        active: false,
        method: "none".to_string(),
        platform: "unknown".to_string(),
    })
}

/// Release keyboard intercept (called on exit / crash recovery).
#[tauri::command]
async fn disable_keyboard_intercept() -> Result<(), String> {
    KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
    // Recovery must not wait behind ordinary readiness scans.
    tauri::async_runtime::spawn_blocking(|| {
        let _owner = lockdown_lifecycle()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
        platform_dispatch!(disable_keyboard_intercept(), else ());
        if let Some(error) = budget.failure() {
            return Err(format!(
                "Keyboard restoration could not complete: {error}. Retry Restore system settings."
            ));
        }
        #[cfg(target_os = "linux")]
        if platform_rs::linux::keyboard_recovery_pending() {
            return Err(
                "Some keyboard settings could not be restored. Retry restoring system controls."
                    .into(),
            );
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Check whether Accessibility permission is granted (macOS only).
///
/// CGEventTap requires this permission. Returns true on non-macOS platforms.
#[tauri::command]
fn check_accessibility_permission() -> bool {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::check_accessibility_permission();
    #[cfg(not(target_os = "macos"))]
    true
}

/// Check whether an active screen-sharing / remote desktop session is present.
#[tauri::command]
fn check_screen_sharing() -> bool {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::detect_remote_desktop();
    #[cfg(target_os = "windows")]
    return platform_rs::windows::detect_remote_desktop();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    false
}

/// Read passive Windows hook-delivery evidence without installing a hook.
#[tauri::command]
fn get_windows_hook_diagnostics() -> Option<serde_json::Value> {
    #[cfg(target_os = "windows")]
    {
        serde_json::to_value(platform_rs::windows::keyboard_hook_delivery_diagnostics()).ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Request best-effort Windows window display affinity; retain the legacy bool IPC.
/// False where nothing was done, so also on every other system.
#[tauri::command]
fn apply_capture_protection(app: tauri::AppHandle) -> bool {
    #[cfg(target_os = "windows")]
    return request_windows_capture_protection(&app, "ipc_legacy").applied();
    // Nothing here keeps a window out of a recording on the other systems.
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        false
    }
}

/// Structured Windows result; null on other operating systems.
#[cfg(target_os = "windows")]
#[tauri::command]
fn get_windows_capture_protection_status(
    app: tauri::AppHandle,
) -> Option<platform_rs::windows::CaptureProtectionStatus> {
    Some(request_windows_capture_protection(&app, "ipc_status"))
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn get_windows_capture_protection_status(_app: tauri::AppHandle) -> Option<serde_json::Value> {
    None
}

#[cfg(target_os = "windows")]
fn request_windows_capture_protection(
    app: &tauri::AppHandle,
    trigger: &str,
) -> platform_rs::windows::CaptureProtectionStatus {
    use platform_rs::windows::CaptureProtectionStatus;
    use tauri::{Emitter, Manager};

    let status = match app.get_webview_window("main") {
        Some(win) => match win.hwnd() {
            Ok(hwnd) => platform_rs::windows::capture_protection_status(hwnd.0 as isize),
            Err(error) => CaptureProtectionStatus::Failed {
                reason: format!("Exam window handle unavailable: {error}"),
            },
        },
        None => CaptureProtectionStatus::Failed {
            reason: "Exam window unavailable".into(),
        },
    };
    record_proctoring_event(
        Some(app),
        "capture_advisory",
        "Windows capture affinity request",
        serde_json::json!({ "source": "capture_advisory", "trigger": trigger, "result": status }),
    );
    let _ = app.emit("capture-protection-status", &status);
    status
}

/// Set whether the Escape key is passed through to the editor (false) or blocked (true).
/// Call with blocked=false when the Monaco editor gains focus, true on blur.
#[tauri::command]
fn set_escape_blocked(blocked: bool) {
    #[cfg(target_os = "windows")]
    platform_rs::windows::set_escape_blocked(blocked);
    #[cfg(target_os = "macos")]
    platform_rs::macos::set_escape_blocked(blocked);
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = blocked;
}

/// Points at the top of the exam window hidden behind a MacBook notch, so
/// the contest page can keep its top bar (and the countdown) below it.
/// Zero everywhere else.
#[tauri::command]
fn get_top_safe_inset(app: tauri::AppHandle) -> f64 {
    #[cfg(target_os = "macos")]
    {
        if let Some(ns_window) = app
            .get_webview_window("main")
            .and_then(|win| win.ns_window().ok())
        {
            return platform_rs::macos::top_safe_inset(ns_window as usize);
        }
    }
    let _ = app;
    0.0
}

/// Check whether the privileged network helper daemon is reachable.
///
/// macOS: LaunchDaemon over /private/var/run/ams-proctor.sock.
/// Linux: systemd unit over /run/ams-proctor.sock.
/// Other platforms have no helper and report `true` (lockdown is enforced
/// in-process there, e.g. Windows WFP).
#[tauri::command]
async fn network_helper_running() -> Result<bool, String> {
    blocking_probe::run(
        blocking_probe::Priority::Informational,
        native_network_helper_running,
    )
    .await
}
fn native_network_helper_running() -> bool {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::network_helper_running()
        && !platform_rs::macos::network_helper_outdated();
    #[cfg(target_os = "linux")]
    return platform_rs::linux::network_helper_running();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    true
}

/// Whether the network helper answers but this app brings a newer one, so that
/// setup can offer it. macOS counts an old one as not running instead.
#[tauri::command]
async fn network_helper_outdated() -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    return blocking_probe::run(
        blocking_probe::Priority::Informational,
        platform_rs::linux::network_helper_outdated,
    )
    .await;
    #[cfg(not(target_os = "linux"))]
    Ok(false)
}

/// Install the network helper daemon and request admin credentials via the
/// standard macOS auth dialog. Resource paths are resolved inside Rust so the
/// renderer cannot choose an arbitrary root-installed binary.
#[tauri::command]
async fn install_network_helper(app: tauri::AppHandle) -> Result<(), String> {
    let _step = updates::exam_step()?;
    // Installation owns its own single slot: a password prompt must not occupy
    // the readiness worker or allow multiple competing privileged installers.
    static INSTALLING: AtomicBool = AtomicBool::new(false);
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            INSTALLING.store(false, Ordering::Release);
        }
    }
    if INSTALLING.swap(true, Ordering::AcqRel) {
        return Err("Network helper installation is already running".into());
    }
    let reset = Reset;
    tauri::async_runtime::spawn_blocking(move || {
        let _reset = reset;
        native_install_network_helper(app)
    })
    .await
    .map_err(|error| error.to_string())?
}
fn native_install_network_helper(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = app;
    #[cfg(target_os = "linux")]
    {
        // Resolve the bundled helper binary + systemd unit from the Tauri
        // resource dir so the renderer cannot point us at an arbitrary
        // root-installed binary. Install elevates via pkexec (one polkit prompt).
        let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;
        let helper_binary = resource_dir
            .join("helpers")
            .join("ams-access-networkhelper");
        let unit_source = resource_dir
            .join("helpers")
            .join("ams-proctor-helper.service");
        // The app's own absolute path is pinned into the helper's root-owned
        // client config so the daemon can full-path-authorize the peer.
        let client_binary = std::env::current_exe().map_err(|e| e.to_string())?;

        // A build without the real helper packs an empty file in its place. It
        // must not replace one that works.
        if !std::fs::metadata(&helper_binary).is_ok_and(|file| file.len() > 0) {
            return Err(format!(
                "helper_binary_missing:{}",
                helper_binary.to_string_lossy()
            ));
        }
        if !unit_source.exists() {
            return Err(format!(
                "helper_unit_missing:{}",
                unit_source.to_string_lossy()
            ));
        }

        #[allow(clippy::needless_return)]
        return platform_rs::linux::install_network_helper(
            &helper_binary.to_string_lossy(),
            &unit_source.to_string_lossy(),
            &client_binary.to_string_lossy(),
        );
    }
    #[cfg(target_os = "macos")]
    {
        let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;
        let helper_binary = resource_dir
            .join("helpers")
            .join("com.ams.access.networkhelper");
        let plist_source = resource_dir
            .join("helpers")
            .join("com.ams.access.networkhelper.plist");
        let client_binary = std::env::current_exe().map_err(|e| e.to_string())?;

        if !helper_binary.exists() {
            return Err(format!(
                "helper_binary_missing:{}",
                helper_binary.to_string_lossy()
            ));
        }
        if !plist_source.exists() {
            return Err(format!(
                "helper_plist_missing:{}",
                plist_source.to_string_lossy()
            ));
        }

        platform_rs::macos::install_network_helper(
            &helper_binary.to_string_lossy(),
            &plist_source.to_string_lossy(),
            &client_binary.to_string_lossy(),
        )
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    Ok(())
}

/// Not used, and no evidence: an empty list is the usual answer on a Mac too, see
/// `apps_with_screen_capture_permission`.
#[tauri::command]
fn get_screen_capture_permitted_apps() -> Vec<String> {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::apps_with_screen_capture_permission();
    #[cfg(not(target_os = "macos"))]
    vec![]
}

/// Check whether any process currently holds an active screen-capture session (macOS only).
#[tauri::command]
fn detect_active_screen_share() -> bool {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::detect_active_screen_share();
    #[cfg(not(target_os = "macos"))]
    false
}

/// Open System Settings → Privacy & Security → Accessibility so the candidate can
/// grant the permission without navigating there manually.
#[tauri::command]
fn open_accessibility_settings() {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
            .spawn();
    }
}

/// True when the process runs with the privileges full lockdown needs
/// (UAC-elevated on Windows; other platforms have no equivalent gate here).
#[tauri::command]
fn is_process_elevated() -> bool {
    process_elevated()
}

fn process_elevated() -> bool {
    #[cfg(target_os = "windows")]
    return platform_rs::windows::is_elevated();
    #[cfg(not(target_os = "windows"))]
    true
}

/// Relaunch the app elevated via the standard one-click UAC consent prompt
/// (Windows only). On success the unelevated instance exits and the elevated
/// one takes over, the candidate never touches the OS manually.
/// Errors with "uac_declined" if the candidate dismisses the prompt.
#[tauri::command]
fn relaunch_as_admin(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        platform_rs::windows::relaunch_as_admin()?;
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("not_supported_on_this_platform".to_string())
    }
}

/// Warnings for a system proxy, a full-tunnel VPN or a DNS program on this
/// computer, which lockdown would cut off. Empty when the path is direct, and on
/// Windows.
#[tauri::command]
async fn get_network_path_warnings() -> Vec<String> {
    #[cfg(target_os = "linux")]
    use platform_rs::linux::network_path_warnings;
    #[cfg(target_os = "macos")]
    use platform_rs::macos::network_path_warnings;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return tauri::async_runtime::spawn_blocking(network_path_warnings)
        .await
        .unwrap_or_default();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    Vec::new()
}

/// Why Windows Firewall would not act on the exam rules, in words for the
/// candidate, or `None`. Only builds that make such rules ask.
#[tauri::command]
async fn get_firewall_warning() -> Option<&'static str> {
    #[cfg(target_os = "windows")]
    if WANTS_FIREWALL && process_elevated() {
        return tauri::async_runtime::spawn_blocking(platform_rs::windows::firewall_advice)
            .await
            .ok()
            .flatten();
    }
    None
}

/// Set on a relaunched process. Tauri starts it just before this one exits, so
/// it waits for the instance lock instead of taking the old process for a
/// second instance and quitting. macOS starts it after this one has ended.
#[cfg(not(target_os = "macos"))]
const RELAUNCH_ENV: &str = "AMS_ACCESS_RELAUNCHED";

/// How long this start waits for another instance to go away.
#[cfg(not(target_os = "macos"))]
fn relaunch_wait() -> Duration {
    if std::env::var_os(RELAUNCH_ENV).is_some() {
        Duration::from_secs(10)
    } else {
        Duration::ZERO
    }
}

/// Quit and start AMS Access again, e.g. so a permission macOS grants only to
/// new processes takes effect. The web side releases lockdown first; the
/// normal exit path (window teardown, finish_shutdown) still runs.
#[tauri::command]
fn relaunch_app(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform_rs::macos::reopen_after_exit()
            .map_err(|error| format!("AMS Access could not arrange to reopen: {error}"))?;
        app.exit(0);
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::env::set_var(RELAUNCH_ENV, "1");
        #[cfg(target_os = "linux")]
        linux_appimage_restart::request();
        app.request_restart();
    }
    Ok(())
}

/// Deep-link into the OS privacy settings page for `section`. Windows opens
/// the matching settings page ("camera" / "microphone" / "firewall"). macOS opens the
/// System Settings pane: "accessibility", "input_monitoring",
/// "screen_recording", "camera", "microphone" or "sharing". Linux is a no-op.
#[tauri::command]
fn open_privacy_settings(section: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    return platform_rs::windows::open_privacy_settings(&section);
    #[cfg(target_os = "macos")]
    return platform_rs::macos::open_privacy_pane(&section);
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = section;
        Ok(())
    }
}

/// Desktop settings a lockdown changed and could not yet put back, with the
/// command that fixes each by hand, where supported.
#[derive(Serialize, Clone)]
struct LockdownRestoreStatus {
    pending: bool,
    items: Vec<UnrestoredSettingView>,
}

#[derive(Serialize, Clone)]
struct UnrestoredSettingView {
    label: String,
    fix_command: String,
}

fn lockdown_restore_status() -> LockdownRestoreStatus {
    #[cfg(target_os = "windows")]
    if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
        return LockdownRestoreStatus {
            pending: platform_rs::windows::desktop_recovery_pending()
                || windows_firewall::recovery_pending(),
            items: vec![],
        };
    }
    // While an exam holds the lockdown its snapshot is on disk by design;
    // that is a lockdown in progress, not settings left behind.
    #[cfg(target_os = "macos")]
    if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
        let status = platform_rs::macos::restore_status();
        return LockdownRestoreStatus {
            pending: status.pending,
            items: status
                .items
                .into_iter()
                .map(|item| UnrestoredSettingView {
                    label: item.label,
                    fix_command: item.fix_command,
                })
                .collect(),
        };
    }
    #[cfg(target_os = "linux")]
    if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
        return LockdownRestoreStatus {
            pending: platform_rs::linux::keyboard_recovery_pending()
                || LINUX_NETWORK.recovery_pending(),
            items: vec![],
        };
    }
    LockdownRestoreStatus {
        pending: false,
        items: vec![],
    }
}

#[tauri::command]
fn get_lockdown_restore_status() -> LockdownRestoreStatus {
    lockdown_restore_status()
}

/// Try the restore again now, rather than waiting for the background retry.
#[tauri::command]
async fn retry_lockdown_restore(app: tauri::AppHandle) -> Result<LockdownRestoreStatus, String> {
    KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
    #[cfg(not(target_os = "windows"))]
    let _ = &app;
    tauri::async_runtime::spawn_blocking(move || {
        // Serialized with entry and teardown, and never during a live exam:
        // restoring then would hand the desktop back mid-contest.
        let _owner = lockdown_lifecycle()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Everything a lockdown can leave behind, not only the saved desktop
        // settings: the keyboard tap, kiosk presentation, window, caffeinate
        // and the pf rules. Whatever is still changed is in the status below.
        #[cfg(target_os = "macos")]
        if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
            let mut owner = _owner;
            let _ = owner.stop(&mut DesktopOperations::new(app, false));
            let _ = platform_rs::macos::disable_network_lockdown();
        }
        #[cfg(target_os = "windows")]
        if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
            let mut owner = _owner;
            let desktop = owner.stop(&mut DesktopOperations::new(app, false));
            let network = if windows_firewall::recovery_needed(WANTS_FIREWALL) {
                windows_firewall::disable_blocking().map(|_| ())
            } else {
                Ok(())
            };
            lockdown_lifecycle::combine_cleanup(desktop, network)?;
        }
        #[cfg(target_os = "linux")]
        if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
            let mut owner = _owner;
            let desktop = owner.stop(&mut DesktopOperations::new(app, false));
            LINUX_NETWORK.invalidate();
            let network = LINUX_NETWORK.restore(platform_rs::linux::disable_network_lockdown);
            lockdown_lifecycle::combine_cleanup(desktop, network)?;
        }
        Ok(lockdown_restore_status())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Explicitly abandon only owned keyboard recovery snapshots. Keep the
/// lifecycle mutex through cleanup so a concurrent entry cannot lose its journal.
#[tauri::command]
async fn discard_keyboard_recovery(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
        tauri::async_runtime::spawn_blocking(move || {
            let mut owner = lockdown_lifecycle()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            keyboard_recovery::discard_when_idle(
                &mut owner,
                LOCKDOWN_ENGAGED.load(Ordering::SeqCst),
                platform_rs::linux::discard_keyboard_recovery,
                &mut DesktopOperations::new(app, false),
            )
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        Err("Discarding saved keyboard settings is available only on Linux.".into())
    }
}

/// Measure the configured server transport. DNS success and another public
/// host cannot establish that the exam server is reachable.
#[tauri::command]
async fn check_network_stability(host: String, api_url: Option<String>) -> NetworkCheckResult {
    let mut result = network_probe::check(host, api_url.clone()).await;
    if result.reachable {
        if let Some(api) = api_url
            .as_deref()
            .map(str::trim)
            .filter(|api| !api.is_empty())
        {
            result.clock_skew_ms = measure_clock_skew(api).await;
        }
    }
    result
}

/// Whether the Wi-Fi answers with its own login page instead of the exam server.
#[tauri::command]
async fn network_login_page(api_url: String) -> bool {
    network_probe::login_page(&api_url).await
}

/// Measure device-clock skew (server − local, ms) from the HTTP `Date` header
/// of any response from the contest API, every response carries one per
/// RFC 9110, regardless of status code. Granularity is one second plus up to
/// one RTT of error, which is far finer than the 120 s readiness bound.
/// Returns `None` when no trustworthy signal could be obtained.
async fn measure_clock_skew(api_url: &str) -> Option<i64> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    static CAPACITY: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    let _permit = CAPACITY
        .get_or_init(|| tokio::sync::Semaphore::new(4))
        .try_acquire()
        .ok()?;
    let client = CLIENT
        .get_or_init(|| {
            platform_http_client_builder()
                .timeout(Duration::from_secs(3))
                .build()
                .ok()
        })
        .as_ref()?;
    let response = client.get(api_url).send().await.ok()?;
    let date = response
        .headers()
        .get(reqwest::header::DATE)?
        .to_str()
        .ok()?;
    let server = httpdate::parse_http_date(date).ok()?;
    let server_ms = server
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    let local_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    Some(server_ms - local_ms)
}

/// Ask for optional Mac audio access off the main thread.
#[tauri::command]
async fn request_macos_microphone_permission() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(platform_rs::macos::request_microphone_permission)
            .await
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

/// Signed-out Mac screens need a local exit even when the API is unreachable.
/// Active exams retain their existing confirmed exit flow.
#[tauri::command]
fn quit_macos_when_idle(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut lifecycle = lockdown_lifecycle()
            .try_lock()
            .map_err(|_| "Device setup is changing. Try Quit again in a moment.".to_string())?;
        if lifecycle.active || LOCKDOWN_ENGAGED.load(Ordering::SeqCst) {
            return Err("Use the contest's exit control before quitting AMS Access.".into());
        }
        // Invalidate any entry already queued behind this idle exit.
        lifecycle.generation = lifecycle.generation.wrapping_add(1);
        app.exit(0); // RunEvent::Exit still runs finish_shutdown and native restoration.
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("This quit control is only available on macOS.".into())
    }
}

/// Current OS identifier.
#[tauri::command]
fn get_platform() -> serde_json::Value {
    serde_json::json!({
        // `os` stays the bare OS for anything that just wants to know it is
        // Windows. `label` is the one policy must use, see platform_label.
        // The home screen read `os` and so never learned this was a
        // no-firewall build, which left the platform check required+blocking
        // and painted it red for every ordinary contestant.
        "label": platform_label(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "family": std::env::consts::FAMILY,
        "elevated": process_elevated(),
    })
}

#[derive(Serialize, Deserialize)]
pub struct SecurityEnvironment {
    pub os: String,
    pub display_server: String,
    pub ld_preload_injection: bool,
    pub ptrace_scope: u8,
}

/// Run one probe so that its failure cannot erase the others'.
///
/// A recorded failure lives in a thread-local the whole scan shares, which
/// is why one probe used to take the rest down with it. `optional` restores
/// that slot afterwards, containing the damage, but it also discards the
/// reason -- and a card that says "unavailable" without saying why is only
/// a quieter version of the same problem. So the reason is read inside the
/// block, before the restore wipes it, and handed back alongside the value.
fn isolated_probe<T>(work: impl FnOnce() -> T) -> (T, Option<String>) {
    let mut reason = None;
    let value = platform_rs::process_runner::optional(|| {
        let produced = work();
        reason = platform_rs::process_runner::current_failure();
        produced
    });
    (value, reason)
}

/// Collect security-relevant environment metadata.
#[tauri::command]
fn get_security_environment() -> SecurityEnvironment {
    #[cfg(target_os = "linux")]
    return SecurityEnvironment {
        os: "linux".to_string(),
        display_server: platform_rs::linux::detect_display_server(),
        ld_preload_injection: platform_rs::linux::check_ld_preload().is_some()
            || linux_library_loading::preload_stayed(),
        ptrace_scope: platform_rs::linux::check_ptrace_scope(),
    };

    #[cfg(not(target_os = "linux"))]
    SecurityEnvironment {
        os: std::env::consts::OS.to_string(),
        display_server: "native".to_string(),
        ld_preload_injection: false,
        ptrace_scope: 1,
    }
}

#[derive(Serialize, Deserialize)]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub family: String,
    pub elevated: bool,
}

#[derive(Serialize, Deserialize)]
pub struct FullTelemetry {
    pub platform: PlatformInfo,
    pub env: SecurityEnvironment,
    // Optional because a probe that could not run is not a probe that found
    // nothing. In a proctoring tool those must not look alike: reporting an
    // unscanned machine as "no restricted apps" is a false negative.
    pub processes: Option<ProcessScanResult>,
    pub network: Option<NetworkCheckResult>,
    /// Why a probe did not produce a result, named per probe. Empty when
    /// everything ran.
    pub scan_errors: Vec<String>,
}

#[tauri::command]
async fn get_full_telemetry(
    network_host: Option<String>,
    api_url: Option<String>,
) -> Result<FullTelemetry, String> {
    // Partial, deliberately. This used to run all four probes under one
    // shared budget and return Err if *any* of them recorded a failure, so a
    // single `ps` that exited nonzero erased the lot -- including `platform`
    // and `env`, which are pure reads of std::env::consts and cannot fail at
    // all. On macOS that produced a Device environment card where all five
    // items said "The scan could not complete" together, and a diagnostics
    // page where even the operating system was "Not available". Retrying
    // could not help, because nothing about it was transient.
    let (platform, env, processes, scan_errors) =
        blocking_probe::run(blocking_probe::Priority::Informational, || {
            let _budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
            let mut scan_errors: Vec<String> = Vec::new();

            let platform = PlatformInfo {
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                family: std::env::consts::FAMILY.to_string(),
                elevated: process_elevated(),
            };
            let env = get_security_environment();

            let (processes, processes_error) = isolated_probe(native_scan_processes);
            if let Some(reason) = &processes_error {
                scan_errors.push(format!("running applications: {reason}"));
            }
            let processes = processes_error.is_none().then_some(processes);

            Ok::<_, String>((platform, env, processes, scan_errors))
        })
        .await??;
    let network = match network_host.filter(|host| !host.trim().is_empty()) {
        Some(host) => Some(check_network_stability(host, api_url).await),
        None => None,
    };

    Ok(FullTelemetry {
        platform,
        env,
        processes,
        network,
        scan_errors,
    })
}

struct DesktopOperations {
    app: tauri::AppHandle,
    previous_window: Option<(bool, bool)>,
    platform_attempted: bool,
    require_keyboard: bool,
}

impl DesktopOperations {
    fn new(app: tauri::AppHandle, require_keyboard: bool) -> Self {
        Self {
            app,
            previous_window: None,
            platform_attempted: false,
            require_keyboard,
        }
    }
    fn restore_window(&self, previous: (bool, bool)) -> Result<(), String> {
        let window = self
            .app
            .get_webview_window("main")
            .ok_or("Exam window unavailable during cleanup")?;
        // macOS: undo the kiosk window state, then set simple fullscreen to
        // what it was. Never back into native fullscreen: that is its own
        // Space, which is what the lockdown exists to avoid. `previous.1`
        // already counts simple fullscreen (see `engage`), so a rolled-back
        // entry returns to the covered onboarding screen it came from.
        #[cfg(target_os = "macos")]
        let fullscreen = {
            if let Ok(ns_window) = window.ns_window() {
                platform_rs::macos::restore_kiosk_window(ns_window as usize);
            }
            window
                .set_simple_fullscreen(previous.1)
                .map_err(|error| error.to_string())
        };
        #[cfg(not(target_os = "macos"))]
        let fullscreen = window
            .set_fullscreen(previous.1)
            .map_err(|error| error.to_string());
        let top = window
            .set_always_on_top(previous.0)
            .map_err(|error| error.to_string());
        fullscreen.and(top)
    }
}

impl lockdown_lifecycle::Operations for DesktopOperations {
    fn engage(&mut self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        if platform_rs::macos::desktop_recovery_pending() {
            return Err("Previous desktop settings still need restoration. In Settings, select Restore system settings before starting again.".into());
        }
        let window = self
            .app
            .get_webview_window("main")
            .ok_or("Exam window unavailable")?;
        let always_on_top = window
            .is_always_on_top()
            .map_err(|error| error.to_string())?;
        let native_fullscreen = window.is_fullscreen().map_err(|error| error.to_string())?;
        #[cfg(not(target_os = "macos"))]
        {
            self.previous_window = Some((always_on_top, native_fullscreen));
            window
                .set_always_on_top(true)
                .map_err(|error| error.to_string())?;
            window
                .set_fullscreen(true)
                .map_err(|error| error.to_string())?;
        }
        #[cfg(target_os = "macos")]
        let ns_window = window.ns_window().map_err(|error| error.to_string())? as usize;
        #[cfg(target_os = "macos")]
        {
            // tao's `is_fullscreen()` is false in simple fullscreen, which is
            // what onboarding uses on macOS; count both as "covered".
            let covered =
                native_fullscreen || platform_rs::macos::simple_fullscreen_engaged(ns_window);
            self.previous_window = Some((always_on_top, covered));
            // Native fullscreen gives the exam its own Space, and Spaces are
            // exactly what three-finger swipes and Ctrl+arrows move between.
            // Leave it for simple (pre-Lion) fullscreen, which covers the
            // screen without creating a Space.
            //
            // The wait is on AppKit's own state, not `is_fullscreen()`: tao
            // clears that the moment the exit is requested and runs the exit
            // animation later. Engaging simple fullscreen before the animation
            // finished let it restore the title bar, frame and window level
            // afterwards, so the exam ended up windowed and not on top. This
            // all happens before `lock_desktop`, which restarts the Dock,
            // the process that runs fullscreen transitions.
            if native_fullscreen {
                window
                    .set_fullscreen(false)
                    .map_err(|error| error.to_string())?;
                if !platform_rs::macos::wait_native_fullscreen_exit(
                    ns_window,
                    Duration::from_secs(3),
                ) {
                    return Err("The exam window did not leave native full screen".into());
                }
            }
            let fullscreen_window = window.clone();
            if !platform_rs::macos::engage_simple_fullscreen(ns_window, move |fullscreen| {
                fullscreen_window.set_always_on_top(true).is_ok()
                    && fullscreen_window.set_simple_fullscreen(fullscreen).is_ok()
            }) {
                return Err("Full-screen mode could not be engaged".into());
            }
        }
        self.platform_attempted = true;
        let budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
        #[cfg(target_os = "windows")]
        let protected = {
            let status = platform_rs::windows::lock_desktop_with_status()?;
            if let Some(advice) = status.registry.advice() {
                record_proctoring_event(
                    Some(&self.app),
                    "registry_lockdown_advisory",
                    &advice,
                    serde_json::json!({
                        "registry_status": status.registry.status,
                        "registry_applied": status.registry.applied,
                        "registry_not_applied": status.registry.not_applied,
                        "keyboard_active": status.keyboard_active,
                    }),
                );
            }
            status.keyboard_active
        };
        #[cfg(not(target_os = "windows"))]
        let protected = platform_dispatch!(lock_desktop(), else false);
        // Organizer exceptions may waive unavailable keyboard interception,
        // but cannot waive a failed recovery snapshot or incomplete OS command.
        if let Some(error) = budget.failure() {
            return Err(format!("Desktop setup could not complete safely: {error}"));
        }
        // Hide the Dock and menu bar, disable app switching, Force Quit and
        // the Apple menu, and pin the window to every Space. All of it is
        // process-local, so it cannot outlive the app. A failure here leaves
        // the keyboard tap and the settings lockdown in force, so it is
        // reported rather than refusing entry.
        #[cfg(target_os = "macos")]
        {
            let kiosk = platform_rs::macos::apply_kiosk(ns_window);
            // `lock_desktop` just restarted the Dock, which is what enforces
            // HideDock and DisableProcessSwitching; set them again once the
            // new Dock is up.
            platform_rs::macos::reapply_kiosk_later(ns_window);
            if let Err(error) = kiosk {
                record_proctoring_event(
                    Some(&self.app),
                    "kiosk_presentation_degraded",
                    &error,
                    serde_json::json!({}),
                );
            }
        }
        if !protected {
            if self.require_keyboard {
                return Err("Native keyboard lockdown failed".into());
            }
            record_proctoring_event(
                Some(&self.app),
                "keyboard_lockdown_advisory",
                "Keyboard protection unavailable; entry policy permits this limitation",
                serde_json::json!({}),
            );
        }
        Ok(())
    }
    fn rollback(&mut self) -> Result<(), String> {
        let native = if self.platform_attempted {
            release_native_desktop()
        } else {
            Ok(())
        };
        let window = self
            .previous_window
            .map_or(Ok(()), |previous| self.restore_window(previous));
        lockdown_lifecycle::combine_cleanup(native, window)
    }
    fn release(&mut self) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        platform_rs::windows::stop_clipboard_monitor();
        let native = release_native_desktop();
        purge_face_captures();
        let window = self.restore_window((false, false));
        lockdown_lifecycle::combine_cleanup(native, window)
    }
}

/// Legacy direct command: native platform defaults, without organizer policy.
/// The supported contest entry path is start_secure_session, which passes the
/// evaluated policy (including unsupported-platform and organizer exceptions).
#[tauri::command]
async fn lock_desktop(app: tauri::AppHandle) -> bool {
    let Ok(_step) = updates::exam_step() else {
        return false;
    };
    let entry_generation = lockdown_lifecycle()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .generation;
    #[cfg(target_os = "macos")]
    platform_rs::macos::set_lockdown_config(LockdownConfig::default());
    engage_desktop(app, !cfg!(target_os = "macos"), entry_generation)
        .await
        .is_ok()
}

fn release_native_desktop() -> Result<(), String> {
    let budget = platform_rs::process_runner::Budget::new(Duration::from_secs(20));
    platform_dispatch!(unlock_desktop(), else ());
    if let Some(error) = budget.failure() {
        return Err(format!(
            "Desktop restoration could not complete: {error}. Retry Restore system settings."
        ));
    }
    #[cfg(target_os = "windows")]
    if platform_rs::windows::desktop_recovery_pending() {
        return Err(
            "Some Windows settings could not be restored. Retry Restore system settings; changes made outside AMS Access will not be overwritten.".into(),
        );
    }
    #[cfg(target_os = "linux")]
    if platform_rs::linux::keyboard_recovery_pending() {
        return Err(
            "Some keyboard settings could not be restored. Retry restoring system controls.".into(),
        );
    }
    #[cfg(target_os = "macos")]
    if platform_rs::macos::desktop_recovery_pending() {
        // Name every setting still changed and how to put it back by hand.
        // The app keeps retrying in the background, but a candidate who has
        // to leave now should not be left with a Mac that will not swipe.
        let status = platform_rs::macos::restore_status();
        let mut message = String::from(
            "Some desktop settings could not be restored yet. AMS Access keeps retrying; you can also select Restore system settings.",
        );
        if !status.items.is_empty() {
            message.push_str(" Still changed:");
            for item in &status.items {
                message.push_str(&format!(" {} (fix: {});", item.label, item.fix_command));
            }
        }
        return Err(message);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn keep_exam_in_front(app: &tauri::AppHandle, generation: u64) {
    let locked = move || {
        LOCKDOWN_ENGAGED.load(Ordering::SeqCst)
            && LOCKDOWN_GENERATION.load(Ordering::SeqCst) == generation
    };
    let handle = app.clone();
    let asked = app.run_on_main_thread(move || {
        let window = handle.get_webview_window("main");
        match window.map(|window| window.gtk_window()) {
            Some(Ok(window)) => linux_front::keep(
                window.into(),
                locked,
                platform_rs::linux::gnome_shell_answers,
            ),
            _ => eprintln!("[ams][front] no exam window to keep in front"),
        }
    });
    if let Err(error) = asked {
        eprintln!("[ams][front] {error}");
    }
}

async fn engage_desktop(
    app: tauri::AppHandle,
    require_keyboard: bool,
    entry_generation: u64,
) -> Result<(), String> {
    KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut state = lockdown_lifecycle()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut operations = DesktopOperations::new(app.clone(), require_keyboard);
        match state.start_if_current(entry_generation, &mut operations) {
            Ok(Some(started)) => {
                LOCKDOWN_GENERATION.store(state.generation, Ordering::SeqCst);
                #[cfg(target_os = "windows")]
                if started {
                    LOCKDOWN_REQUIRES_KEYBOARD.store(require_keyboard, Ordering::SeqCst);
                }
                LOCKDOWN_ENGAGED.store(true, Ordering::SeqCst);
                // Under the lifecycle lock, so an unlock cannot restore the
                // default menu first and then be overwritten by this one.
                #[cfg(target_os = "macos")]
                set_contest_menu(&app, true);
                #[cfg(target_os = "windows")]
                if started {
                    start_windows_monitors(&app, state.generation);
                }
                #[cfg(target_os = "linux")]
                if started {
                    keep_exam_in_front(&app, state.generation);
                }
                #[cfg(target_os = "macos")]
                let _ = started;
                Ok(())
            }
            Ok(None) => Err("Desktop entry was cancelled by restoration".into()),
            Err(error) => {
                LOCKDOWN_ENGAGED.store(false, Ordering::SeqCst);
                record_proctoring_event(
                    Some(&app),
                    "lockdown_failed",
                    &error,
                    serde_json::json!({"cleanup_requested":true}),
                );
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

/// macOS: the default menu's Quit ⌘Q, Close ⌘W, Hide ⌘H and Minimize ⌘M
/// match by character, so they got past the keycode-based tap on AZERTY and
/// Dvorak. Quit goes straight to `terminate:`, which no Tauri hook can
/// cancel, so while the contest is locked the menu has no such items. Edit
/// stays: WebKit's copy, paste and undo go through it.
#[cfg(target_os = "macos")]
fn set_contest_menu(app: &tauri::AppHandle, locked: bool) {
    use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
    let menu = if locked {
        (|| -> tauri::Result<Menu<tauri::Wry>> {
            let app_menu = Submenu::with_items(
                app,
                "AMS Access",
                true,
                &[&PredefinedMenuItem::about(app, None, None)?],
            )?;
            let edit = Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?;
            Menu::with_items(app, &[&app_menu, &edit])
        })()
    } else {
        Menu::default(app)
    };
    if let Ok(menu) = menu {
        let _ = app.set_menu(menu);
    }
}

/// The record for a change of the keyboard hook during an exam.
#[cfg(target_os = "windows")]
fn keyboard_hook_event(
    before: platform_rs::windows::KeyboardHookHealth,
    now: platform_rs::windows::KeyboardHookHealth,
) -> (&'static str, &'static str) {
    use platform_rs::windows::KeyboardHookHealth::{KeysPassed, Ready, Unavailable};
    match (before, now) {
        (_, Unavailable) => (
            "keyboard_hook_degraded",
            "Keyboard hook unavailable or renewal failed; protection is degraded",
        ),
        (_, KeysPassed) => (
            "keyboard_hook_degraded",
            "Windows does not call the keyboard hook: keys pressed in the exam window passed it, also after it was installed again",
        ),
        (KeysPassed, Ready) => (
            "keyboard_hook_recovered",
            "Windows calls the keyboard hook again",
        ),
        (_, Ready) => (
            "keyboard_hook_recovered",
            "Keyboard hook installed again; callback delivery remains unverified",
        ),
    }
}

#[cfg(target_os = "windows")]
fn start_windows_monitors(app: &tauri::AppHandle, generation: u64) {
    // Capture affinity is advisory; log and publish its result even without an HWND.
    request_windows_capture_protection(app, "monitor_start");
    let policies = platform_rs::windows::other_policies();
    if !policies.is_empty() {
        record_watcher_event(
            Some(app),
            "webview_policy_present",
            "Policies on this computer change the webview of the exam",
            serde_json::json!({ "severity": "low", "policies": policies }),
        );
    }
    let kept = platform_rs::windows::take_kept_settings();
    if !kept.is_empty() {
        record_watcher_event(
            Some(app),
            "desktop_setting_kept",
            "Settings an earlier exam had changed were changed again by somebody, and stay so",
            serde_json::json!({ "severity": "info", "settings": kept }),
        );
    }
    // Start the virtual desktop guard for the exam window when an HWND exists.
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(hwnd) = win.hwnd() {
            platform_rs::windows::spawn_virtual_desktop_guard(hwnd.0 as isize);
            platform_rs::windows::block_edge_swipes(hwnd.0 as isize);
            // Brings the exam back within moments. The watch below records why.
            let leavings = platform_rs::windows::spawn_front_watch(hwnd.0 as isize);

            // F6: native clipboard monitor. Subscribes to WM_CLIPBOARDUPDATE and
            // emits classified clipboard events (image capture / external write /
            // write) as proctoring audit events. Metadata only, never reads
            // clipboard contents. Register the callback once, then start the
            // message-only-window monitor for the exam HWND.
            let cb_app = app.clone();
            platform_rs::windows::set_clipboard_event_callback(move |kind, detail, payload| {
                let payload: serde_json::Value =
                    serde_json::from_str(&payload).unwrap_or_else(|_| serde_json::json!({}));
                record_watcher_event(Some(&cb_app), kind, detail, payload);
            });
            platform_rs::windows::start_clipboard_monitor(hwnd.0 as isize);

            // F11: injected-keystroke rejection. The LL keyboard hook swallows any
            // synthetic (SendInput/keybd_event) keystroke during lockdown and raises
            // this callback so the blocked attempt is recorded as a proctoring
            // violation. Emission is throttled (once/sec) inside platform-rs.
            let inj_app = app.clone();
            platform_rs::windows::set_injected_input_callback(move |kind, detail| {
                when_watching(|| {
                    record_violation(Some(&inj_app), kind, detail);
                    // An on-screen keyboard counts too. Without a word, whoever
                    // uses one only sees that nothing is typed. Not on this
                    // thread: Windows waits for it at every key.
                    let app = inj_app.clone();
                    tauri::async_runtime::spawn(async move {
                        use tauri::Emitter;
                        let _ = app.emit(
                            "lockdown-event",
                            serde_json::json!({ "kind": "injected_input", "detail": "" }),
                        );
                    });
                });
            });

            // F1 + kiosk: native focus watchdog. Re-asserts fullscreen/foreground
            // (drift-checked, flicker-safe) and reports lock/loss with severity.
            // Posture is DETECT-AND-REPORT: CAD/Win+L are unblockable from user
            // mode (see windows-fullscreen-kiosk spec §1); we never claim to block
            // them and never auto-end a contest. All decision logic is the pure,
            // unit-tested platform_rs::kiosk::decide(); this thread only observes
            // and executes. Drains any open episode via on_teardown() on exit.
            // Each watchdog belongs to exactly one lifecycle generation.
            let app_handle = app.clone();
            let hwnd_raw = hwnd.0 as isize;
            std::thread::spawn(move || {
                use tauri::Manager;
                let start = std::time::Instant::now();
                let mut state = platform_rs::kiosk::KioskState::default();
                let mut hook_health = platform_rs::windows::KeyboardHookHealth::Ready;
                let mut windows = platform_rs::windows::WindowWatch::new(hwnd_raw);
                let mut leaving = platform_rs::leaving::Leaving::default();
                let mut looks = 0u32;
                let mut away = false;
                // When what is looked at happened. It never goes back.
                let mut happened_ms = 0u64;
                let mut around = platform_rs::surroundings::Surroundings::new(
                    platform_rs::windows::surroundings(),
                );
                loop {
                    let paused_at = platform_rs::windows::surroundings().up_ms;
                    std::thread::sleep(Duration::from_millis(750));
                    let moment = platform_rs::windows::surroundings();
                    let changes = around.look(moment, moment.up_ms.saturating_sub(paused_at));
                    let now_ms = start.elapsed().as_millis() as u64;
                    if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst)
                        || LOCKDOWN_GENERATION.load(Ordering::SeqCst) != generation
                    {
                        for action in platform_rs::kiosk::on_teardown(&mut state, now_ms) {
                            execute_kiosk_action(&app_handle, hwnd_raw, action);
                        }
                        break;
                    }
                    // A leaving since the last look comes first, also when the exam is
                    // back already.
                    let change = leavings.take();
                    let left_for = change.as_ref().and_then(|change| change.left.as_ref());
                    let (exam_fg, fg_null, fg_hwnd, fg_secure, fg_proc) = match (&change, left_for)
                    {
                        (_, Some(left)) => left.observed.clone(),
                        (Some(_back), None) => (true, false, hwnd_raw, false, None),
                        (None, None) => platform_rs::windows::observe_foreground(hwnd_raw),
                    };
                    let happened = change
                        .as_ref()
                        .map_or_else(std::time::Instant::now, |it| it.at);
                    happened_ms =
                        happened_ms.max(happened.duration_since(start).as_millis() as u64);
                    let is_fs = app_handle
                        .get_webview_window("main")
                        .map(|w| w.is_fullscreen().unwrap_or(true))
                        .unwrap_or(true)
                        && platform_rs::windows::exam_covers_display(hwnd_raw);
                    let input = platform_rs::kiosk::TickInput {
                        now_ms: happened_ms,
                        exam_is_foreground: exam_fg,
                        foreground_is_null: fg_null,
                        foreground_hwnd: fg_hwnd,
                        foreground_is_secure_system: fg_secure,
                        foreground_process: fg_proc,
                        is_fullscreen: is_fs,
                        is_always_on_top: platform_rs::windows::is_on_top(hwnd_raw),
                    };
                    let owed = leaving.observed(&input);
                    looks += 1;
                    let was_away = std::mem::replace(&mut away, !exam_fg && !fg_null && !fg_secure);
                    let new = left_for.is_some() || (away && !was_away);
                    let seen = (looks.is_multiple_of(2) || new)
                        .then(|| windows.look(now_ms, leaving.is_open(), left_for));
                    // Serialize the final ownership check and mutations with
                    // teardown. An earlier observation may outlive its session.
                    let owner = lockdown_lifecycle()
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if !owner.active || owner.generation != generation {
                        for action in platform_rs::kiosk::on_teardown(&mut state, now_ms) {
                            execute_kiosk_action(&app_handle, hwnd_raw, action);
                        }
                        break;
                    }
                    for change in changes {
                        record_surroundings_change(&app_handle, change);
                    }
                    if let Some(detail) = owed {
                        // The page was told when it happened.
                        record_watcher_event(
                            Some(&app_handle),
                            "focus_loss",
                            &detail,
                            serde_json::json!({ "severity": "medium", "source": "kiosk" }),
                        );
                    }
                    if let Some(seen) = seen {
                        windows.put(seen.order);
                        leaving.looked(exam_watch::look(
                            Some(&app_handle),
                            seen.programs,
                            seen.other_account,
                        ));
                    }
                    let health = platform_rs::windows::keyboard_hook_health();
                    if health != hook_health {
                        let (kind, detail) = keyboard_hook_event(hook_health, health);
                        record_watcher_event(
                            Some(&app_handle),
                            kind,
                            detail,
                            serde_json::json!({
                                "required": LOCKDOWN_REQUIRES_KEYBOARD.load(Ordering::SeqCst),
                                "diagnostics": platform_rs::windows::keyboard_hook_delivery_diagnostics(),
                            }),
                        );
                        hook_health = health;
                    }
                    let mut left = None;
                    for action in platform_rs::kiosk::decide(&mut state, input) {
                        match &action {
                            platform_rs::kiosk::Action::Report { event, .. }
                                if leaving.has_to_wait(event) =>
                            {
                                left = Some(action);
                            }
                            _ => run_kiosk_action(&app_handle, hwnd_raw, action, &mut leaving),
                        }
                    }
                    drop(owner);
                    // The exam was asked to come back; what is still in front of it now?
                    let Some(left) = left else { continue };
                    leaving.look_again(|open| {
                        std::thread::sleep(platform_rs::leaving::BETWEEN);
                        if platform_rs::windows::observe_foreground(hwnd_raw).0 {
                            return None;
                        }
                        let seen = windows.look(start.elapsed().as_millis() as u64, open, None);
                        let owner = lockdown_lifecycle()
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        (owner.active && owner.generation == generation).then(|| {
                            exam_watch::look(Some(&app_handle), seen.programs, seen.other_account)
                        })
                    });
                    run_kiosk_action(&app_handle, hwnd_raw, left, &mut leaving);
                }
            });
        }
    }
}

#[tauri::command]
async fn unlock_desktop(app: tauri::AppHandle) -> Result<(), String> {
    KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let mut state = lockdown_lifecycle()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        LOCKDOWN_ENGAGED.store(false, Ordering::SeqCst);
        LOCKDOWN_GENERATION.fetch_add(1, Ordering::SeqCst);
        // Under the lock, like engage_desktop, so the last one to run wins.
        #[cfg(target_os = "macos")]
        set_contest_menu(&app, false);
        let result = state.stop(&mut DesktopOperations::new(app.clone(), false));
        if let Err(error) = &result {
            record_proctoring_event(
                Some(&app),
                "lockdown_cleanup_failed",
                error,
                serde_json::json!({}),
            );
        }
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Read-only probe: is a real exam lockdown engaged with its required protections?
///
/// The contest UI uses this as a defense-in-depth chokepoint: no real
/// (non-dry-run) proctored session may render the contest unless lockdown is
/// engaged. Read-only: it never mutates state or touches the OS.
#[tauri::command]
fn is_lockdown_engaged() -> bool {
    #[cfg(target_os = "windows")]
    if !windows_firewall::protection_ready() {
        return false;
    }
    #[cfg(target_os = "windows")]
    if LOCKDOWN_REQUIRES_KEYBOARD.load(Ordering::SeqCst)
        && !platform_rs::windows::keyboard_hook_ready()
    {
        return false;
    }
    LOCKDOWN_ENGAGED.load(Ordering::SeqCst)
}

/// Merge bounded recent in-memory/disk diagnostics for the current binding.
fn recent_event_history<T: for<'de> Deserialize<'de> + Serialize + Clone>(
    app: &tauri::AppHandle,
    stream: &str,
    mut entries: Vec<T>,
) -> Vec<T> {
    let binding = event_record_binding()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let mut seen: HashSet<String> = entries
        .iter()
        .filter_map(|entry| event_store::event_identity(entry).ok())
        .collect();
    match local_event_store(Some(app)).recent_history(binding.as_ref(), RECENT_EVENT_LIMIT) {
        Ok(history) => {
            for value in history {
                if value.get("stream").and_then(serde_json::Value::as_str) != Some(stream) {
                    continue;
                }
                if let Ok(entry) = serde_json::from_value::<T>(value) {
                    if let Ok(identity) = event_store::event_identity(&entry) {
                        if seen.insert(identity) {
                            entries.push(entry);
                        }
                    }
                }
            }
        }
        Err(error) => note_event_error("read diagnostic history", error),
    }
    entries.sort_by_cached_key(|entry| {
        serde_json::to_value(entry)
            .ok()
            .and_then(|value| value.get("ts").and_then(serde_json::Value::as_u64))
            .unwrap_or(0)
    });
    if entries.len() > RECENT_EVENT_LIMIT {
        entries.drain(..entries.len() - RECENT_EVENT_LIMIT);
    }
    entries
}
#[tauri::command]
async fn get_violation_log(app: tauri::AppHandle) -> Result<Vec<ViolationEntry>, String> {
    event_recorder()?.submit(|| Ok(())).await?;
    tauri::async_runtime::spawn_blocking(move || get_violation_log_now(app))
        .await
        .map_err(|error| error.to_string())
}
fn get_violation_log_now(app: tauri::AppHandle) -> Vec<ViolationEntry> {
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let entries = violation_log()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .snapshot();
    recent_event_history(&app, "violation", entries)
}

/// Record a violation from the frontend (blocked app opened during exam, focus lost, etc).
#[tauri::command]
async fn log_violation(app: tauri::AppHandle, kind: String, detail: String) -> Result<(), String> {
    if !event_input_valid(&kind, &detail, None) {
        return Err("Event exceeds recorder input limit".into());
    }
    let ts = unix_ts_ms();
    event_recorder()?
        .submit(move || record_violation_now(Some(&app), &kind, &detail, ts))
        .await
}

/// Persist a structured proctoring audit event from the frontend.
#[tauri::command]
async fn log_proctoring_event(
    app: tauri::AppHandle,
    kind: Option<String>,
    event: Option<String>,
    detail: Option<String>,
    reason: Option<String>,
    timestamp: Option<u64>,
    payload: Option<serde_json::Value>,
) -> Result<(), String> {
    let event_kind = kind
        .or(event)
        .unwrap_or_else(|| "proctoring_event".to_string());
    let event_detail = detail
        .or(reason)
        .unwrap_or_else(|| "frontend_proctoring_event".to_string());
    let mut event_payload = payload.unwrap_or_else(|| serde_json::json!({}));
    if let serde_json::Value::Object(ref mut object) = event_payload {
        if let Some(ts) = timestamp {
            object.insert("frontend_ts".to_string(), serde_json::json!(ts));
        }
    }
    if !event_input_valid(&event_kind, &event_detail, Some(&event_payload)) {
        return Err("Event exceeds recorder input limit".into());
    }
    let ts = unix_ts_ms();
    let claim = event_payload
        .get("client_event_id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    event_recorder()?
        .submit(move || {
            // Ordered with configure_event_stream on the same recorder queue.
            let bound = event_record_binding()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_some();
            write_webview_event(claim.as_deref(), bound, || {
                record_proctoring_event_now(
                    Some(&app),
                    &event_kind,
                    &event_detail,
                    event_payload,
                    ts,
                )
            })
        })
        .await
}
/// The recorder's side of a webview write: claim the signal (the webview may
/// have given up waiting and queued it itself, see `claim_for_webview`; then
/// nothing is written), persist it, and say whether it will be uploaded.
fn write_webview_event(
    claim: Option<&str>,
    bound: bool,
    persist: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if let Some(id) = claim {
        if !claim_event(id, EventClaim::Recorder) {
            return Err(EVENT_CLAIMED_BY_WEBVIEW.into());
        }
    }
    persist()?;
    webview_record_outcome(bound)
}
const EVENT_NOT_BOUND: &str = "Recorded locally only: no session is armed for upload";
const EVENT_CLAIMED_BY_WEBVIEW: &str = "Not recorded: the webview queued this signal itself";

/// Who delivers a webview signal that carries a `client_event_id`: the
/// native recorder or the webview's own queue. The first claim wins, so a
/// native write that lands after the webview gave up waiting, and the
/// webview's fallback, never both reach the server.
#[derive(Clone, Copy, Debug, PartialEq)]
enum EventClaim {
    Recorder,
    Webview,
}
static EVENT_CLAIMS: Mutex<VecDeque<(String, EventClaim)>> = Mutex::new(VecDeque::new());
// Claims only matter for the few seconds a native write can lag; keep a
// bounded window of recent ids.
const EVENT_CLAIM_LIMIT: usize = 4096;
fn claim_event(id: &str, claimant: EventClaim) -> bool {
    let mut claims = EVENT_CLAIMS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, owner)) = claims.iter().find(|(claimed, _)| claimed == id) {
        return *owner == claimant;
    }
    if claims.len() >= EVENT_CLAIM_LIMIT {
        claims.pop_front();
    }
    claims.push_back((id.to_owned(), claimant));
    true
}
/// The webview's native write is late: may the webview queue it instead?
/// True when the webview now owns the signal (the recorder will not write
/// it); false when the recorder already took it (the native copy stands).
#[tauri::command]
async fn claim_for_webview(id: String) -> bool {
    claim_for_webview_now(&id)
}
fn claim_for_webview_now(id: &str) -> bool {
    claim_event(id, EventClaim::Webview)
}
/// A webview record written while no session is armed stays a local trace
/// and is never uploaded: report that, so the caller delivers the signal
/// another way (the webview queue) instead of believing it was sent.
fn webview_record_outcome(bound: bool) -> Result<(), String> {
    if bound {
        Ok(())
    } else {
        Err(EVENT_NOT_BOUND.into())
    }
}

/// How many screens the exam can see, right now.
///
/// The readiness probe counts displays once, at the door, as part of a
/// twenty-second scan. Nothing looked again: a candidate who passed entry on
/// a laptop and then plugged in a monitor had a second screen for the whole
/// paper, with the exam pinned to one of them and anything at all on the
/// other.
///
/// Deliberately not the readiness probe. That one enumerates processes and
/// remote-access tools and is far too heavy to run on a timer; this is a
/// monitor enumeration and nothing else, cheap enough to ask every few
/// seconds. Tauri's own API, so it behaves the same on all three platforms
/// rather than needing a native probe per OS.
#[tauri::command]
fn count_monitors(window: tauri::Window) -> usize {
    let count = window.available_monitors().map(|m| m.len()).unwrap_or(1);
    // The page records a second one, so the native watch need not do it as well.
    #[cfg(target_os = "macos")]
    platform_rs::macos::page_counted_displays(count);
    #[cfg(target_os = "linux")]
    platform_rs::linux::page_counted_displays(count);
    #[cfg(target_os = "windows")]
    platform_rs::windows::page_counted_displays(count);
    count
}

/// A second screen that the count of displays does not show: a copy of the only one,
/// or one that is wireless or made by a program. For the display step of the setup,
/// which says how to end it. None where there is none or nobody can say for sure.
#[tauri::command]
fn get_screen_hint() -> Option<serde_json::Value> {
    #[cfg(target_os = "windows")]
    return platform_rs::windows::screen_hint().and_then(|hint| serde_json::to_value(hint).ok());
    #[cfg(not(target_os = "windows"))]
    None
}

/// Return bounded persisted structured events for the current session.
#[tauri::command]
async fn get_proctoring_log(app: tauri::AppHandle) -> Result<Vec<ProctoringEventEntry>, String> {
    event_recorder()?.submit(|| Ok(())).await?;
    tauri::async_runtime::spawn_blocking(move || get_proctoring_log_now(app))
        .await
        .map_err(|error| error.to_string())
}
fn get_proctoring_log_now(app: tauri::AppHandle) -> Vec<ProctoringEventEntry> {
    let _scope = EVENT_RECORD_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let entries = proctoring_log()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .snapshot();
    recent_event_history(&app, "proctoring", entries)
}

/// Restrict native and (for supervised Windows builds) verified private WebView2
/// outbound destinations to `allowed_domains`, resolved to IPs at call time.
/// The native-owned dedicated voice relay is added after the API resolves.
/// Rules persist until `disable_network_lockdown` is called.
#[tauri::command]
async fn enable_network_lockdown(
    app: tauri::AppHandle,
    allowed_domains: Vec<String>,
) -> Result<bool, String> {
    let _step = updates::exam_step()?;
    #[cfg(target_os = "linux")]
    {
        let tell = move |entry: &platform_rs::network_record::Entry| {
            use tauri::Emitter;
            record_watcher_event(
                Some(&app),
                entry.kind,
                &entry.detail,
                serde_json::json!({ "source": "platform_lockdown" }),
            );
            let _ = app.emit(
                "lockdown-event",
                serde_json::json!({ "kind": entry.kind, "detail": entry.detail }),
            );
        };
        tauri::async_runtime::spawn_blocking(move || {
            linux_allowlist::start(allowed_domains, tell).map(|()| true)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        // Resolvers are included and the API host is re-resolved while the
        // lockdown is live; see platform_rs::macos::allowlist.
        tauri::async_runtime::spawn_blocking(move || {
            // Empty (so the relay is refused) unless the API resolves.
            let addresses = |domains: &[String]| {
                network_allowlist::with_reviewed_voice_relay(platform_rs::macos::resolve_allowlist(
                    domains,
                ))
            };
            // The helper holds the relay to its TURN ports.
            let relays = [network_allowlist::REVIEWED_VOICE_RELAY_IP.to_string()];
            platform_rs::macos::enable_and_follow(&allowed_domains, &relays, addresses)
                .map(|()| true)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        // A build that never asked for elevation cannot raise a firewall, so say
        // so instead of resolving every allowlist host and then asking Windows
        // for a change it will refuse. `false` is the existing "not applied"
        // answer, the caller already treats it as advisory, because this has
        // always been best-effort on machines where it could not engage.
        if !WANTS_FIREWALL {
            return Ok(false);
        }
        let ticket = windows_firewall::enable_ticket();
        let domains = allowed_domains.clone();
        let ips = tauri::async_runtime::spawn_blocking(move || windows_firewall::resolve(&domains))
            .await
            .map_err(|error| error.to_string())?;
        let ips = network_allowlist::with_reviewed_voice_relay(ips)?;
        windows_firewall::enable(app, allowed_domains, ips, ticket).await
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        let mut ips: Vec<String> = Vec::new();

        for domain in &allowed_domains {
            // If it's already a raw IP, use it directly
            if domain.parse::<std::net::IpAddr>().is_ok() {
                if !ips.contains(domain) {
                    ips.push(domain.clone());
                }
                continue;
            }
            // Try resolving as hostname (port doesn't matter for resolution; use 443)
            let addr = format!("{}:443", domain);
            if let Ok(addrs) = addr.as_str().to_socket_addrs() {
                for a in addrs {
                    let ip = a.ip().to_string();
                    if !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
            }
        }

        // LX-3/LX-4: under the default-DROP firewall the system DNS resolver must
        // stay reachable or every subsequent name lookup (incl. re-resolution of the
        // allowed API/judge hosts) fails. Add each /etc/resolv.conf nameserver to the
        // allowlist. We add the resolver *host* (covers both UDP and TCP 53 in the
        // helper's address-based rules) rather than port-scoping, mirroring how the
        // allowed API hosts are permitted wholesale. Both v4 and v6 nameservers are
        // included; the helper family-splits them.
        #[cfg(target_os = "linux")]
        for ns in resolv_conf_nameservers() {
            if !ips.contains(&ns) {
                ips.push(ns);
            }
        }

        let ips = network_allowlist::with_reviewed_voice_relay(ips)?;

        // The Linux/macOS client returns Err when the privileged helper is not
        // installed/running. Propagate that failure to ContestLaunch's final network
        // gate; the earlier readiness policy treats CheckKind::Network as advisory.
        // The frontend's decideNetworkLockdown applies the final platform policy.
        platform_dispatch!(
            enable_network_lockdown(&ips),
            else Err("Network lockdown not supported on this platform".to_string())
        )
        .map(|_| true)
    }
}

/// Parse `nameserver <ip>` lines out of a resolv.conf-format string.
/// Returns valid IP literals only, in order, deduped.
#[cfg(all(test, target_os = "linux"))]
fn parse_resolv_nameservers(contents: &str) -> Vec<String> {
    platform_rs::linux::parse_resolv_nameservers(contents)
}

/// Nameservers the default-DROP firewall must keep reachable so name
/// resolution survives the lockdown.
#[cfg(target_os = "linux")]
fn resolv_conf_nameservers() -> Vec<String> {
    platform_rs::linux::configured_nameservers()
}

#[cfg(all(test, target_os = "linux"))]
mod resolv_tests {
    use super::parse_resolv_nameservers;

    #[test]
    fn parses_nameservers_skips_comments_and_dupes() {
        let etc = "# stub\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch .\n";
        let run = "# real upstream\nnameserver 192.168.0.1\nnameserver 192.168.0.1\nnameserver not-an-ip\n";
        let mut all = parse_resolv_nameservers(etc);
        for ns in parse_resolv_nameservers(run) {
            if !all.contains(&ns) {
                all.push(ns);
            }
        }
        // The real upstream MUST be present (this is the bug fix), the stub too,
        // duplicates collapsed, and the malformed line dropped.
        assert!(
            all.contains(&"192.168.0.1".to_string()),
            "real upstream must be allowlisted"
        );
        assert!(all.contains(&"127.0.0.53".to_string()));
        assert_eq!(
            all.iter().filter(|x| x.as_str() == "192.168.0.1").count(),
            1
        );
        assert!(!all.iter().any(|x| x == "not-an-ip"));
    }
}

/// Remove all AMS firewall rules and restore normal internet access. With
/// `keep_trying` the exam goes on after a lockdown that failed or took too long:
/// macOS and Linux then keep rules that are in force by now, and otherwise try in
/// the background until they are. Windows has no such retry.
#[tauri::command]
async fn disable_network_lockdown(keep_trying: Option<bool>) -> Result<bool, String> {
    let keep_trying = keep_trying.unwrap_or(false);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = keep_trying;
    #[cfg(target_os = "linux")]
    {
        if keep_trying {
            return tauri::async_runtime::spawn_blocking(|| {
                linux_allowlist::keep_trying().map(|()| true)
            })
            .await
            .map_err(|error| error.to_string())?;
        }
        LINUX_NETWORK.invalidate();
        tauri::async_runtime::spawn_blocking(|| {
            LINUX_NETWORK
                .restore(platform_rs::linux::disable_network_lockdown)
                .map(|_| true)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        let network = if WANTS_FIREWALL {
            windows_firewall::disable().await
        } else {
            Ok(false)
        };
        let disabled = network?;
        Ok(disabled)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        // Waits for the helper, which on a slow Mac takes seconds.
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            if keep_trying {
                return platform_rs::macos::keep_trying().map(|()| true);
            }
            platform_dispatch!(
                disable_network_lockdown(),
                else Err("Network lockdown not supported on this platform".to_string())
            )
            .map(|_| true)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

/// Where face captures land. One definition, because the purge below has to
/// agree with the writer exactly, a purge pointed at the wrong directory
/// silently does nothing, which is indistinguishable from working.
fn face_capture_dir() -> String {
    if cfg!(target_os = "windows") {
        format!(
            "{}\\ams_faces",
            std::env::var("TEMP").unwrap_or_else(|_| "C:\\Windows\\Temp".into())
        )
    } else {
        std::env::temp_dir().join("ams_faces").display().to_string()
    }
}

/// Delete the face captures this machine has accumulated.
///
/// Nothing ever uploads these: there is no endpoint and no reviewer, so the
/// only thing they can do after a session is sit on a contestant's disk. They
/// were never cleaned up, so every rehearsal and every exam left another set
/// behind indefinitely.
///
/// Called on teardown and again at startup. Startup is the one that matters:
/// teardown does not run when the app is killed mid-exam, which is exactly the
/// case that used to strand them for good.
///
/// Best-effort by design. A file held open by an antivirus scanner must not
/// take down lockdown teardown, and failing to delete a temp file is not
/// something to tell a candidate about mid-contest.
fn purge_face_captures() {
    let dir = face_capture_dir();
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => eprintln!("[ams][faces] cleared {dir}"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => eprintln!("[ams][faces] could not clear {dir}: {err}"),
    }
}

/// Result returned by `save_face_image`, includes backend image validation outcome.
#[derive(Serialize)]
struct FaceSaveResult {
    path: String,
    face_verified: bool,
    rejection_reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct ModelManifest {
    files: Vec<ModelManifestFile>,
}

#[derive(Serialize, Deserialize)]
struct ModelManifestFile {
    path: String,
    sha256: String,
    bytes: u64,
}

#[derive(Serialize)]
struct ModelAssetVerification {
    ok: bool,
    base_dir: Option<String>,
    checked_files: usize,
    error: Option<String>,
}

fn candidate_model_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        dirs.push(resource_dir.join("models").join("blazeface"));
    }
    #[cfg(debug_assertions)]
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.join("apps/web/public/models/blazeface"));
        dirs.push(cwd.join("../../web/public/models/blazeface"));
    }
    dirs
}

fn sha256_file(path: &Path) -> Result<(String, u64), String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let size = bytes.len() as u64;
    let digest = Sha256::digest(&bytes);
    Ok((hex::encode(digest), size))
}

fn safe_relative_manifest_path(path: &str) -> Option<&Path> {
    let relative = Path::new(path);
    if path.trim().is_empty()
        || relative.is_absolute()
        || relative
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(relative)
}

fn manifest_file_set(manifest: &ModelManifest) -> Option<HashSet<String>> {
    let mut files = HashSet::new();
    for file in &manifest.files {
        let relative = safe_relative_manifest_path(&file.path)?;
        files.insert(relative.to_string_lossy().replace('\\', "/"));
    }
    Some(files)
}

fn verify_blazeface_model_shape(base: &Path, manifest: &ModelManifest) -> Result<(), String> {
    let manifest_files =
        manifest_file_set(manifest).ok_or_else(|| "invalid_manifest_path".to_string())?;
    let expected_files: HashSet<String> = EXPECTED_BLAZEFACE_ASSETS
        .iter()
        .map(|(path, _, _)| (*path).to_string())
        .collect();
    if manifest_files != expected_files {
        return Err("manifest_assets_do_not_match_pinned_set".to_string());
    }

    for (expected_path, expected_hash, expected_bytes) in EXPECTED_BLAZEFACE_ASSETS {
        let Some(file) = manifest
            .files
            .iter()
            .find(|file| file.path == *expected_path)
        else {
            return Err(format!("missing_expected_asset: {expected_path}"));
        };
        if file.sha256 != *expected_hash || file.bytes != *expected_bytes {
            return Err(format!("unexpected_manifest_digest: {expected_path}"));
        }
    }

    let model_path = base.join("model.json");
    let raw =
        std::fs::read_to_string(&model_path).map_err(|e| format!("model_json_read_failed: {e}"))?;
    let model_json: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("model_json_parse_failed: {e}"))?;
    if model_json.get("format").and_then(|v| v.as_str()) != Some("graph-model") {
        return Err("unexpected_model_format".to_string());
    }

    let mut referenced_weights = HashSet::new();
    let groups = model_json
        .get("weightsManifest")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "weights_manifest_missing".to_string())?;
    for group in groups {
        let paths = group
            .get("paths")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "weights_paths_missing".to_string())?;
        for path_value in paths {
            let path = path_value
                .as_str()
                .ok_or_else(|| "weights_path_not_string".to_string())?;
            let relative = safe_relative_manifest_path(path)
                .ok_or_else(|| format!("invalid_weight_path: {path}"))?;
            let normalized = relative.to_string_lossy().replace('\\', "/");
            if !manifest_files.contains(&normalized) {
                return Err(format!("weight_missing_from_manifest: {normalized}"));
            }

            let bytes = std::fs::read(base.join(relative))
                .map_err(|e| format!("weight_read_failed: {normalized}: {e}"))?;
            let prefix_len = bytes.len().min(256);
            let prefix = String::from_utf8_lossy(&bytes[..prefix_len]).to_ascii_lowercase();
            if prefix.contains("<html") || prefix.contains("<!doctype") {
                return Err(format!("weight_asset_is_html: {normalized}"));
            }
            referenced_weights.insert(normalized);
        }
    }

    if referenced_weights.is_empty() {
        return Err("no_weight_assets_referenced".to_string());
    }

    Ok(())
}

#[tauri::command]
fn verify_face_model_assets(app: tauri::AppHandle) -> ModelAssetVerification {
    for base in candidate_model_dirs(&app) {
        let manifest_path = base.join("manifest.json");
        if !manifest_path.exists() {
            continue;
        }

        let raw = match std::fs::read_to_string(&manifest_path) {
            Ok(raw) => raw,
            Err(e) => {
                return ModelAssetVerification {
                    ok: false,
                    base_dir: Some(base.display().to_string()),
                    checked_files: 0,
                    error: Some(format!("manifest_read_failed: {e}")),
                };
            }
        };
        let manifest: ModelManifest = match serde_json::from_str(&raw) {
            Ok(manifest) => manifest,
            Err(e) => {
                return ModelAssetVerification {
                    ok: false,
                    base_dir: Some(base.display().to_string()),
                    checked_files: 0,
                    error: Some(format!("manifest_parse_failed: {e}")),
                };
            }
        };

        if manifest.files.is_empty() {
            return ModelAssetVerification {
                ok: false,
                base_dir: Some(base.display().to_string()),
                checked_files: 0,
                error: Some("manifest_empty".to_string()),
            };
        }

        for file in &manifest.files {
            let relative = match safe_relative_manifest_path(&file.path) {
                Some(relative) => relative,
                None => {
                    return ModelAssetVerification {
                        ok: false,
                        base_dir: Some(base.display().to_string()),
                        checked_files: 0,
                        error: Some(format!("invalid_manifest_path: {}", file.path)),
                    };
                }
            };
            let path = base.join(relative);
            let (actual_hash, actual_size) = match sha256_file(&path) {
                Ok(result) => result,
                Err(e) => {
                    return ModelAssetVerification {
                        ok: false,
                        base_dir: Some(base.display().to_string()),
                        checked_files: 0,
                        error: Some(format!("asset_read_failed: {}: {e}", file.path)),
                    };
                }
            };
            if actual_size != file.bytes || actual_hash != file.sha256 {
                return ModelAssetVerification {
                    ok: false,
                    base_dir: Some(base.display().to_string()),
                    checked_files: 0,
                    error: Some(format!("asset_integrity_failed: {}", file.path)),
                };
            }
        }

        if let Err(error) = verify_blazeface_model_shape(&base, &manifest) {
            return ModelAssetVerification {
                ok: false,
                base_dir: Some(base.display().to_string()),
                checked_files: manifest.files.len(),
                error: Some(error),
            };
        }

        return ModelAssetVerification {
            ok: true,
            base_dir: Some(base.display().to_string()),
            checked_files: manifest.files.len(),
            error: None,
        };
    }

    ModelAssetVerification {
        ok: false,
        base_dir: None,
        checked_files: 0,
        error: Some("face_model_manifest_missing".to_string()),
    }
}

/// Validate a decoded PNG image to defend against blank/dark/uniform captures.
///
/// Uses Welford's online algorithm for a single-pass mean/variance over luma,
/// plus a dark-pixel ratio check.  Thresholds are conservative enough not to
/// reject a real face under poor lighting, but will reject a black canvas, a
/// covered camera, or any near-uniform image that cannot contain a face.
fn validate_face_image_bytes(bytes: &[u8]) -> (bool, Option<String>) {
    if bytes.len() > MAX_FACE_IMAGE_BYTES {
        return (false, Some("image_too_large".to_string()));
    }

    let img = match image::load_from_memory(bytes) {
        Ok(img) => img,
        Err(_) => return (false, Some("corrupt_image".to_string())),
    };

    let rgb = img.to_rgb8();
    let (w, h) = rgb.dimensions();
    if (w as u64) * (h as u64) > MAX_FACE_IMAGE_PIXELS {
        return (false, Some("image_dimensions_too_large".to_string()));
    }

    // Must be at least the size of our capture canvas (320x240), with margin.
    if w < 160 || h < 120 {
        return (false, Some("image_too_small".to_string()));
    }

    let total_pixels = (w as usize) * (h as usize);
    let total = total_pixels as f64;
    let mut lumas = Vec::with_capacity(total_pixels);
    let mut dark_count: u64 = 0;
    let mut clipped_count: u64 = 0;
    let center_x1 = w / 4;
    let center_x2 = (w * 3) / 4;
    let center_y1 = h / 5;
    let center_y2 = (h * 4) / 5;

    let mut mean: f64 = 0.0;
    let mut m2: f64 = 0.0;
    let mut n: f64 = 0.0;
    let mut center_mean: f64 = 0.0;
    let mut center_m2: f64 = 0.0;
    let mut center_n: f64 = 0.0;

    for (x, y, p) in rgb.enumerate_pixels() {
        let luma = 0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64;
        lumas.push(luma as f32);

        n += 1.0;
        let delta = luma - mean;
        mean += delta / n;
        m2 += delta * (luma - mean);

        if x >= center_x1 && x <= center_x2 && y >= center_y1 && y <= center_y2 {
            center_n += 1.0;
            let center_delta = luma - center_mean;
            center_mean += center_delta / center_n;
            center_m2 += center_delta * (luma - center_mean);
        }

        if luma < 20.0 {
            dark_count += 1;
        }
        if luma > 245.0 {
            clipped_count += 1;
        }
    }

    if (dark_count as f64) / total > 0.85 {
        return (false, Some("image_too_dark".to_string()));
    }
    if (clipped_count as f64) / total > 0.85 {
        return (false, Some("image_overexposed".to_string()));
    }

    let std_dev = if n > 1.0 { (m2 / n).sqrt() } else { 0.0 };
    if std_dev < 15.0 {
        return (false, Some("blank_or_uniform_image".to_string()));
    }

    let center_std_dev = if center_n > 1.0 {
        (center_m2 / center_n).sqrt()
    } else {
        0.0
    };
    if center_std_dev < 10.0 {
        return (false, Some("center_region_uniform".to_string()));
    }

    let idx = |x: u32, y: u32| -> usize { (y as usize) * (w as usize) + (x as usize) };
    let mut edge_count: u64 = 0;
    let mut center_edge_count: u64 = 0;
    let mut center_pixels: u64 = 0;
    for y in 0..h.saturating_sub(1) {
        for x in 0..w.saturating_sub(1) {
            let current = lumas[idx(x, y)] as f64;
            let dx = (current - lumas[idx(x + 1, y)] as f64).abs();
            let dy = (current - lumas[idx(x, y + 1)] as f64).abs();
            let edge_like = dx + dy > 35.0;
            if edge_like {
                edge_count += 1;
            }
            if x >= center_x1 && x <= center_x2 && y >= center_y1 && y <= center_y2 {
                center_pixels += 1;
                if edge_like {
                    center_edge_count += 1;
                }
            }
        }
    }

    let edge_density = (edge_count as f64) / total;
    let center_edge_density = if center_pixels > 0 {
        (center_edge_count as f64) / (center_pixels as f64)
    } else {
        0.0
    };

    // A valid calibration capture should contain a structured subject in the
    // center. This is intentionally image-statistical, not skin-tone based.
    if edge_density < 0.004 || center_edge_density < 0.008 {
        return (false, Some("no_structured_face_region".to_string()));
    }

    (true, None)
}

/// Save a base64-encoded face image to the faces directory.
///
/// Validates the image content before writing: rejects corrupt, blank,
/// near-uniform, or predominantly dark images so the frontend cannot advance
/// the stage without a real face present in the capture.
#[tauri::command]
async fn save_face_image(
    app: tauri::AppHandle,
    image_data: String,
    index: u8,
) -> Result<FaceSaveResult, String> {
    let b64 = image_data.split(',').nth(1).unwrap_or(image_data.as_str());
    let bytes = base64::prelude::BASE64_STANDARD.decode(b64).map_err(|e| {
        record_violation(
            Some(&app),
            "face_capture_rejected",
            &format!("base64_decode_failed: {e}"),
        );
        e.to_string()
    })?;

    let (face_verified, rejection_reason) = validate_face_image_bytes(&bytes);
    if !face_verified {
        let reason = rejection_reason
            .clone()
            .unwrap_or_else(|| "invalid_capture".to_string());
        record_proctoring_event(
            Some(&app),
            "face_capture_rejected",
            &reason,
            serde_json::json!({ "index": index, "reason": reason.clone() }),
        );
        return Err(reason);
    }

    let dir = face_capture_dir();

    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = format!("{}/face_{}.png", dir, index);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    record_proctoring_event(
        Some(&app),
        "face_capture_saved",
        "backend_face_validation_passed",
        serde_json::json!({ "index": index, "path": path.clone() }),
    );

    Ok(FaceSaveResult {
        path,
        face_verified,
        rejection_reason,
    })
}

// ── App entry point ───────────────────────────────────────────────────────────

// Concurrent normal/signal exits wait for the same completed cleanup.
static SHUTDOWN: shutdown::Coordinator = shutdown::Coordinator::new();
// Prevent setup from creating a recorder after shutdown observed it absent.
static EVENT_LIFECYCLE: Mutex<bool> = Mutex::new(false);

/// Only Windows tells a program that the session is ending while its cleanup
/// runs; elsewhere the signal worker has the time it needs.
fn exit_reason() -> shutdown::Reason {
    #[cfg(target_os = "windows")]
    if platform_rs::windows::session_is_ending() {
        return shutdown::Reason::SessionEnding;
    }
    shutdown::Reason::AppExit
}

fn finish_shutdown() {
    linux_voice::shutdown();
    SHUTDOWN.run(|| {
        let reason = exit_reason();
        let plan = shutdown::Plan::for_reason(reason);
        let mut shutting_down = EVENT_LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
        *shutting_down = true;
        // Restore input and stop native producers before waiting on the disk.
        // Receiver closure handles callbacks already in flight.
        #[cfg(target_os = "windows")]
        platform_rs::windows::close_desktop_on_exit();
        #[cfg(not(target_os = "windows"))]
        platform_dispatch!(unlock_desktop(), else ());
        if let Some(Ok(recorder)) = EVENT_RECORDER.get() {
            if let Err(error) = recorder.drain_on_exit(plan.event_drain) {
                note_event_error("drain event recorder at exit", error);
            }
        }
        // Even a failed/timed-out drain must restore network access.
        #[cfg(target_os = "linux")]
        let _ = LINUX_NETWORK.close(platform_rs::linux::disable_network_lockdown);
        // Removing and checking the rules runs several programs. A session that
        // is ending has no time for them unless rules may really exist, and
        // the next start removes any rule that outlives this one.
        #[cfg(target_os = "windows")]
        if reason == shutdown::Reason::AppExit || windows_firewall::recovery_needed(WANTS_FIREWALL)
        {
            let _ = platform_rs::windows::close_network_lockdown_on_exit();
        }
        #[cfg(target_os = "macos")]
        let _ = platform_dispatch!(disable_network_lockdown(), else Ok(()));
        // Network restored: send what is spooled (bounded), drains included.
        flush_spool_on_exit(EVENT_STORE.get(), plan.spool_upload);
        updates::finish();
    });
}

/// Why the exam window must not be created on this computer, for the candidate
/// to read. Ask after `build`, which points a supervised package at its own
/// WebView2, and before `run`, which creates the window.
#[cfg(target_os = "windows")]
fn webview_refusal() -> Option<String> {
    // `run` would panic out of sight if the runtime could not start.
    if let Err(error) = tauri::webview_version() {
        return Some(format!(
            "AMS Access could not start because Microsoft Edge WebView2 Runtime is missing or damaged ({error}).\n\nInstall AMS Access again, or install the WebView2 Runtime from Microsoft, then open AMS Access."
        ));
    }
    // Checked here and not in the page's environment check: a debugger
    // controls the page, so the page cannot be the one to report it. Debug
    // builds have developer tools anyway.
    if cfg!(debug_assertions) {
        return None;
    }
    platform_rs::windows::debugging_policy().map(|place| {
        format!(
            "AMS Access did not start because a Windows setting lets other programs control the exam page.\n\nRemove this registry value, or ask the person who manages this computer to do it, then open AMS Access:\n{place}"
        )
    })
}

/// WebKit's own right-click menu offers Writing Tools (Proofread, Rewrite),
/// Look Up, Translate, Search with Google, Share and Services: AI help, a
/// browser and other apps one click away from the exam. Only the native menu
/// is suppressed; in-page menus still receive the event.
#[cfg(target_os = "macos")]
const BLOCK_NATIVE_CONTEXT_MENU: &str =
    "document.addEventListener('contextmenu', (event) => event.preventDefault(), true);";

/// The exam window's WebKit configuration, with Apple Intelligence Writing
/// Tools off. That also removes the floating Writing Tools button on selected
/// text, which no page script can reach. Restoring the system opt-in (see
/// `disable_apple_intelligence`) does not touch this: it is ours alone.
#[cfg(target_os = "macos")]
fn macos_webview_configuration(
) -> Result<objc2::rc::Retained<objc2_web_kit::WKWebViewConfiguration>, std::io::Error> {
    use objc2::{msg_send, sel, MainThreadMarker};
    // NSWritingToolsBehaviorNone.
    const WRITING_TOOLS_NONE: isize = -1;
    let mtm = MainThreadMarker::new()
        .ok_or_else(|| std::io::Error::other("Window setup is off the main thread"))?;
    let config = unsafe { objc2_web_kit::WKWebViewConfiguration::new(mtm) };
    // macOS 15 and later; earlier releases have no Writing Tools to turn off.
    let supported: bool =
        unsafe { msg_send![&*config, respondsToSelector: sel!(setWritingToolsBehavior:)] };
    if supported {
        let _: () = unsafe { msg_send![&*config, setWritingToolsBehavior: WRITING_TOOLS_NONE] };
    }
    Ok(config)
}

/// Keep page content from opening a fullscreen Space of its own, which would
/// sit outside the exam window and its lockdown. wry enables page fullscreen
/// on every web view after reading our configuration, so this has to run once
/// the web view exists; the preferences object is the one the view uses.
#[cfg(target_os = "macos")]
fn disable_page_fullscreen(preferences: &objc2_web_kit::WKPreferences) {
    use objc2::{msg_send, sel};
    // Public since macOS 12.3.
    let public: bool =
        unsafe { msg_send![preferences, respondsToSelector: sel!(setElementFullscreenEnabled:)] };
    if public {
        unsafe { preferences.setElementFullscreenEnabled(false) };
    } else {
        // macOS 12.0 to 12.2: the accessor behind the `fullScreenEnabled` key
        // that wry sets there.
        let _: () = unsafe { msg_send![preferences, _setFullScreenEnabled: false] };
    }
}

/// The helper processes that share this binary: the macOS lockdown watchdog
/// (restores the desktop if the app dies) and login-time restore.
/// Returns the exit code when this process is one of them; `None` means start
/// the app normally.
pub fn run_helper_mode() -> Option<i32> {
    #[cfg(target_os = "macos")]
    return platform_rs::macos::helper_mode_from_args();
    #[cfg(not(target_os = "macos"))]
    None
}

#[cfg(target_os = "linux")]
fn show_linux_startup_error(error: &str) {
    show_linux_message(&format!(
        "{error}\n\nIf AMS Access is already open, use that window or close it before retrying. Otherwise, check that your local state folder is writable and supports file locking."
    ));
}

/// Returns once the person has closed it. False when nothing can be shown.
#[cfg(target_os = "linux")]
fn show_linux_message(text: &str) -> bool {
    use gtk::prelude::*;
    // GTK is already a runtime requirement of the Linux webview. A native
    // dialog works before Tauri startup without acquiring desktop ownership or
    // running restoration that could affect the first instance.
    if let Err(init_error) = gtk::init() {
        eprintln!("Cannot display startup error: {init_error}");
        return false;
    }
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Error,
        gtk::ButtonsType::Close,
        "AMS Access could not start",
    );
    dialog.set_title("AMS Access");
    dialog.set_secondary_text(Some(text));
    dialog.run();
    dialog.close();
    true
}

pub fn run() {
    #[cfg(not(feature = "webdriver"))]
    webview_automation::refuse();
    // May start the app again, so before anything is opened or changed.
    #[cfg(all(target_os = "linux", not(feature = "webdriver")))]
    linux_library_loading::refuse();
    // Even the startup error below starts GTK.
    #[cfg(target_os = "linux")]
    {
        linux_display_backend::select();
        linux_display_backend::allow_x11_threads();
        linux_display_backend::require_x11();
        linux_media_scan::share_one_helper();
    }
    // Hold ownership before any startup or shutdown recovery. A second GUI
    // must never undo a first instance's live desktop/firewall protections.
    #[cfg(target_os = "linux")]
    let _linux_instance = match platform_rs::linux::instance::acquire(relaunch_wait()) {
        Ok(owner) => owner,
        Err(error) => {
            eprintln!("AMS Access cannot acquire desktop ownership: {error}");
            show_linux_startup_error(&error);
            return;
        }
    };
    // On macOS a second launch brings the first forward and exits without
    // touching its lockdown.
    #[cfg(target_os = "macos")]
    let _macos_instance = match platform_rs::macos::instance::acquire() {
        Ok(owner) => owner,
        Err(platform_rs::macos::instance::Refused::Running(pid)) => {
            eprintln!("AMS Access is already running; leaving it in charge");
            if let Some(pid) = pid {
                platform_rs::macos::activate_process(pid);
            }
            return;
        }
        Err(platform_rs::macos::instance::Refused::Failed(error)) => {
            eprintln!("AMS Access cannot acquire instance ownership: {error}");
            platform_rs::macos::show_startup_message(
                "AMS Access could not start",
                &format!("{error}\n\nIf AMS Access is already open, use that window. Otherwise, check that your Library/Application Support folder is writable."),
            );
            return;
        }
    };
    // The network helper pins this executable's path, so a copy on the disk
    // image or under App Translocation must be moved before setup can work.
    // Stop before recovery: this copy cannot reach the helper anyway.
    #[cfg(target_os = "macos")]
    if std::env::current_exe().is_ok_and(|exe| platform_rs::macos::unstable_bundle_path(&exe)) {
        platform_rs::macos::show_startup_message(
            "Move AMS Access to Applications",
            "AMS Access is running from its disk image or from a temporary copy macOS made, so it cannot set up exam protection.\n\nIn Finder, drag AMS Access into the Applications folder, eject the AMS Access disk image, then open AMS Access from Applications.",
        );
        return;
    }
    // F5: harden the DLL search path before anything else loads a library, so a
    // malicious DLL planted in the launch directory or %CWD% can never be
    // preferred over the system copy (DLL preloading / search-order hijack).
    #[cfg(target_os = "windows")]
    platform_rs::windows::harden_dll_search_path();

    // Before anything asks for elevation or opens a window: an uninstaller
    // waits for this.
    #[cfg(target_os = "windows")]
    if std::env::args().any(|arg| arg == platform_rs::windows::RESTORE_MARKER) {
        std::process::exit(platform_rs::windows::restore_before_removal());
    }

    // The GUI must run inside the user's desktop session for WebKit camera,
    // microphone, DBus, and portal permissions to work correctly. Network
    // lockdown still requires elevated privileges and will report failure from
    // its command path if the process cannot modify firewall rules.
    #[cfg(unix)]
    {
        // install_signal_handler invokes this callback on its named worker;
        // the raw handler itself only stores an atomic notification flag.
        shutdown::install_signal_handler(|| {
            finish_shutdown();
            std::process::exit(0);
        })
        .expect("cannot install orderly signal shutdown");

        let uid_out = std::process::Command::new("id").arg("-u").output();
        if let Ok(out) = uid_out {
            let uid = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if uid != "0" {
                eprintln!(
                    "AMS Access is running without root; camera permissions should work, \
                     but network lockdown may require elevated privileges."
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        platform_rs::linux::recover_keyboard_if_crashed();
        // After the recovery, which may have switched it on already.
        linux_touchpad::offer_to_switch_on();
        // Startup precedes the webview/login and owns the sole GUI instance.
        // Reuse the durable session token; never blindly flush a shared chain.
        // Keep failed recovery visible and retain its capability for retry.
        LINUX_NETWORK.invalidate();
        if let Err(error) = LINUX_NETWORK.restore(platform_rs::linux::disable_network_lockdown) {
            eprintln!("Linux startup firewall recovery incomplete: {error}");
        }
    }

    // Auto-elevate on Windows: full exam lockdown (firewall, registry, taskkill)
    // requires Administrator. Rather than make the candidate discover the Resolve
    // flow, raise the standard one-click UAC prompt up front, before any window
    // exists, so there's no flash of an unelevated UI. Runs at most once per
    // launch chain:
    //   • already elevated            → nothing to do.
    //   • a relaunched instance       → carries the marker arg, so we never
    //                                    prompt again; a declined/failed
    //                                    elevation therefore can't loop.
    //   • otherwise                   → prompt. On approval the elevated instance
    //                                    takes over and this one exits; on
    //                                    decline we continue unelevated and let
    //                                    the readiness check surface
    //                                    "Administrator required" with its
    //                                    Relaunch-as-Administrator action.
    #[cfg(target_os = "windows")]
    {
        let relaunched = std::env::args().any(|a| a == platform_rs::windows::RELAUNCH_MARKER);
        // A packaged (MSIX/Store) build is never elevated and never can be, so
        // prompting would be a UAC dialog that cannot succeed, and a `runas`
        // relaunch of a packaged exe either fails or starts a second instance
        // outside the package, which is worse than not trying.
        let packaged = platform_rs::windows::is_packaged();
        // And a build with no firewall has nothing to elevate *for*. Without
        // this the default build would prompt on every launch while the
        // manifest says asInvoker, the worst of both, since the prompt would
        // buy nothing.
        if WANTS_FIREWALL && !packaged && !relaunched && !platform_rs::windows::is_elevated() {
            match platform_rs::windows::relaunch_as_admin() {
                Ok(()) => std::process::exit(0),
                Err(e) => eprintln!(
                    "auto-elevation skipped ({e}); continuing unelevated, readiness \
                     will offer Relaunch as Administrator"
                ),
            }
        }
    }

    // Elevation must finish before acquiring ownership. A relaunched child
    // waits for the old process to finish cleanup and release its kernel mutex.
    #[cfg(target_os = "windows")]
    let _windows_instance = {
        let wait = if std::env::args().any(|arg| arg == platform_rs::windows::RELAUNCH_MARKER) {
            Duration::from_secs(30)
        } else {
            relaunch_wait()
        };
        match platform_rs::windows::instance::acquire(wait) {
            Ok(owner) => owner,
            Err(error) => {
                eprintln!("AMS Access: {error}");
                platform_rs::windows::instance::show_startup_error(&error);
                return;
            }
        }
    };
    #[cfg(target_os = "windows")]
    {
        if let Err(error) = platform_rs::windows::recover_registry_if_crashed() {
            eprintln!("Windows startup registry recovery incomplete: {error}");
        }
        // Finish stale-rule cleanup before entry can create new rules. A
        // detached cleanup could otherwise remove this instance's own lockdown.
        let network_recovery = platform_rs::windows::disable_network_lockdown();
        windows_firewall::note_startup_cleanup(&network_recovery);
        if let Err(error) = network_recovery {
            eprintln!("Windows startup firewall recovery incomplete: {error}");
        }
    }

    #[cfg(target_os = "macos")]
    {
        platform_rs::macos::prepare_app();
        platform_rs::macos::recover_lockdown_if_crashed();
        // pfctl rules survive crashes BY DESIGN (a crash must not restore
        // internet mid-exam), but at process start no exam can be active, so
        // any still-active rules are leftovers from a crashed session. Flush
        // in the background so a candidate is never stranded offline with no
        // UI explaining why. No-op when the helper isn't installed/running.
        std::thread::spawn(|| {
            let _ = platform_rs::macos::disable_network_lockdown();
        });
    }

    let mut context = tauri::generate_context!();
    updates::configure(context.config_mut());
    let app = updates::register(tauri::Builder::default(), context.config())
        // Nothing here reads raw keyboard and mouse events, and the keyboard hook on
        // Windows needs them off: `lock.keyboard` in the system tests checks it.
        .device_event_filter(tauri::DeviceEventFilter::Always)
        // Plugin navigation hooks apply to config-created windows as well as
        // windows built in setup. Keep every top-level navigation on the app
        // origin so content references cannot replace the exam shell.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("reference-navigation")
                .on_navigation(|webview, url| {
                    reference_navigation::is_allowed_app_navigation(
                        url,
                        webview.app_handle().config().build.dev_url.as_ref(),
                    )
                })
                .on_page_load(|webview, payload| {
                    if webview.label() == "main"
                        && payload.event() == tauri::webview::PageLoadEvent::Started
                    {
                        linux_voice::suspend();
                        updates::page_load_started();
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            linux_voice::linux_voice_probe,
            linux_voice::linux_voice_start,
            linux_voice::linux_voice_call,
            linux_voice::linux_voice_stop,
            cppref::read_cppref_asset,
            boost_reference::boost_reference_status,
            boost_reference::boost_reference_local_status,
            boost_reference::install_boost_reference,
            boost_reference::cancel_boost_reference_download,
            boost_reference::delete_boost_reference,
            boost_reference::read_boost_reference_asset,
            collect_device_state,
            evaluate_session_readiness,
            start_secure_session,
            scan_processes,
            get_screen_hint,
            exam_watch::note_programs_still_open,
            exam_watch::get_check_coverage,
            exam_watch::ask_program_to_close,
            open_external_url,
            enable_keyboard_intercept,
            disable_keyboard_intercept,
            lock_desktop,
            unlock_desktop,
            is_lockdown_engaged,
            get_violation_log,
            get_event_persistence_status,
            get_proctoring_log,
            log_violation,
            log_proctoring_event,
            count_monitors,
            check_network_stability,
            get_full_telemetry,
            get_platform,
            quit_macos_when_idle,
            request_macos_microphone_permission,
            get_security_environment,
            save_face_image,
            verify_face_model_assets,
            enable_network_lockdown,
            disable_network_lockdown,
            check_accessibility_permission,
            open_accessibility_settings,
            is_process_elevated,
            relaunch_as_admin,
            relaunch_app,
            get_network_path_warnings,
            get_firewall_warning,
            open_privacy_settings,
            check_screen_sharing,
            get_screen_capture_permitted_apps,
            detect_active_screen_share,
            network_helper_running,
            network_helper_outdated,
            network_login_page,
            install_network_helper,
            apply_capture_protection,
            get_windows_capture_protection_status,
            get_windows_hook_diagnostics,
            set_escape_blocked,
            get_top_safe_inset,
            get_battery_status,
            configure_event_stream,
            flush_event_stream,
            claim_for_webview,
            end_proctoring_watchers,
            stop_event_recording,
            get_lockdown_restore_status,
            retry_lockdown_restore,
            discard_keyboard_recovery,
            updates::update_status,
            updates::update_check,
            updates::update_download,
            updates::update_cancel,
            updates::update_install,
            updates::set_setup_open,
        ])
        .setup(|app| {
            let shutting_down = EVENT_LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
            if *shutting_down {
                return Err(std::io::Error::other("Application is shutting down").into());
            }
            // Establish AppData before any callback can choose a fallback.
            local_event_store(Some(app.handle()));
            event_recorder().map_err(std::io::Error::other)?;
            drop(shutting_down);
            // Anything left in the face-capture directory belongs to a run
            // that did not shut down cleanly, a crash, a kill, a power cut.
            // Teardown cannot clear those, so startup does. See
            // purge_face_captures.
            purge_face_captures();

            // Organizer event stream: tail the violation/proctoring spool and
            // upload once the frontend arms it with a session id.
            spawn_event_sync_task(app.handle().clone());
            updates::start(app.handle());

            // tauri.macos.conf.json declares the window with `create: false`:
            // Writing Tools can only be switched off in the WebKit
            // configuration, which must exist before the webview does.
            #[cfg(target_os = "macos")]
            {
                let config = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|window| window.label == "main")
                    .cloned()
                    .ok_or_else(|| std::io::Error::other("Main window configuration missing"))?;
                let web_configuration = macos_webview_configuration()?;
                let web_preferences = unsafe { web_configuration.preferences() };
                let window = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                    .with_webview_configuration(web_configuration)
                    .initialization_script(BLOCK_NATIVE_CONTEXT_MENU)
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .build()?;
                disable_page_fullscreen(&web_preferences);
                platform_rs::macos::follow_display_changes(window.ns_window()? as usize);
            }

            #[cfg(target_os = "linux")]
            {
                use tauri::Manager;
                if let Some(win) = app.get_webview_window("main") {
                    #[cfg(debug_assertions)]
                    let dev_url = app.config().build.dev_url.clone();
                    #[cfg(not(debug_assertions))]
                    let dev_url: Option<tauri::Url> = None;
                    win.with_webview(move |wv| {
                        use gtk::glib::object::{Cast, ObjectExt};
                        use webkit2gtk::{
                            PermissionRequestExt, UserMediaPermissionRequestExt, WebViewExt,
                        };
                        if let Some(settings) = wv.inner().settings() {
                            // WebKitGTK 2.38 added this opt-in (default: false).
                            // Discover the GObject property at runtime instead of
                            // linking its newer setter, preserving our 2.22 ABI.
                            // Enabling WebRTC also enables media-stream support;
                            // device access still goes through the handler below.
                            if settings.find_property("enable-webrtc").is_some() {
                                settings.set_property("enable-webrtc", true);
                            }
                        }
                        linux_screen_edges::keep_usable(&wv.inner());
                        linux_touchpad::keep_page_size(&wv.inner());
                        #[cfg(not(feature = "webdriver"))]
                        linux_library_loading::switch_off_inspector_keys();
                        // This webview hosts only the app. Navigation and CSP provide
                        // the frame boundary: WebKitGTK 2.22 does not expose a
                        // permission request's originating frame/security origin.
                        wv.inner().connect_create(|_, _| None);
                        wv.inner().connect_permission_request(move |view, req| {
                            let media_devices = req
                                .downcast_ref::<webkit2gtk::UserMediaPermissionRequest>()
                                .map(|media| {
                                    (media.is_for_audio_device(), media.is_for_video_device())
                                });
                            if linux_media_permission::should_allow(
                                req.type_().name(),
                                media_devices,
                                view.uri().as_deref(),
                                dev_url.as_ref(),
                            ) {
                                req.allow();
                            } else {
                                req.deny();
                            }
                            true
                        });
                    })
                    .expect("with_webview failed, camera/mic permission handler not registered");
                }
            }
            // Grant media only to the bundled Windows origin (or the configured
            // development origin in debug builds), preserving OS privacy checks.
            #[cfg(target_os = "windows")]
            {
                use tauri::Manager;
                let win = app.get_webview_window("main").ok_or_else(|| {
                    std::io::Error::other("Main window missing for Windows media permission policy")
                })?;
                #[cfg(debug_assertions)]
                let dev_url = app.config().build.dev_url.clone();
                #[cfg(not(debug_assertions))]
                let dev_url: Option<tauri::Url> = None;
                let (registration_tx, registration_rx) = std::sync::mpsc::sync_channel(1);
                win.with_webview(move |wv| unsafe {
                    let result = (|| -> Result<(), String> {
                        use webview2_com::Microsoft::Web::WebView2::Win32::{
                            COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
                            COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                            COREWEBVIEW2_PERMISSION_STATE_DENY,
                        };
                        use webview2_com::{CoTaskMemPWSTR, PermissionRequestedEventHandler};
                        use windows_core::PWSTR;

                        let core = wv.controller().CoreWebView2().map_err(|error| {
                            format!("Cannot access WebView2 permission policy: {error}")
                        })?;
                        let handler = PermissionRequestedEventHandler::create(Box::new(
                            move |_core, args| {
                                if let Some(args) = args {
                                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                                    args.PermissionKind(&mut kind)?;
                                    if kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA
                                        || kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                                    {
                                        // Deny before reading the requesting frame's URI, so
                                        // retrieval/decoding failure cannot leave a default grant.
                                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                                        let mut uri = PWSTR::null();
                                        let result = args.Uri(&mut uri);
                                        // Own even an allocation returned alongside an HRESULT
                                        // failure; Drop releases it with CoTaskMemFree.
                                        let _allocation = CoTaskMemPWSTR::from(uri);
                                        if result.is_err() || uri.is_null() {
                                            return Ok(());
                                        }
                                        let Ok(uri) = uri.to_string() else {
                                            return Ok(());
                                        };
                                        if windows_media_origin::is_allowed_media_origin(
                                            &uri,
                                            dev_url.as_ref(),
                                        ) {
                                            args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                                        }
                                    }
                                }
                                Ok(())
                            },
                        ));
                        let mut token = 0i64;
                        core.add_PermissionRequested(&handler, &mut token)
                            .map_err(|error| {
                                format!("Cannot register WebView2 media permission policy: {error}")
                            })?;
                        let mut browser = 0;
                        if core.BrowserProcessId(&mut browser).is_ok() {
                            platform_rs::windows::set_exam_browser(browser);
                        }
                        // Nobody is kept out if this part fails.
                        let running = || LOCKDOWN_ENGAGED.load(Ordering::SeqCst);
                        if let Err(error) = windows_webview::limit(&core, running) {
                            eprintln!(
                                "AMS Access: WebView2 menu and downloads not limited: {error}"
                            );
                        }
                        Ok(())
                    })();
                    let _ = registration_tx.send(result);
                })?;
                // Setup runs on Tauri's UI thread, where with_webview executes
                // immediately. A missing callback result is a failed policy gate.
                registration_rx
                    .try_recv()
                    .map_err(|error| {
                        std::io::Error::other(format!(
                            "WebView2 media permission policy did not register: {error}"
                        ))
                    })?
                    .map_err(std::io::Error::other)?;
            }
            // On macOS, WKWebView's getUserMedia() does NOT trigger the macOS TCC
            // permission dialog on its own, only a native AVCaptureDevice.requestAccess
            // call does. Fire it here so the system dialog appears on first launch
            // and the app is registered in System Settings → Privacy → Camera.
            // Optional microphone permission is requested at its onboarding stage.
            #[cfg(target_os = "macos")]
            {
                platform_rs::macos::request_av_permissions();

                // Sink for security events raised from background lockdown
                // threads (Accessibility revoked mid-exam, screen sharing
                // detected, tap re-enabled). Persists once, to the
                // proctoring log, and notifies the webview so the frontend
                // can react live if it subscribes to "lockdown-event".
                use tauri::Emitter;
                let handle = app.handle().clone();
                platform_rs::macos::set_lockdown_event_callback(move |kind, detail| {
                    record_watcher_event(
                        Some(&handle),
                        kind,
                        detail,
                        serde_json::json!({ "source": "platform_lockdown" }),
                    );
                    let _ = handle.emit(
                        "lockdown-event",
                        serde_json::json!({ "kind": kind, "detail": detail }),
                    );
                });

                // Notices are proctoring-only: a log-only display change, the
                // tap being re-enabled, restore progress. They are recorded
                // and shown, but they are not violations.
                let handle = app.handle().clone();
                platform_rs::macos::set_lockdown_notice_callback(move |kind, detail| {
                    record_watcher_event(
                        Some(&handle),
                        kind,
                        detail,
                        serde_json::json!({ "source": "platform_lockdown" }),
                    );
                    let _ = handle.emit(
                        "lockdown-event",
                        serde_json::json!({ "kind": kind, "detail": detail }),
                    );
                    if kind.starts_with("lockdown_restore") {
                        let _ = handle.emit("lockdown-restore-status", lockdown_restore_status());
                    }
                });

                // For staff only: the page is not told and shows nothing.
                let handle = app.handle().clone();
                platform_rs::macos::set_lockdown_record_callback(move |kind, detail, evidence| {
                    record_watcher_event(Some(&handle), kind, detail, evidence);
                });

                let handle = app.handle().clone();
                platform_rs::macos::set_look_callback(move |look, other_account| {
                    exam_watch::look(Some(&handle), look, other_account)
                });

                // Sleep during an exam (lid closed, power key, Apple menu) is a
                // violation; the wake after it is a notice with the time
                // asleep, which the contest shows. Called on the main thread
                // while the system waits to sleep: the network is about to go,
                // so hold sleep briefly until the record is on disk, and the
                // event stream uploads it after wake.
                let handle = app.handle().clone();
                platform_rs::macos::set_power_event_callback(move |kind, detail, payload| {
                    let sleeping = kind == "system_sleep";
                    let mut proctoring = payload.clone();
                    proctoring["source"] = serde_json::json!("platform_power");
                    record_watcher_event(Some(&handle), kind, detail, proctoring);
                    let _ = handle.emit(
                        "lockdown-event",
                        serde_json::json!({ "kind": kind, "detail": detail, "payload": payload }),
                    );
                    if sleeping {
                        if let Some(Ok(recorder)) = EVENT_RECORDER.get() {
                            let deadline = Instant::now() + Duration::from_secs(2);
                            while recorder.pending() > 0 && Instant::now() < deadline {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                        }
                    }
                });
                platform_rs::macos::install_power_observers();
            }
            // Linux: sink for native lockdown events (the X11 focus-loss
            // watchdog). Mirrors the macOS registration, persist to the
            // proctoring log (once) and notify the webview.
            #[cfg(target_os = "linux")]
            {
                use tauri::Emitter;
                let handle = app.handle().clone();
                platform_rs::linux::set_lockdown_event_callback(move |kind, detail| {
                    record_watcher_event(
                        Some(&handle),
                        kind,
                        detail,
                        serde_json::json!({ "source": "platform_lockdown" }),
                    );
                    let _ = handle.emit(
                        "lockdown-event",
                        serde_json::json!({ "kind": kind, "detail": detail }),
                    );
                });

                // For staff only: the page is not told and shows nothing.
                let handle = app.handle().clone();
                platform_rs::linux::set_lockdown_record_callback(move |kind, detail, evidence| {
                    record_watcher_event(Some(&handle), kind, detail, evidence);
                });
                let handle = app.handle().clone();
                platform_rs::linux::set_look_callback(move |look, other_account| {
                    exam_watch::look(Some(&handle), look, other_account)
                });
                platform_rs::linux::set_closed_program_callback(exam_watch::closed_by_app);
            }
            let _ = app;
            Ok(())
        })
        .on_window_event(|win, event| {
            #[cfg(target_os = "macos")]
            if matches!(
                event,
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
            ) {
                platform_rs::macos::main_window_moved();
            }
            if let tauri::WindowEvent::Destroyed = event {
                if win.label() == "main" {
                    linux_voice::shutdown();
                    #[cfg(target_os = "macos")]
                    platform_rs::macos::follow_display_changes(0);
                }
                // Preserve destruction-time recovery even if Exit is delayed,
                // but never overlap platform teardown with the signal worker.
                let shutting_down = EVENT_LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
                if *shutting_down {
                    return;
                }
                #[cfg(target_os = "linux")]
                {
                    // unlock_desktop covers keyboard intercept, the kill-shield /
                    // workspace-watchdog threads (via SHIELD_ACTIVE=false), and the
                    // disabled touchpad, not just the keyboard.
                    platform_rs::linux::unlock_desktop();
                    // Firewall rules must be cleared even on crash, intentional persistence
                    let _ = LINUX_NETWORK.close(platform_rs::linux::disable_network_lockdown);
                }
                #[cfg(target_os = "windows")]
                {
                    // unlock_desktop covers keyboard, sleep prevention, registry, shield, game bar
                    platform_rs::windows::close_desktop_on_exit();
                    // Firewall rules must be cleared even on crash, intentional persistence
                    let _ = platform_rs::windows::close_network_lockdown_on_exit();
                }
                #[cfg(target_os = "macos")]
                {
                    // unlock_desktop covers keyboard intercept, the persisted
                    // trackpad gesture prefs, and the caffeinate child, not
                    // just the event tap.
                    platform_rs::macos::unlock_desktop();
                    let _ = platform_rs::macos::disable_network_lockdown();
                }
            }
        })
        .build(context)
        .expect("error building AMS Access");

    #[cfg(target_os = "windows")]
    if let Some(refusal) = webview_refusal() {
        platform_rs::windows::instance::show_startup_message(&refusal);
        return;
    }

    app.run(|_app, event| {
        if let tauri::RunEvent::Exit = event {
            finish_shutdown();
            #[cfg(target_os = "linux")]
            linux_appimage_restart::run_if_requested(_app);
        }
    });
}

#[cfg(test)]
mod event_integration_tests {
    use super::*;
    #[test]
    fn upload_refusals_move_on_and_transient_failures_retry() {
        assert_eq!(upload_verdict(200), UploadVerdict::Delivered);
        assert_eq!(upload_verdict(202), UploadVerdict::Delivered);
        assert_eq!(upload_verdict(400), UploadVerdict::Refused(400));
        assert_eq!(upload_verdict(413), UploadVerdict::Refused(413));
        assert_eq!(upload_verdict(422), UploadVerdict::Refused(422));
        assert_eq!(upload_verdict(401), UploadVerdict::Unauthorized);
        for status in [408, 429, 500, 502, 503] {
            assert_eq!(upload_verdict(status), UploadVerdict::Retry);
        }
    }
    #[test]
    fn chains_are_session_bound_and_resume_without_unbound_gaps() {
        let mut chains = HashMap::new();
        let a = event_store::SessionBinding::new("https://exam.invalid", "a").unwrap();
        let b = event_store::SessionBinding::new("https://exam.invalid", "b").unwrap();
        let unbound = chain_link_for(&mut chains, None, 1, "focus", "", "");
        let first = chain_link_for(&mut chains, Some(a.clone()), 1, "focus", "", "");
        let other = chain_link_for(&mut chains, Some(b), 1, "focus", "", "");
        let resumed = chain_link_for(&mut chains, Some(a), 2, "camera", "", "payload-digest");
        assert_eq!(unbound.0, 0);
        assert_eq!(first.0, 0);
        assert_eq!(other.0, 0);
        assert_eq!(resumed.0, 1);
        assert_eq!(resumed.1, first.2);
        assert_ne!(first.1, other.1);
    }
    // Tests that arm or disarm the process-wide uploader take turns.
    static UPLOADER_GLOBALS: Mutex<()> = Mutex::new(());
    pub(crate) fn uploader_globals() -> std::sync::MutexGuard<'static, ()> {
        UPLOADER_GLOBALS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Ends a test that would hang. No test measures the computer against it.
    const PLENTY: Duration = Duration::from_secs(60);

    /// Holds the answers of an endpoint back until the test opens it, so that no
    /// test depends on how fast the computer is.
    #[derive(Clone)]
    struct Gate(Arc<tokio::sync::Semaphore>);
    impl Gate {
        fn closed() -> Self {
            Self(Arc::new(tokio::sync::Semaphore::new(0)))
        }
        fn open(&self) {
            self.0.close();
        }
        async fn opened(&self) {
            let _ = self.0.acquire().await;
        }
    }

    /// Waits until the endpoint has seen its first request.
    async fn first_request(requests: &AtomicU64) {
        tokio::time::timeout(PLENTY, async {
            while requests.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a request arrives");
    }

    /// A loopback `/events` endpoint that answers 202 at once.
    async fn events_endpoint() -> (String, Arc<AtomicU64>) {
        events_endpoint_answering(None, 202).await
    }
    /// One that answers only when the gate opens, like a network that hangs.
    async fn gated_events_endpoint() -> (String, Arc<AtomicU64>, Gate) {
        let gate = Gate::closed();
        let (url, requests) = events_endpoint_answering(Some(gate.clone()), 202).await;
        (url, requests, gate)
    }
    async fn events_endpoint_answering(
        gate: Option<Gate>,
        status: u16,
    ) -> (String, Arc<AtomicU64>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicU64::new(0));
        let seen = requests.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let (seen, gate) = (seen.clone(), gate.clone());
                tokio::spawn(async move {
                    let mut buffer = Vec::new();
                    let mut chunk = [0u8; 8192];
                    loop {
                        let Ok(read) = socket.read(&mut chunk).await else {
                            return;
                        };
                        if read == 0 {
                            return;
                        }
                        buffer.extend_from_slice(&chunk[..read]);
                        let text = String::from_utf8_lossy(&buffer).to_string();
                        let Some(end) = text.find("\r\n\r\n") else {
                            continue;
                        };
                        let length = text[..end]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|value| value.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if buffer.len() < end + 4 + length {
                            continue;
                        }
                        seen.fetch_add(1, Ordering::SeqCst);
                        if let Some(gate) = gate {
                            gate.opened().await;
                        }
                        let answer = format!(
                            "HTTP/1.1 {status} Fixture\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(answer.as_bytes()).await;
                        return;
                    }
                });
            }
        });
        (url, requests)
    }

    fn spooled_store(name: &str) -> &'static event_store::EventStore {
        let root = std::env::temp_dir().join(format!(
            "ams-flush-{name}-{}-{}",
            std::process::id(),
            gen_run_nonce()
        ));
        Box::leak(Box::new(event_store::EventStore::new(root, "test-run")))
    }
    fn arm(url: &str, session: &str) -> EventSyncConfig {
        configure_event_stream_now(
            url.into(),
            Some(session.into()),
            Some("token".into()),
            None,
            false,
        );
        event_sync_config().lock().unwrap().clone().unwrap()
    }
    fn spool(store: &event_store::EventStore, config: &EventSyncConfig, count: u64) {
        for seq in 0..count {
            store
                .append(
                    Some(&config.binding),
                    event_store::EventStream::Proctoring,
                    &serde_json::json!({"seq":seq,"kind":"focus_loss","detail":"alt-tab",
                        "ts":1,"payload":{}}),
                )
                .unwrap();
        }
    }

    #[test]
    fn flush_sends_the_whole_backlog_before_a_disarm() {
        let _globals = uploader_globals();
        tauri::async_runtime::block_on(async {
            let (url, requests) = events_endpoint().await;
            let store = spooled_store("sends");
            let config = arm(&url, "flush-sends");
            // More than one batch: the flush keeps going until nothing is left.
            spool(store, &config, EVENT_SYNC_MAX_BATCH as u64 + 5);
            let client = reqwest::Client::new();
            assert!(flush_event_backlog(&client, store, &config, PLENTY).await);
            assert_eq!(requests.load(Ordering::SeqCst), 2);
            assert!(store
                .next_batch(&config.binding, 200, event_store::MAX_BATCH_BYTES)
                .unwrap()
                .is_none());
        });
        configure_event_stream_now(String::new(), None, None, None, false);
    }

    #[test]
    fn a_flush_that_times_out_keeps_the_spool_and_the_disarm_keeps_delivering_it() {
        let _globals = uploader_globals();
        tauri::async_runtime::block_on(async {
            let (url, requests, gate) = gated_events_endpoint().await;
            let store = spooled_store("timeout");
            let config = arm(&url, "flush-timeout");
            spool(store, &config, 3);
            let client = reqwest::Client::new();
            let started = Instant::now();
            assert!(
                !flush_event_backlog(&client, store, &config, Duration::from_millis(300)).await
            );
            assert!(
                started.elapsed() < FLUSH_IN_FLIGHT_WINDOW,
                "the flush does not wait for its upload"
            );
            first_request(&requests).await;
            // Nothing acknowledged: all three are still spooled.
            let left = store
                .next_batch(&config.binding, 200, event_store::MAX_BATCH_BYTES)
                .unwrap()
                .unwrap();
            assert_eq!(left.events.len(), 3);
            // Leave: the disarm hands the backlog to the drain, which may
            // still acknowledge it; the session's own old lease may not.
            configure_event_stream_now(String::new(), None, None, None, false);
            let drain = drained(&config.binding).unwrap();
            assert_eq!(drain.binding, config.binding);
            assert_eq!(drain.token, "token");
            // The drain carries on with the session's own lease.
            assert!(Arc::ptr_eq(&drain.lease, &config.lease));
            assert!(acknowledge_current_event_batch(store, &drain, &left).unwrap());
            // Arming the same session again takes the backlog back.
            let again = arm(&url, "flush-timeout");
            assert!(drained(&config.binding).is_none());
            assert_eq!(again.binding, config.binding);
            assert_eq!(requests.load(Ordering::SeqCst), 1);
            gate.open();
        });
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    fn drained(binding: &event_store::SessionBinding) -> Option<EventSyncConfig> {
        EVENT_DRAINS
            .lock()
            .unwrap()
            .iter()
            .find(|drain| &drain.config.binding == binding)
            .map(|drain| drain.config.clone())
    }

    // Review round 2, item 3: A leaves with events spooled, then within ten
    // minutes another session is armed and disarmed on the same machine (A
    // opens practice, or B signs in and leaves). A's backlog keeps its drain.
    #[test]
    fn every_disarmed_session_keeps_its_own_drain() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let store = spooled_store("drains");
        let first = arm("https://exam.invalid", "drain-first");
        spool(store, &first, 3);
        configure_event_stream_now(String::new(), None, None, None, false);
        let second = arm("https://exam.invalid", "drain-second");
        configure_event_stream_now(String::new(), None, None, None, false);
        let first_drain = drained(&first.binding).expect("the first session's drain survives");
        assert!(drained(&second.binding).is_some());
        assert_eq!(EVENT_DRAINS.lock().unwrap().len(), 2);
        // Both may acknowledge their own session's backlog.
        let left = store
            .next_batch(&first.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(left.events.len(), 3);
        assert!(acknowledge_current_event_batch(store, &first_drain, &left).unwrap());
        // Arming the first session again takes only its own backlog back.
        arm("https://exam.invalid", "drain-first");
        assert!(drained(&first.binding).is_none());
        assert!(drained(&second.binding).is_some());
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // Review round 2, item 5b: the flush stops waiting at its limit, but a
    // batch the server already has is answered and acknowledged in the
    // background instead of being posted again by the drain.
    #[test]
    fn a_flush_cut_off_by_its_limit_does_not_send_the_same_batch_again() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        tauri::async_runtime::block_on(async {
            let (url, requests, gate) = gated_events_endpoint().await;
            let store = spooled_store("cut-off");
            let config = arm(&url, "cut-off");
            spool(store, &config, 3);
            // The client flush_event_stream and the exit flush really use.
            let client = event_upload_client().unwrap();
            let started = Instant::now();
            assert!(
                !flush_event_backlog(&client, store, &config, Duration::from_millis(200)).await
            );
            assert!(
                started.elapsed() < FLUSH_IN_FLIGHT_WINDOW,
                "the exit is not held"
            );
            first_request(&requests).await;
            // Leave: the backlog goes to the drain while the request is out.
            configure_event_stream_now(String::new(), None, None, None, false);
            // The drain waits for the in-flight batch, finds it acknowledged.
            let drain = async { while drain_backlog(&client, store).await {} };
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                gate.open();
            });
            tokio::time::timeout(PLENTY, drain)
                .await
                .expect("the drain ends");
            assert_eq!(
                requests.load(Ordering::SeqCst),
                1,
                "the batch is posted once"
            );
            assert!(store
                .next_batch(&config.binding, 200, event_store::MAX_BATCH_BYTES)
                .unwrap()
                .is_none());
            assert!(
                drained(&config.binding).is_none(),
                "delivered: the drain ends"
            );
        });
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // Review round 2, item 4: after a disarm only the drains hold a
    // backlog; the flush (the Quit button) and the exit must still send it.
    #[test]
    fn the_flush_and_the_exit_also_send_what_the_drains_hold() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let (url, requests) = tauri::async_runtime::block_on(events_endpoint());
        let store = spooled_store("drain-flush");
        let first = arm(&url, "drain-flush-a");
        spool(store, &first, 2);
        configure_event_stream_now(String::new(), None, None, None, false);
        let second = arm(&url, "drain-flush-b");
        spool(store, &second, 1);
        configure_event_stream_now(String::new(), None, None, None, false);
        assert!(event_sync_config().lock().unwrap().is_none());
        // The Quit button's flush: nothing armed, two drains.
        let client = reqwest::Client::new();
        assert!(tauri::async_runtime::block_on(flush_all_backlogs(
            &client, store, PLENTY
        )));
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        assert!(
            EVENT_DRAINS.lock().unwrap().is_empty(),
            "emptied drains end"
        );
        // The exit path: a later backlog in a drain is sent before exit.
        let third = arm(&url, "drain-flush-c");
        spool(store, &third, 1);
        configure_event_stream_now(String::new(), None, None, None, false);
        let started = Instant::now();
        flush_spool_on_exit(Some(store), PLENTY);
        assert!(started.elapsed() < PLENTY, "it ends when all is sent");
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        assert!(store
            .next_batch(&third.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn the_exit_flush_never_holds_the_exit_past_its_bound() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let (url, _requests, gate) = tauri::async_runtime::block_on(gated_events_endpoint());
        let store = spooled_store("exit-bound");
        let config = arm(&url, "exit-bound");
        spool(store, &config, 1);
        configure_event_stream_now(String::new(), None, None, None, false);
        let started = Instant::now();
        flush_spool_on_exit(Some(store), Duration::from_millis(300));
        assert!(started.elapsed() < FLUSH_IN_FLIGHT_WINDOW);
        gate.open();
        flush_spool_on_exit(None, PLENTY); // No store: returns.

        // Wired into the exit, after the network is restored.
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let shutdown = &source[source.find("fn finish_shutdown() {").unwrap()..];
        let shutdown = &shutdown[..shutdown.find("\n}\n").unwrap()];
        let flush = shutdown
            .find("flush_spool_on_exit(EVENT_STORE.get()")
            .unwrap();
        assert!(shutdown.find("disable_network_lockdown").unwrap() < flush);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // Native watchers have no second way out, and the page is told that its event
    // is taken, so it sends no copy of its own.
    #[test]
    fn a_full_disk_is_recorded_once_and_its_events_go_out_at_the_end_too() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let store = local_event_store(None);
        store.full.store(true, Ordering::SeqCst);
        let (config, requests) = tauri::async_runtime::block_on(async {
            let (url, requests) = events_endpoint().await;
            (arm(&url, "full-disk"), requests)
        });
        let record = |kind: &str| {
            record_proctoring_event_now(None, kind, "example", serde_json::json!({}), 1)
        };
        assert_eq!(record("first"), Ok(()));
        assert_eq!(record_violation_now(None, "second", "example", 2), Ok(()));
        let kinds = |store: &event_store::EventStore| {
            let batch = store.next_batch(&config.binding, 200, event_store::MAX_BATCH_BYTES);
            let events = batch.unwrap().map_or(Vec::new(), |batch| batch.events);
            Vec::from_iter(
                events
                    .iter()
                    .map(|event| event["kind"].as_str().unwrap().to_owned()),
            )
        };
        assert_eq!(kinds(store), ["first", "device_storage_full", "second"]);
        // Finish: recording stops, and the app exits.
        stop_event_recording_now();
        flush_spool_on_exit(Some(store), PLENTY);
        store.full.store(false, Ordering::SeqCst);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        assert_eq!(kinds(store), [""; 0]);
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn a_flush_with_nothing_to_send_returns_at_once() {
        let _globals = uploader_globals();
        tauri::async_runtime::block_on(async {
            let (url, requests) = events_endpoint().await;
            let store = spooled_store("empty");
            let config = arm(&url, "flush-empty");
            // One that waited for its limit would not be back in time.
            let client = reqwest::Client::new();
            let flush = flush_event_backlog(&client, store, &config, PLENTY * 60);
            assert_eq!(tokio::time::timeout(PLENTY, flush).await, Ok(true));
            assert_eq!(requests.load(Ordering::SeqCst), 0);
        });
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn a_webview_record_with_no_session_armed_is_reported_as_not_sent() {
        assert_eq!(webview_record_outcome(true), Ok(()));
        assert_eq!(
            webview_record_outcome(false),
            Err(EVENT_NOT_BOUND.to_string())
        );
        // A Windows checkout has CRLF line endings.
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let command = &source[source.find("async fn log_proctoring_event(").unwrap()..];
        let command = &command[..command.find("\n}\n").unwrap()];
        assert!(command.contains("write_webview_event(claim.as_deref(), bound,"));
    }

    // Review round 2, item 5a: one copy of a late native write, decided by
    // whoever claims the signal's id first.
    #[test]
    fn a_signal_is_delivered_by_whoever_claims_it_first() {
        // The recorder ran first: the webview's late claim loses, the native
        // copy stands, and the recorder may write it again (idempotent).
        assert!(claim_event("claim-recorder-first", EventClaim::Recorder));
        assert!(!claim_for_webview_now("claim-recorder-first"));
        assert!(claim_event("claim-recorder-first", EventClaim::Recorder));
        // The webview claimed first: the recorder must not write it.
        assert!(claim_for_webview_now("claim-webview-first"));
        assert!(!claim_event("claim-webview-first", EventClaim::Recorder));
        assert!(claim_for_webview_now("claim-webview-first"));
        // Bounded.
        for n in 0..EVENT_CLAIM_LIMIT + 10 {
            claim_event(&format!("claim-bulk-{n}"), EventClaim::Recorder);
        }
        assert!(EVENT_CLAIMS.lock().unwrap().len() <= EVENT_CLAIM_LIMIT);
    }

    // Review round 2, item 8: the watcher sink itself honours the flag (the
    // test above only covers the flag), from the end of the sitting until a
    // session is armed again.
    #[test]
    fn watcher_records_are_dropped_while_the_sitting_is_over() {
        let _globals = uploader_globals();
        let recorded = std::cell::Cell::new(0);
        PROCTORING_WATCHERS_SILENCED.store(false, Ordering::SeqCst);
        when_watching(|| recorded.set(recorded.get() + 1));
        end_proctoring_watchers_now(None);
        when_watching(|| recorded.set(recorded.get() + 1));
        assert_eq!(
            recorded.get(),
            1,
            "nothing is recorded after the teardown starts"
        );
        arm("https://exam.invalid", "watchers-again");
        when_watching(|| recorded.set(recorded.get() + 1));
        assert_eq!(recorded.get(), 2);
        // Every watcher sink goes through it.
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let sink = &source[source.find("fn record_watcher_event(").unwrap()..];
        let sink = &sink[..sink.find("\n}\n").unwrap()];
        assert!(sink.contains("when_watching("));
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // The upload gate: the background loop and a flush never post the same
    // batch at the same time.
    #[test]
    fn the_loop_and_a_flush_never_post_the_same_batch_together() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        tauri::async_runtime::block_on(async {
            let (url, requests, gate) = gated_events_endpoint().await;
            let store = spooled_store("gate");
            let config = arm(&url, "gate");
            spool(store, &config, 2);
            let client = reqwest::Client::new();
            let spawn = |client: reqwest::Client, config: EventSyncConfig| {
                tauri::async_runtime::spawn(async move {
                    upload_next_batch(&client, store, &config).await
                })
            };
            let first = spawn(client.clone(), config.clone());
            let second = spawn(client.clone(), config.clone());
            // Time for the second to send as well, if nothing held it back.
            first_request(&requests).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            gate.open();
            let (one, two) = (first.await.unwrap(), second.await.unwrap());
            assert_eq!(requests.load(Ordering::SeqCst), 1, "one POST for one batch");
            assert!(matches!(
                (one, two),
                (BatchOutcome::Sent, BatchOutcome::Idle) | (BatchOutcome::Idle, BatchOutcome::Sent)
            ));
        });
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // Review round 3, F1: after a 401 the loop parks. Since a disarm hands the
    // lease to the drain without revoking it, the park must wake on any
    // configuration change: another session armed, or a token refresh.
    #[test]
    fn a_401_park_wakes_when_another_session_is_armed() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let a = arm("https://exam.invalid", "park-a");
        let seen = config_generation_now();
        // A's room 401 then expired exit disarms A; B signs in and is armed.
        let parked = std::thread::spawn({
            let a = a.clone();
            move || {
                tauri::async_runtime::block_on(async {
                    tokio::time::timeout(
                        PLENTY,
                        park_after_unauthorized(
                            &reqwest::Client::new(),
                            spooled_store("park-a"),
                            &a,
                            seen,
                        ),
                    )
                    .await
                    .is_ok()
                })
            }
        });
        std::thread::sleep(Duration::from_millis(50));
        configure_event_stream_now(String::new(), None, None, None, false);
        let _b = arm("https://exam.invalid", "park-b");
        assert!(parked.join().unwrap(), "the loop wakes for B's sitting");
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn a_401_park_wakes_on_a_token_refresh_and_the_old_lease_is_revoked() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let a = arm("https://exam.invalid", "park-refresh");
        let seen = config_generation_now();
        let parked = std::thread::spawn({
            let a = a.clone();
            move || {
                tauri::async_runtime::block_on(async {
                    tokio::time::timeout(
                        PLENTY,
                        park_after_unauthorized(
                            &reqwest::Client::new(),
                            spooled_store("park-r"),
                            &a,
                            seen,
                        ),
                    )
                    .await
                    .is_ok()
                })
            }
        });
        std::thread::sleep(Duration::from_millis(50));
        // The same session, a fresh token.
        configure_event_stream_now(
            "https://exam.invalid".into(),
            Some("park-refresh".into()),
            Some("fresh-token".into()),
            None,
            false,
        );
        assert!(parked.join().unwrap(), "uploads resume with the new token");
        assert!(*a.lease.borrow(), "the refreshed session has a new owner");
        let fresh = event_sync_config().lock().unwrap().clone().unwrap();
        assert_eq!(fresh.token, "fresh-token");
        assert!(!*fresh.lease.borrow());
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn drains_keep_moving_while_the_loop_is_parked() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let (url, requests) = tauri::async_runtime::block_on(events_endpoint());
        let store = spooled_store("park-drain");
        let left = arm(&url, "park-drain-left");
        spool(store, &left, 2);
        configure_event_stream_now(String::new(), None, None, None, false);
        let parked_on = arm("https://exam.invalid", "park-drain-armed");
        let seen = config_generation_now();
        let woke = tauri::async_runtime::block_on(async {
            let parked = tokio::spawn(async move {
                park_after_unauthorized(&reqwest::Client::new(), store, &parked_on, seen).await;
            });
            first_request(&requests).await;
            let woke = parked.is_finished();
            parked.abort();
            woke
        });
        assert!(!woke, "nothing changed: still parked");
        assert_eq!(
            requests.load(Ordering::SeqCst),
            1,
            "the drain was serviced while parked"
        );
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // Review round 3, F6 (N1): behaviour, not text. The webview claimed the
    // signal first: the recorder's write for that id is refused and nothing
    // is persisted. A signal the recorder claims first is written once.
    #[test]
    fn the_recorder_writes_nothing_the_webview_has_claimed() {
        let persisted = std::cell::Cell::new(0);
        let persist = || {
            persisted.set(persisted.get() + 1);
            Ok(())
        };
        assert!(claim_for_webview_now("n1-webview-first"));
        assert_eq!(
            write_webview_event(Some("n1-webview-first"), true, persist),
            Err(EVENT_CLAIMED_BY_WEBVIEW.to_string())
        );
        assert_eq!(persisted.get(), 0);
        assert_eq!(
            write_webview_event(Some("n1-recorder-first"), true, persist),
            Ok(())
        );
        assert!(!claim_for_webview_now("n1-recorder-first"));
        assert_eq!(persisted.get(), 1);
        // Unbound: written locally, reported as not sent.
        assert_eq!(
            write_webview_event(None, false, persist),
            Err(EVENT_NOT_BOUND.to_string())
        );
    }

    // N9: a drain past its window is pruned (clock injected).
    #[test]
    fn a_drain_past_its_window_is_dropped() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        let config = arm("https://exam.invalid", "expiry");
        configure_event_stream_now(String::new(), None, None, None, false);
        let now = Instant::now();
        prune_drains(now);
        assert_eq!(EVENT_DRAINS.lock().unwrap().len(), 1);
        prune_drains(now + EVENT_DRAIN_WINDOW + Duration::from_secs(1));
        assert!(drained(&config.binding).is_none());
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // N10: a drain whose token the server refuses (401) ends.
    #[test]
    fn a_drain_refused_with_401_ends() {
        let _globals = uploader_globals();
        EVENT_DRAINS.lock().unwrap().clear();
        tauri::async_runtime::block_on(async {
            let (url, requests) = events_endpoint_answering(None, 401).await;
            let store = spooled_store("drain-401");
            let config = arm(&url, "drain-401");
            spool(store, &config, 1);
            configure_event_stream_now(String::new(), None, None, None, false);
            assert!(drained(&config.binding).is_some());
            assert!(!drain_backlog(&reqwest::Client::new(), store).await);
            assert_eq!(requests.load(Ordering::SeqCst), 1);
            assert!(
                drained(&config.binding).is_none(),
                "a dead token ends the drain"
            );
        });
        EVENT_DRAINS.lock().unwrap().clear();
    }

    // N11: the exit never waits on its flush past the bound, even when the
    // work itself never ends.
    #[test]
    fn the_exit_wait_is_bounded_even_if_the_work_never_ends() {
        // The work goes on until this test is over.
        let (over, wait_for_the_end) = std::sync::mpsc::channel::<()>();
        run_bounded_on_own_thread(Duration::from_millis(100), move || {
            let _ = wait_for_the_end.recv();
        });
        assert!(over.send(()).is_ok(), "the work was still going on");
        // Hours to wait, unless the panic ends it.
        let (back, returned) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            run_bounded_on_own_thread(PLENTY * 60, || panic!("contained"));
            let _ = back.send(());
        });
        assert!(
            returned.recv_timeout(PLENTY).is_ok(),
            "a panic ends the wait at once"
        );
    }

    #[test]
    fn a_flush_never_holds_an_exit_for_more_than_five_seconds() {
        assert_eq!(flush_limit(None), Duration::from_secs(3));
        assert_eq!(flush_limit(Some(1500)), Duration::from_millis(1500));
        assert_eq!(flush_limit(Some(60_000)), Duration::from_secs(5));
    }

    #[test]
    fn watchers_stay_silent_from_the_end_of_the_sitting_until_the_next_one() {
        let _globals = uploader_globals();
        PROCTORING_WATCHERS_SILENCED.store(false, Ordering::SeqCst);
        assert!(!watchers_silenced());
        end_proctoring_watchers_now(None);
        assert!(watchers_silenced());
        // Disarming (Leave, sign-out) does not wake them.
        configure_event_stream_now(String::new(), None, None, None, false);
        assert!(watchers_silenced());
        arm("https://exam.invalid", "next-sitting");
        assert!(!watchers_silenced());
        configure_event_stream_now(String::new(), None, None, None, false);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn signing_out_drops_what_a_setup_noted() {
        let _globals = uploader_globals();
        let note = || {
            let programs = serde_json::json!([
                { "key": "chrome", "place": "behind", "asked": "asked_to_close", "tries": 2 }
            ]);
            exam_watch::note_programs_still_open(serde_json::from_value(programs).unwrap());
        };
        note();
        configure_event_stream_now(String::new(), None, None, None, true);
        assert_eq!(exam_watch::noted(), 1, "the same person goes on");
        arm("https://exam.invalid", "this-sitting");
        assert_eq!(exam_watch::noted(), 1, "it waits for the first look");
        configure_event_stream_now(String::new(), None, None, None, false);
        assert_eq!(exam_watch::noted(), 0);
        EVENT_DRAINS.lock().unwrap().clear();
    }

    #[test]
    fn actual_config_revocation_cancels_upload_and_preserves_recoverable_evidence() {
        let _globals = uploader_globals();
        configure_event_stream_now(
            "https://first.invalid".into(),
            Some("one".into()),
            Some("token-one".into()),
            Some("device-one".into()),
            false,
        );
        let first = event_sync_config().lock().unwrap().clone().unwrap();
        let request = event_upload_request(&reqwest::Client::new(), &first)
            .build()
            .unwrap();
        assert_eq!(request.headers()["X-Device-Id"], "device-one");
        assert_eq!(request.url().path(), "/participant/sessions/one/events");
        let root = std::env::temp_dir().join(format!(
            "ams-config-switch-{}-{}",
            std::process::id(),
            gen_run_nonce()
        ));
        let store = event_store::EventStore::new(root.clone(), "test-run");
        store
            .append(
                Some(&first.binding),
                event_store::EventStream::Violation,
                &serde_json::json!({"seq":0,"kind":"focus","detail":"test","ts":1}),
            )
            .unwrap();
        let batch = store
            .next_batch(&first.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .unwrap();
        configure_event_stream_now(
            "https://second.invalid".into(),
            Some("two".into()),
            Some("token-two".into()),
            None,
            false,
        );
        let second = event_sync_config().lock().unwrap().clone().unwrap();
        assert_eq!(
            format!("{}/sessions/{}/events", first.api_url, first.session_id),
            "https://first.invalid/sessions/one/events"
        );
        assert_ne!(first.binding, second.binding);
        assert!(store.acknowledge(&second.binding, &batch).is_err());
        // Review round 2, item 5b: the first session's upload is handed over,
        // lease and all, to its drain, so a request already sent can still
        // complete and acknowledge instead of being sent again.
        assert!(Arc::ptr_eq(
            &drained(&first.binding).unwrap().lease,
            &first.lease
        ));
        assert!(!*first.lease.borrow());
        assert!(store
            .next_batch(&first.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .is_some());
        assert!(store
            .next_batch(&second.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .is_none());

        // A request already waiting on I/O must be cancelled by revocation.
        // This future models pending transport I/O without touching the OS.
        struct PendingUpload(Arc<AtomicBool>);
        impl std::future::Future for PendingUpload {
            type Output = ();
            fn poll(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
            ) -> std::task::Poll<()> {
                std::task::Poll::Pending
            }
        }
        impl Drop for PendingUpload {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let upload = while_event_lease_active(&second, PendingUpload(dropped.clone()));
            tokio::pin!(upload);
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(
                    upload.as_mut().poll(cx).is_pending()
                ))
                .await
            );
            configure_event_stream_now(String::new(), None, None, None, true);
            assert!(event_sync_config().lock().unwrap().is_none());
            assert_eq!(
                event_record_binding().lock().unwrap().as_ref(),
                Some(&second.binding)
            );
            // Handed to the drain: still in flight after the disarm.
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(
                    upload.as_mut().poll(cx).is_pending()
                ))
                .await
            );
            assert!(!dropped.load(Ordering::SeqCst));
            // Arming that session again owns a new lease: the drain's request
            // is cancelled.
            configure_event_stream_now(
                "https://second.invalid".into(),
                Some("two".into()),
                Some("token-two".into()),
                None,
                false,
            );
            configure_event_stream_now(String::new(), None, None, None, true);
            // Bounded, so a lease that is never revoked fails here at once.
            let cancelled = tokio::time::timeout(Duration::from_secs(60), upload).await;
            assert!(
                matches!(cancelled, Ok(None)),
                "re-arming revokes the drain's request"
            );
            assert!(dropped.load(Ordering::SeqCst));
            assert!(while_event_lease_active(&second, async {
                panic!("revoked request must not start")
            })
            .await
            .is_none());
        });
        // Re-authentication to the same binding owns a new lease. Even an old
        // successful response must leave its batch queued for that new owner.
        configure_event_stream_now(
            "https://first.invalid".into(),
            Some("one".into()),
            Some("fresh-token".into()),
            Some("device-one".into()),
            false,
        );
        let fresh = event_sync_config().lock().unwrap().clone().unwrap();
        assert_eq!(fresh.binding, first.binding);
        assert!(!acknowledge_current_event_batch(&store, &first, &batch).unwrap());
        assert!(acknowledge_current_event_batch(&store, &fresh, &batch).unwrap());
        assert!(store
            .next_batch(&fresh.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
        // C-02: finishing stops attribution but not delivery. Evidence spooled
        // before the finish still uploads under the same lease; nothing
        // recorded afterwards is bound to the finished session.
        store
            .append(
                Some(&fresh.binding),
                event_store::EventStream::Violation,
                &serde_json::json!({"seq":1,"kind":"focus","detail":"before finish","ts":2}),
            )
            .unwrap();
        stop_event_recording_now();
        assert!(event_record_binding().lock().unwrap().is_none());
        let finished = event_sync_config().lock().unwrap().clone().unwrap();
        assert!(Arc::ptr_eq(&finished.lease, &fresh.lease));
        assert!(!*finished.lease.borrow());
        let backlog = store
            .next_batch(&fresh.binding, 200, event_store::MAX_BATCH_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(backlog.events.len(), 1);
        assert_eq!(backlog.events[0]["detail"], "before finish");
        assert!(acknowledge_current_event_batch(&store, &finished, &backlog).unwrap());
        stop_event_recording_now(); // Retry finish: idempotent.
        assert!(event_sync_config().lock().unwrap().is_some());
        // Explicit sign-out clears the recording scope and the armed config;
        // the credentials live on only in that session's drain.
        configure_event_stream_now(String::new(), None, None, None, false);
        assert!(event_sync_config().lock().unwrap().is_none());
        assert!(event_record_binding().lock().unwrap().is_none());
        assert!(Arc::ptr_eq(
            &drained(&fresh.binding).unwrap().lease,
            &fresh.lease
        ));
        EVENT_DRAINS.lock().unwrap().clear();
        std::fs::remove_dir_all(root).unwrap();
    }
    // C-05: both streams upload to the same route and the server counts
    // every row, so an incident written to both was two flags.
    #[test]
    fn no_incident_is_recorded_in_both_streams() {
        // A Windows checkout has CRLF line endings.
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let source = &source[..source.find("mod event_integration_tests").unwrap()];
        let violation = concat!("record_", "violation(");
        let proctoring = concat!("record_", "proctoring_event(");
        let mut twins = Vec::new();
        for (at, _) in source.match_indices(violation) {
            let line = source[..at].lines().count();
            let after = &source[at..];
            let Some(end) = after.find(';') else { continue };
            // The same incident again, as the next statement or the one after
            // the closing brace of a guard around the first.
            let next = after[end + 1..].trim_start().trim_start_matches('}');
            if next.trim_start().starts_with(proctoring) {
                twins.push(line);
            }
        }
        assert!(
            twins.is_empty(),
            "recorded twice near lib.rs lines {twins:?}"
        );
        // Sleep is the one with statements between its two records.
        assert!(!source.contains(concat!(
            "record_",
            "violation(Some(&handle), kind, detail);\n                    }"
        )));
    }
    #[test]
    fn chain_digest_keeps_the_existing_wire_definition() {
        let mut chains = HashMap::new();
        chains.insert(
            None,
            EventChainState {
                seq: 7,
                prev_hash: "known-anchor".into(),
            },
        );
        let link = chain_link_for(&mut chains, None, 42, "focus", "detail", "digest");
        let mut hash = Sha256::new();
        hash.update(7u64.to_le_bytes());
        hash.update(42u64.to_le_bytes());
        hash.update(b"focus");
        hash.update([0]);
        hash.update(b"detail");
        hash.update([0]);
        hash.update(b"digest");
        hash.update([0]);
        hash.update(b"known-anchor");
        assert_eq!(link.2, hex::encode(hash.finalize()));
    }
    #[test]
    fn recent_cache_enforces_byte_and_count_limits_and_clear() {
        let mut log = RecentEventLog::default();
        for i in 0..RECENT_EVENT_LIMIT + 4 {
            log.push(i, 1);
        }
        assert_eq!(log.snapshot().len(), RECENT_EVENT_LIMIT);
        assert_eq!(log.snapshot()[0], 4);
        log.clear();
        for i in 0..100 {
            log.push(i, event_store::MAX_EVENT_BYTES);
        }
        assert!(log.bytes <= RECENT_EVENT_BYTES);
        assert_eq!(
            log.snapshot().len(),
            RECENT_EVENT_BYTES / event_store::MAX_EVENT_BYTES
        );
        log.clear();
        assert_eq!(log.bytes, 0);
        assert!(log.snapshot().is_empty());
    }
    #[test]
    fn persistence_failure_remains_in_memory_and_is_not_acknowledged() {
        let log = Mutex::new(RecentEventLog::default());
        let entry = serde_json::json!({"kind":"focus","detail":"disk failed","ts":1});
        assert_eq!(
            remember_after_persist(&log, entry.clone(), Err("disk full".into())),
            Err("disk full".into())
        );
        assert_eq!(log.lock().unwrap().snapshot(), vec![entry]);
    }
    #[test]
    fn local_status_exposes_quarantine_and_persistence_failures_without_secrets() {
        let status = EventPersistenceStatus {
            failed_writes: 2,
            last_error: Some("explicit hash-chain gap".into()),
            last_error_at: Some(7),
            legacy_unbound_preserved: true,
            quarantine_notices: 1,
            recorder_rejections: 0,
            pending_recorder_operations: 0,
        };
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json["failed_writes"], 2);
        assert_eq!(json["quarantine_notices"], 1);
        assert_eq!(json["legacy_unbound_preserved"], true);
        assert!(json.get("token").is_none());
        assert!(json.get("api_url").is_none());
    }
}
