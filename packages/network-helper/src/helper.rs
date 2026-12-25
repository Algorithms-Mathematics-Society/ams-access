//! Unix implementation of the privileged network helper.
//!
//! Runs as root (macOS: LaunchDaemon; Linux: systemd unit). The main app
//! process, which intentionally runs in the *user* session so the webview can
//! reach the camera/mic/DBus/portals, communicates over a Unix domain socket
//! at SOCKET_PATH. All firewall operations (macOS pfctl, Linux
//! iptables/ip6tables) happen here so the unprivileged app never needs root.
//!
//! Protocol (shared verbatim with the macOS/Linux clients): newline-delimited
//! JSON, one request -> one response.
//!   Request:  {"cmd":"ping"}
//!             {"cmd":"ping_protocol","protocol":N}   (ok when N <= PROTOCOL)
//!             {"cmd":"enable","ips":["1.2.3.4"],"resolvers":["9.9.9.9"],"relays":["5.6.7.8"],"token":"<hex>"}
//!             {"cmd":"disable","token":"<token from enable>"}
//!             {"cmd":"check"}                        (macOS: does pf act on the rules?)
//!             {"cmd":"check","token":"<token from enable>","ips":[...],"resolvers":[...]}
//!                                                    (Linux: are the rules for these addresses
//!                                                    still there? Older clients name none)
//!   Response: {"ok":true}
//!             {"ok":false,"error":"<message>"}

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use crate::boot_session::{boot_session, same_boot};
#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;

// Peer authorization happens inline before admission, without reading request
// bytes. Only authorized clients can occupy the bounded worker pool.
const MAX_CONNECTIONS: usize = 8;
const MAX_REQUEST_BYTES: usize = 64 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// Clients open a connection for each request. The system says only who opened
/// it, and an open connection can be handed on or outlive that program, so an old
/// one says nothing about who is asking.
#[cfg(not(test))]
const CONNECTION_LIFETIME: Duration = Duration::from_secs(10);
#[cfg(test)]
const CONNECTION_LIFETIME: Duration = Duration::from_millis(500);

const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const FIREWALL_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(target_os = "linux")]
const MAX_ALLOWED_DESTINATIONS: usize = 64;
thread_local! {
    static FIREWALL_DEADLINE: std::cell::Cell<Option<Instant>> = const { std::cell::Cell::new(None) };
}
struct FirewallDeadline(Option<Instant>);
impl FirewallDeadline {
    fn begin() -> Self {
        Self(FIREWALL_DEADLINE.with(|slot| slot.replace(Some(Instant::now() + FIREWALL_TIMEOUT))))
    }
}
impl Drop for FirewallDeadline {
    fn drop(&mut self) {
        FIREWALL_DEADLINE.with(|slot| slot.set(self.0));
    }
}
fn command_budget() -> std::io::Result<Duration> {
    FIREWALL_DEADLINE.with(|slot| match slot.get() {
        Some(deadline) => deadline
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .map(|left| left.min(COMMAND_TIMEOUT))
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "firewall operation timed out; restore system settings to retry",
                )
            }),
        None => Ok(COMMAND_TIMEOUT),
    })
}
fn command_output(
    command: &mut Command,
    input: Option<&[u8]>,
) -> std::io::Result<std::process::Output> {
    crate::process_runner::output(command, command_budget()?, input)
}

struct ConnectionLimiter {
    active: AtomicUsize,
    limit: usize,
}
impl ConnectionLimiter {
    fn new(limit: usize) -> Self {
        Self {
            active: AtomicUsize::new(0),
            limit,
        }
    }
    fn try_acquire(self: &Arc<Self>) -> Option<ConnectionPermit> {
        // A CAS loop supports both the pinned local compiler and newer CI
        // compilers without relying on the renamed fetch_update/try_update API.
        let mut active = self.active.load(Ordering::Acquire);
        while active < self.limit {
            match self.active.compare_exchange_weak(
                active,
                active + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(ConnectionPermit(self.clone())),
                Err(current) => active = current,
            }
        }
        None
    }
}
struct ConnectionPermit(Arc<ConnectionLimiter>);
impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::AcqRel);
    }
}

// ── Socket path (per-OS) ──────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
const SOCKET_PATH: &str = "/private/var/run/ams-proctor.sock";

// On Linux /run is the canonical tmpfs for runtime sockets; /var/run is a
// compatibility symlink to it on every modern distro. We bind /run and fall
// back to /var/run only if /run is somehow absent.
#[cfg(target_os = "linux")]
const SOCKET_PATH: &str = "/run/ams-proctor.sock";
#[cfg(target_os = "linux")]
const SOCKET_PATH_FALLBACK: &str = "/var/run/ams-proctor.sock";

#[cfg(target_os = "macos")]
const CLIENT_CONFIG_PATH: &str =
    "/Library/Application Support/AMS Access/network-helper-client.conf";

// Root-written file holding the absolute path of the authorized client binary.
// Present only when `install_network_helper` could pin a stable install path
// (.deb/.rpm). Absent for ephemeral installs (AppImage), where we fall back to
// the exe-basename allowlist. See `authorize_client`.
#[cfg(target_os = "linux")]
const CLIENT_CONFIG_PATH: &str = "/etc/ams-access/network-helper-client.conf";

#[cfg(target_os = "macos")]
const PFCTL: &str = "/sbin/pfctl";
#[cfg(target_os = "macos")]
const ANCHOR: &str = "com.apple/amsaccess.proctor";
#[cfg(target_os = "macos")]
const LEGACY_ANCHOR: &str = "com.amsaccess.proctor";

#[cfg(target_os = "linux")]
const IPTABLES: &str = "iptables";
#[cfg(target_os = "linux")]
const IP6TABLES: &str = "ip6tables";
#[cfg(target_os = "linux")]
const CHAIN: &str = "AMS_PROCTOR";

#[cfg(target_os = "linux")]
const MARKER_PATH: &str = "/run/ams-proctor.lock";

/// Persisted lockdown state. Lives in /run (tmpfs) so it shares the iptables
/// rules' boot-scoped lifetime: a reboot clears both; a same-boot helper
/// restart preserves both.
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct Marker {
    token: String,
    ips: Vec<String>,
    /// Resolvers, so a restart re-applies the same port scoping rather than
    /// silently widening them back to full access. `default` so a marker
    /// written by an older helper still deserialises instead of being read as
    /// Corrupt, which would leave a live exam's rules untouched.
    #[serde(default)]
    resolvers: Vec<String>,
    /// Durable cleanup intent: a timed-out restore must not be re-applied on restart.
    #[serde(default)]
    disabling: bool,
    /// The app that has the lockdown up. `None` from an older helper.
    #[serde(default)]
    owner: Option<Owner>,
    /// The person it runs for.
    #[serde(default)]
    user: Option<u32>,
}

/// One process, also after its number was given to another one.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct Owner {
    pid: libc::pid_t,
    /// When it started, in clock ticks since boot.
    started: u64,
}

#[cfg(target_os = "linux")]
impl Owner {
    fn of(pid: libc::pid_t) -> Option<Self> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        Self::from_stat(pid, &stat)
    }

    /// From `/proc/<pid>/stat`. A program that has ended and only waits for its
    /// parent to notice is gone. Its name, in brackets, may contain anything.
    fn from_stat(pid: libc::pid_t, stat: &str) -> Option<Self> {
        let mut fields = stat.rsplit_once(')')?.1.split_whitespace();
        if matches!(fields.next()?, "Z" | "X" | "x") {
            return None;
        }
        let started = fields.nth(18)?.parse().ok()?;
        Some(Self { pid, started })
    }

    fn gone(self) -> bool {
        Self::of(self.pid) != Some(self)
    }
}

#[cfg(target_os = "linux")]
fn user_of(pid: libc::pid_t) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    Some(std::fs::metadata(format!("/proc/{pid}")).ok()?.uid())
}

/// The begin of the refusal while the lockdown of another running app is in
/// force. The app knows it by this: nothing of its own is left to clean up.
#[cfg(target_os = "linux")]
const HELD_BY_ANOTHER_APP: &str = "held_by_another_app";

/// The rules are one for the whole computer. While the app that has them up
/// runs and has not given them back, nobody else sets, changes or lifts them. The
/// token is for the next start of an app that is gone.
#[cfg(target_os = "linux")]
fn check_not_held(
    state: &MarkerState,
    token: &str,
    client: Option<Owner>,
    gone: impl FnOnce(Owner) -> bool,
) -> Result<(), String> {
    match state {
        MarkerState::Present(marker)
            if (marker.token != token || marker.owner != client)
                && !marker.disabling
                && marker.owner.is_some_and(|owner| !gone(owner)) =>
        {
            if client.is_none() {
                return Err("unable to identify client process".to_string());
            }
            Err(format!(
                "{HELD_BY_ANOTHER_APP}: a running app on this computer has its network lockdown in force"
            ))
        }
        _ => Ok(()),
    }
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq)]
enum MarkerState {
    Absent,
    Present(Marker),
    Corrupt,
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq)]
enum StartupAction {
    ReApply(Vec<String>, Vec<String>),
    Flush,
    LeaveAsIs,
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq)]
enum DisableDecision {
    Proceed,
    Reject,
    NoOp,
}

/// Decide what a starting daemon should do with the firewall. Fail-closed:
/// only a confidently-absent marker permits a flush.
#[cfg(target_os = "linux")]
fn startup_action(state: MarkerState) -> StartupAction {
    match state {
        MarkerState::Present(m) if m.disabling => StartupAction::Flush,
        MarkerState::Present(m) => StartupAction::ReApply(m.ips, m.resolvers),
        MarkerState::Absent => StartupAction::Flush,
        MarkerState::Corrupt => StartupAction::LeaveAsIs,
    }
}

/// Authorize a disable request against the stored marker. Only the owning
/// session's exact, non-empty token may lift an active lockdown. Once the app
/// behind it is gone, any app may: the token is in a folder that the system
/// removes when the person logs out or the desktop fails, and without this the
/// computer would stay cut off until a restart.
#[cfg(target_os = "linux")]
fn authorize_disable(
    stored: Option<&Marker>,
    presented_token: &str,
    gone: impl FnOnce(Owner) -> bool,
) -> DisableDecision {
    match stored {
        None => DisableDecision::NoOp,
        Some(m) if !presented_token.is_empty() && m.token == presented_token => {
            DisableDecision::Proceed
        }
        Some(m) if m.owner.is_some_and(gone) => DisableDecision::Proceed,
        Some(_) => DisableDecision::Reject,
    }
}

#[cfg(target_os = "linux")]
fn read_marker_at(path: &std::path::Path) -> MarkerState {
    match std::fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => MarkerState::Absent,
        Err(_) => MarkerState::Corrupt, // exists but unreadable → fail-closed
        Ok(s) => match serde_json::from_str::<Marker>(&s) {
            Ok(m) => MarkerState::Present(m),
            Err(_) => MarkerState::Corrupt,
        },
    }
}

/// Atomic write: a temp file in the same dir + rename, created 0600 so the
/// token is never world-readable and a reader never sees a half-written file.
#[cfg(target_os = "linux")]
fn write_marker_at(path: &std::path::Path, marker: &Marker) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let json = serde_json::to_string(marker).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("tmp");
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(target_os = "linux")]
fn remove_marker_at(path: &std::path::Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(target_os = "linux")]
fn read_marker() -> MarkerState {
    read_marker_at(std::path::Path::new(MARKER_PATH))
}

#[cfg(target_os = "linux")]
fn write_marker(marker: &Marker) -> std::io::Result<()> {
    write_marker_at(std::path::Path::new(MARKER_PATH), marker)
}

#[cfg(target_os = "linux")]
fn remove_marker() -> Result<(), String> {
    remove_marker_at(std::path::Path::new(MARKER_PATH))
        .map_err(|error| format!("firewall restored but recovery marker cleanup failed: {error}"))
}

/// Bumped whenever the macOS helper gains behaviour the app relies on. The app
/// treats a helper that rejects its `ping_protocol` as outdated and reinstalls it.
/// 2: lockdown token ownership, team-signature client check, DNS-port-only
///    resolvers, token-less restore once the arming app has exited.
/// 3: `relays` held to the TURN ports.
/// 4: connections opened before lockdown stay up, and rules are lifted once the
///    app that armed them is gone.
/// 5: IPv6 addresses of the API and of DNS servers; `check`.
#[cfg(target_os = "macos")]
const PROTOCOL: u32 = 5;

/// The same for the Linux helper. Raise it, and `HELPER_PROTOCOL` in
/// platform-rs with it, whenever this file is repaired in a way that matters in
/// an exam: only then is an AppImage, which no package manager updates, offered
/// the new helper.
/// 1: rules replaced in one step, IPv6 kept working, rules lifted once no app
///    is left, `check`. Helpers before it have no number and reject the question.
/// 2: only the running app that has the lockdown up changes it, also when another
///    program knows its token; `check` compares with the addresses the app names.
#[cfg(target_os = "linux")]
const PROTOCOL: u32 = 2;

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
enum Request {
    Ping,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[serde(rename = "ping_protocol")]
    PingProtocol {
        protocol: u32,
    },
    #[cfg(target_os = "linux")]
    #[serde(rename = "ping_v2")]
    PingV2,
    Enable {
        ips: Vec<String>,
        /// DNS resolvers, allowed on port 53/853 ONLY.
        ///
        /// Optional so an older client that sends everything in `ips` keeps
        /// working: it simply gets the previous, unscoped behaviour rather
        /// than losing DNS entirely.
        #[serde(default)]
        resolvers: Vec<String>,
        /// macOS: the voice relay, allowed on its TURN ports (UDP 3478, TCP 443)
        /// ONLY. Optional like `resolvers`; clients also list it in `ips`.
        #[cfg(target_os = "macos")]
        #[serde(default)]
        relays: Vec<String>,
        #[serde(default)]
        token: String,
    },
    Disable {
        #[serde(default)]
        token: String,
    },
    /// Whether pf acts on the live rules. Changes nothing.
    #[cfg(target_os = "macos")]
    Check,
    /// Whether the rules of this client are in the firewall as they were loaded,
    /// and let through what it names here. Changes nothing.
    #[cfg(target_os = "linux")]
    Check {
        #[serde(default)]
        token: String,
        /// As in `Enable`. `None` from an older client.
        #[serde(default)]
        ips: Option<Vec<String>>,
        #[serde(default)]
        resolvers: Vec<String>,
    },
}

#[derive(Serialize)]
struct Response<'a> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
}

pub fn run() {
    let socket_path = bind_socket_path();

    // Started by launchd on demand: it owns the socket, and the helper leaves
    // once idle. An older plist (or a manual run) binds and stays up.
    #[cfg(target_os = "macos")]
    if let Some(listener) = launchd_listener() {
        secure_socket(socket_path);
        eprintln!("AMS network helper started on demand on {socket_path}");
        serve(listener, true);
        eprintln!("AMS network helper idle; exiting until the next request");
        return;
    }

    let _ = std::fs::remove_file(socket_path);

    // Close the mode TOCTOU: a socket node is created with `0777 & ~umask`, so
    // without this the node would briefly be world-accessible between bind() and
    // the secure_socket() chmod below. Tighten the umask to 0o177 FIRST so the
    // node is born 0600. Linux-only, macOS intentionally serves an 0660
    // root:staff socket and relies on the per-connection peer check.
    #[cfg(target_os = "linux")]
    unsafe {
        libc::umask(0o177);
    }

    let listener = UnixListener::bind(socket_path).expect("AMS helper: failed to bind Unix socket");

    secure_socket(socket_path);

    // Marker-driven recovery (fail-closed). A starting daemon may be a reboot
    // (no marker → flush stale rules) OR a same-boot restart mid-exam (marker
    // present → re-apply, never drop the live lockdown). An unreadable marker
    // leaves existing rules untouched.
    #[cfg(target_os = "linux")]
    {
        let _guard = FIREWALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _deadline = FirewallDeadline::begin();
        match startup_action(read_marker()) {
            StartupAction::ReApply(ips, resolvers) => {
                if let Err(e) = iptables_enable(&ips, &resolvers) {
                    eprintln!("AMS helper: startup re-apply failed (rules left as-is): {e}");
                }
            }
            StartupAction::Flush => match finish_cleanup(iptables_disable, remove_marker) {
                Ok(()) => (),
                Err(error) => eprintln!(
                    "AMS helper: startup cleanup incomplete; recovery marker retained: {error}"
                ),
            },
            StartupAction::LeaveAsIs => {
                eprintln!(
                    "AMS helper: lock file unreadable at startup; leaving existing \
                     firewall in place (fail-closed)"
                );
            }
        }
    }

    eprintln!("AMS network helper ready on {socket_path}");
    serve(listener, false);
}

/// Accept clients. While none is waiting, `client_waiting` looks after rules
/// that were left behind and, with `exit_when_idle`, ends the helper once
/// nothing is left to do.
fn serve(listener: UnixListener, exit_when_idle: bool) {
    let connections = Arc::new(ConnectionLimiter::new(MAX_CONNECTIONS));
    loop {
        if !client_waiting(&listener, &connections, exit_when_idle) {
            return;
        }
        let stream = listener.accept().map(|(stream, _)| stream);
        match stream {
            // Authenticate without reading peer-controlled data, before taking
            // a worker slot. Unauthorized peers get no blocking response write.
            Ok(s) => {
                let Some(permit) = admit_client(&s, &connections, authorize_client) else {
                    continue;
                };
                if let Err(e) = std::thread::Builder::new()
                    .name("ams-helper-client".into())
                    .spawn(move || {
                        let _permit = permit;
                        handle_client(s);
                    })
                {
                    // A failed spawn drops its closure, releasing the permit.
                    eprintln!("AMS helper worker spawn error: {e}");
                }
            }
            Err(e) => eprintln!("AMS helper accept error: {e}"),
        }
    }
}

const IDLE_EXIT: Duration = Duration::from_secs(30);

/// How often an idle helper looks at who armed the live rules.
const OWNER_CHECK: Duration = Duration::from_secs(5);

/// What an idle helper does about the rules that are live.
#[derive(Debug, PartialEq)]
enum IdleStep {
    Exit,
    Stay,
    Lift,
}

/// `owner_alive` is `None` when no running lockdown is on record. The rules
/// outlive the helper, so it stays while an app holds them: if that app is
/// gone for `IDLE_EXIT` and neither it, its watchdog nor a new launch lifted
/// them, nobody else would before a restart.
fn idle_step(owner_alive: Option<bool>, idle: Duration, owner_gone: Duration) -> IdleStep {
    match owner_alive {
        None if idle >= IDLE_EXIT => IdleStep::Exit,
        Some(false) if owner_gone >= IDLE_EXIT => IdleStep::Lift,
        _ => IdleStep::Stay,
    }
}

/// Wait for the next client. With `exit_when_idle`, false once nothing has
/// connected and no client has been in progress for `IDLE_EXIT`, and no app
/// holds the rules. Exiting is safe at any point after that: launchd keeps the
/// socket, holds any connection that arrives, and starts the helper again for
/// it.
fn client_waiting(
    listener: &UnixListener,
    connections: &ConnectionLimiter,
    exit_when_idle: bool,
) -> bool {
    // A helper that stays for good need not wake the computer every second.
    let wait = if exit_when_idle {
        Duration::from_secs(1)
    } else {
        OWNER_CHECK
    };
    let mut idle_since = Instant::now();
    let mut owner_seen = Instant::now();
    let mut next_check = Instant::now() + OWNER_CHECK;
    loop {
        let mut poll = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut poll, 1, wait.as_millis() as libc::c_int) };
        // Any other poll error is left for accept to report.
        if ready < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        if ready != 0 {
            return true;
        }
        let now = Instant::now();
        if connections.active.load(Ordering::Acquire) != 0 {
            idle_since = now;
            owner_seen = now;
        } else if now >= next_check {
            next_check = now + OWNER_CHECK;
            let owner_alive = rules_owner_alive();
            if owner_alive != Some(false) {
                owner_seen = now;
            }
            match idle_step(owner_alive, now - idle_since, now - owner_seen) {
                IdleStep::Exit if exit_when_idle => return false,
                IdleStep::Exit => {}
                IdleStep::Stay => {}
                IdleStep::Lift => lift_abandoned_rules(),
            }
        }
    }
}

/// Whether the app that armed the live rules still runs; `None` without a
/// lockdown on record, or when the record does not name the app.
#[cfg(target_os = "macos")]
fn rules_owner_alive() -> Option<bool> {
    pf_owner()
        .filter(|(_, pid)| *pid > 0)
        .map(|(_, pid)| pid_alive(pid))
}

/// Give the network back after the app that armed the rules died without
/// doing so. A failure is tried again at the next check.
#[cfg(target_os = "macos")]
fn lift_abandoned_rules() {
    let _deadline = FirewallDeadline::begin();
    let Ok(_guard) = acquire_firewall(&FIREWALL_LOCK) else {
        return;
    };
    // Read again under the lock: a new session may have armed meanwhile.
    if rules_owner_alive() != Some(false) {
        return;
    }
    match pfctl_disable().and_then(|()| remove_pf_owner()) {
        Ok(()) => eprintln!("AMS helper: the app is gone; its network rules were lifted"),
        Err(error) => eprintln!("AMS helper: could not lift rules left behind: {error}"),
    }
}

/// Whether an app still answers for the live rules; `None` without a lockdown on
/// record, or when the record does not name the app (it is from an older helper).
#[cfg(target_os = "linux")]
fn rules_owner_alive() -> Option<bool> {
    owner_alive(read_marker(), client_running)
}

#[cfg(target_os = "linux")]
fn owner_alive(
    state: MarkerState,
    client_running: impl FnOnce(Option<u32>) -> bool,
) -> Option<bool> {
    let MarkerState::Present(marker) = state else {
        return None;
    };
    // The same person's app may just be starting again, and then puts things in
    // order itself. Another person's app has no part in these rules.
    let user = marker.user;
    marker
        .owner
        .map(|owner| !owner.gone() || client_running(user))
}

/// Whether an AMS Access app runs for this person, or for anybody when it is not
/// known whose lockdown it was.
#[cfg(target_os = "linux")]
fn client_running(user: Option<u32>) -> bool {
    // Without the list nothing is known, and unknown is not gone.
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return true;
    };
    processes
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<libc::pid_t>().ok())
        .filter(|pid| user.is_none() || user_of(*pid) == user)
        // One that ended a moment ago, or a thread of the kernel, has no program.
        .any(|pid| check_client(pid).is_ok())
}

/// Give the network back after the app that put the rules up died without doing
/// so. A failure is tried again at the next check.
#[cfg(target_os = "linux")]
fn lift_abandoned_rules() {
    let _deadline = FirewallDeadline::begin();
    let Ok(_guard) = acquire_firewall(&FIREWALL_LOCK) else {
        return;
    };
    // Read again under the lock: a new session may have started meanwhile.
    if rules_owner_alive() != Some(false) {
        return;
    }
    let MarkerState::Present(marker) = read_marker() else {
        return;
    };
    match lift(marker) {
        Ok(()) => eprintln!("AMS helper: the app is gone; its network rules were lifted"),
        Err(error) => eprintln!("AMS helper: could not lift rules left behind: {error}"),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn rules_owner_alive() -> Option<bool> {
    None
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn lift_abandoned_rules() {}

/// The listening socket launchd created from the plist's `Listeners` entry,
/// when launchd started this process for it.
#[cfg(target_os = "macos")]
fn launchd_listener() -> Option<UnixListener> {
    use std::os::fd::FromRawFd;
    extern "C" {
        fn launch_activate_socket(
            name: *const libc::c_char,
            fds: *mut *mut libc::c_int,
            count: *mut libc::size_t,
        ) -> libc::c_int;
    }
    let mut fds: *mut libc::c_int = std::ptr::null_mut();
    let mut count: libc::size_t = 0;
    let status = unsafe { launch_activate_socket(c"Listeners".as_ptr(), &mut fds, &mut count) };
    if status != 0 || fds.is_null() {
        return None;
    }
    let listener = (count > 0).then(|| unsafe { UnixListener::from_raw_fd(*fds) });
    unsafe { libc::free(fds.cast()) };
    listener
}

/// Pick the socket path to bind. On Linux prefer /run, fall back to /var/run if
/// its parent directory is missing.
fn bind_socket_path() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if std::path::Path::new("/run").is_dir() {
            SOCKET_PATH
        } else {
            SOCKET_PATH_FALLBACK
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        SOCKET_PATH
    }
}

/// Lock the socket down so only root (and, on macOS, the staff-group user
/// session app, which is then PID-authorized) can talk to it.
fn secure_socket(socket_path: &str) {
    #[cfg(target_os = "macos")]
    {
        // The socket is reachable by interactive users, but each accepted peer
        // is checked against the root-installed app executable path before any
        // command runs (see authorize_client).
        let _ = std::fs::set_permissions(socket_path, PermissionsExt::from_mode(0o660));
        let _ = command_output(
            Command::new("/usr/sbin/chown").args(["root:staff", socket_path]),
            None,
        );
    }
    #[cfg(target_os = "linux")]
    {
        // 0666, root-owned. The helper runs as root and owns the socket, but the
        // unprivileged user-session app must be able to connect() before the
        // SO_PEERCRED + pinned-exe check in authorize_client can run. A 0600
        // socket EACCESes that connect() in the kernel, so the peer check, the
        // REAL gate, would never execute and no client could ever talk to the
        // helper. 0666 lets any local process connect; only the root-pinned
        // client binary is then actually authorized (mirrors the macOS 0660
        // socket, which likewise relies on the per-connection peer check).
        let _ = std::fs::set_permissions(socket_path, PermissionsExt::from_mode(0o666));
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = std::fs::set_permissions(socket_path, PermissionsExt::from_mode(0o600));
    }
}

fn admit_client(
    stream: &UnixStream,
    connections: &Arc<ConnectionLimiter>,
    authorize: impl FnOnce(&UnixStream) -> Result<(), String>,
) -> Option<ConnectionPermit> {
    authorize(stream).ok()?;
    let permit = connections.try_acquire();
    if permit.is_none() {
        // A small nonblocking reply to an authenticated peer. The accept loop
        // never waits for it, and no request has been read or dispatched.
        if stream.set_nonblocking(true).is_ok() {
            let _ = (&*stream).write_all(b"{\"ok\":false,\"error\":\"helper_busy\"}\n");
        }
    }
    permit
}

fn handle_client(stream: UnixStream) {
    // Before the check of its program, so that both speak of the same process.
    let caller = caller_of(&stream);
    serve_client(stream, REQUEST_TIMEOUT, authorize_client, |request| {
        dispatch(request, caller)
    });
}

/// The process that connected, by the socket and never by the request. Taken as
/// soon as it connects: its number may belong to another program later.
#[cfg(target_os = "linux")]
type Caller = Option<Owner>;
/// 0 when it is not known.
#[cfg(target_os = "macos")]
type Caller = libc::pid_t;
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
type Caller = ();

#[cfg(target_os = "linux")]
fn caller_of(stream: &UnixStream) -> Caller {
    peer_pid(stream).ok().and_then(Owner::of)
}
#[cfg(target_os = "macos")]
fn caller_of(stream: &UnixStream) -> Caller {
    peer_pid(stream).unwrap_or(0)
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn caller_of(_stream: &UnixStream) -> Caller {}

/// Authorization precedes request reads and dispatch. Callbacks allow tests to
/// exercise framing/lifecycle without inspecting real peers or running firewall
/// commands. OS socket deadlines cover both authorized and denied peers.
fn serve_client(
    stream: UnixStream,
    request_timeout: Duration,
    authorize: impl FnOnce(&UnixStream) -> Result<(), String>,
    mut execute: impl FnMut(&str) -> String,
) {
    if stream.set_read_timeout(Some(request_timeout)).is_err()
        || stream.set_write_timeout(Some(WRITE_TIMEOUT)).is_err()
    {
        return;
    }
    let mut writer = match stream.try_clone() {
        Ok(writer) => writer,
        Err(e) => {
            eprintln!("AMS helper stream clone error: {e}");
            return;
        }
    };
    if let Err(e) = authorize(&stream) {
        let _ = writeln!(writer, "{}", json_err(&e));
        return;
    }
    let mut reader = BufReader::new(stream);
    let until = Instant::now() + CONNECTION_LIFETIME;
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        match read_request(&mut reader, request_timeout.min(left)) {
            Ok(Some(line)) => {
                let response = execute(&line);
                if writeln!(writer, "{response}").is_err() {
                    break;
                }
            }
            Ok(None) => break,
            Err(error) => {
                // Do not echo attacker-controlled bytes or keep consuming an
                // oversized frame. Discard the connection after one error.
                let _ = writeln!(writer, "{}", json_err(&error.to_string()));
                break;
            }
        }
    }
}

/// Read one complete newline-delimited request with bounded allocation and a
/// total framing deadline. Resetting only an idle timeout would allow a peer
/// sending one byte at a time to retain its slot indefinitely.
fn read_request(
    reader: &mut BufReader<UnixStream>,
    timeout: Duration,
) -> std::io::Result<Option<String>> {
    let deadline = Instant::now() + timeout;
    let mut line = Vec::new();
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero())
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "request timed out")
            })?;
        if let Err(error) = reader.get_ref().set_read_timeout(Some(remaining)) {
            // macOS can return EINVAL after the peer has finished writing and
            // disconnected, even while unread bytes remain queued. Continue
            // so those bytes still reach the framing/size checks below. A read
            // from that disconnected socket cannot wait for more peer data;
            // production streams also retain serve_client's initial bounded
            // timeout if this narrower deadline update fails.
            if error.kind() != std::io::ErrorKind::InvalidInput {
                return Err(error);
            }
        }
        let available = match reader.fill_buf() {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "incomplete request",
                ))
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |position| position + 1);
        if line.len() + count > MAX_REQUEST_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "request exceeds size limit",
            ));
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count);
        if newline.is_some() {
            line.pop(); // newline
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return String::from_utf8(line).map(Some).map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "request is not UTF-8")
            });
        }
    }
}

// ── Authorization ─────────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
fn authorize_client(stream: &UnixStream) -> Result<(), String> {
    let expected = std::fs::read_to_string(CLIENT_CONFIG_PATH)
        .map_err(|e| format!("read client config: {e}"))?
        .trim()
        .to_string();
    if expected.is_empty() {
        return Err("client config is empty".to_string());
    }

    let pid = peer_pid(stream)?;
    let actual = pid_path(pid)?;
    if actual != expected {
        return Err("unauthorized client".to_string());
    }
    peer_signature::verify(stream)
}

/// Code-signature check of the connected client. Enforced only when this
/// helper is itself team-signed (release builds); an ad-hoc local build keeps
/// the path check alone so it can be tested against a local backend.
#[cfg(target_os = "macos")]
mod peer_signature {
    use std::ffi::{c_char, c_void, CString};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;
    use std::ptr::null;
    use std::sync::OnceLock;

    type CFTypeRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const SIGNING_INFORMATION: u32 = 1 << 1;
    const LOCAL_PEERTOKEN: libc::c_int = 6;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFRelease(cf: CFTypeRef);
        fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, len: isize) -> CFTypeRef;
        fn CFDictionaryCreate(
            alloc: CFTypeRef,
            keys: *const CFTypeRef,
            values: *const CFTypeRef,
            count: isize,
            key_callbacks: *const u8,
            value_callbacks: *const u8,
        ) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFStringCreateWithCString(alloc: CFTypeRef, text: *const c_char, enc: u32) -> CFTypeRef;
        fn CFStringGetCString(text: CFTypeRef, buf: *mut c_char, size: isize, enc: u32) -> bool;
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributeAudit: CFTypeRef;
        static kSecCodeInfoTeamIdentifier: CFTypeRef;
        fn SecCodeCopySelf(flags: u32, code: *mut CFTypeRef) -> i32;
        fn SecCodeCopySigningInformation(code: CFTypeRef, flags: u32, info: *mut CFTypeRef) -> i32;
        fn SecCodeCopyGuestWithAttributes(
            host: CFTypeRef,
            attributes: CFTypeRef,
            flags: u32,
            guest: *mut CFTypeRef,
        ) -> i32;
        fn SecRequirementCreateWithString(
            text: CFTypeRef,
            flags: u32,
            requirement: *mut CFTypeRef,
        ) -> i32;
        fn SecCodeCheckValidity(code: CFTypeRef, flags: u32, requirement: CFTypeRef) -> i32;
    }

    /// This helper's own team ID; `None` when it is ad-hoc signed.
    fn own_team() -> Option<&'static str> {
        static TEAM: OnceLock<Option<String>> = OnceLock::new();
        TEAM.get_or_init(|| unsafe {
            let mut code: CFTypeRef = null();
            if SecCodeCopySelf(0, &mut code) != 0 || code.is_null() {
                return None;
            }
            let mut info: CFTypeRef = null();
            let rc = SecCodeCopySigningInformation(code, SIGNING_INFORMATION, &mut info);
            CFRelease(code);
            if rc != 0 || info.is_null() {
                return None;
            }
            let team = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
            let mut buf = [0 as c_char; 64];
            let found = !team.is_null()
                && CFGetTypeID(team) == CFStringGetTypeID()
                && CFStringGetCString(team, buf.as_mut_ptr(), buf.len() as isize, UTF8);
            CFRelease(info);
            let team = found.then(|| {
                std::ffi::CStr::from_ptr(buf.as_ptr())
                    .to_string_lossy()
                    .into_owned()
            })?;
            // Team IDs are short alphanumerics; anything else never reaches
            // the requirement text.
            (!team.is_empty() && team.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(team)
        })
        .as_deref()
    }

    pub(super) fn verify(stream: &UnixStream) -> Result<(), String> {
        match own_team() {
            Some(team) => check(stream, team),
            None => Ok(()),
        }
    }

    /// The peer, identified by its audit token (not a pid that can be reused
    /// or exec'd over), must be signed by `team` under an Apple-issued chain.
    fn check(stream: &UnixStream, team: &str) -> Result<(), String> {
        let mut token = [0u8; 32];
        let mut len = token.len() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                0,
                LOCAL_PEERTOKEN,
                token.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if rc != 0 || len as usize != token.len() {
            return Err("unable to identify client code".to_string());
        }
        let requirement = CString::new(format!(
            "anchor apple generic and certificate leaf[subject.OU] = \"{team}\""
        ))
        .map_err(|_| "invalid team identifier".to_string())?;
        unsafe {
            let data = CFDataCreate(null(), token.as_ptr(), token.len() as isize);
            if data.is_null() {
                return Err("unable to identify client code".to_string());
            }
            let keys = [kSecGuestAttributeAudit];
            let values = [data];
            let attributes = CFDictionaryCreate(
                null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            );
            CFRelease(data);
            if attributes.is_null() {
                return Err("unable to identify client code".to_string());
            }
            let mut guest: CFTypeRef = null();
            let rc = SecCodeCopyGuestWithAttributes(null(), attributes, 0, &mut guest);
            CFRelease(attributes);
            if rc != 0 || guest.is_null() {
                return Err("unable to identify client code".to_string());
            }
            let text = CFStringCreateWithCString(null(), requirement.as_ptr(), UTF8);
            let mut parsed: CFTypeRef = null();
            let created =
                !text.is_null() && SecRequirementCreateWithString(text, 0, &mut parsed) == 0;
            if !text.is_null() {
                CFRelease(text);
            }
            let valid = created && !parsed.is_null() && SecCodeCheckValidity(guest, 0, parsed) == 0;
            if !parsed.is_null() {
                CFRelease(parsed);
            }
            CFRelease(guest);
            if valid {
                Ok(())
            } else {
                Err("unauthorized client: not signed by this helper's team".to_string())
            }
        }
    }
}

/// Linux peer authorization via SO_PEERCRED.
///
/// The kernel stamps every Unix-socket peer with the credentials it had at
/// `connect(2)` time (`struct ucred { pid, uid, gid }`), which the connecting
/// process cannot forge. We:
///   1. Require readable credentials, refuse the connection if the kernel
///      cannot give us a ucred (should never happen for AF_UNIX, but if it does
///      we fail closed rather than open).
///   2. Resolve the peer's executable via `readlink /proc/<pid>/exe`.
///      - If a root-written `CLIENT_CONFIG_PATH` exists (written by
///        `install_network_helper` for stable installs), require the peer's
///        FULL resolved path to equal the pinned path, macOS parity, the strong
///        mode. A mismatch fails closed (we do NOT silently downgrade to the
///        basename check, or pinning would be pointless).
///      - If the config is ABSENT (ephemeral installs such as AppImage, whose
///        mount path changes every run, so a pinned path could not be honored),
///        fall back to requiring the exe BASENAME to be the AMS Access binary.
///
/// Honest residual weakness in the fallback (no-config) mode: a local process
/// whose exe basename matches `EXPECTED_CLIENT_BASENAMES` on the same host could
/// impersonate the client. Linux permits user-session clients to connect at
/// the filesystem layer; that fallback therefore relies on the basename check.
/// Pinning a stable executable path removes this particular fallback weakness.
#[cfg(target_os = "linux")]
fn peer_pid(stream: &UnixStream) -> Result<libc::pid_t, String> {
    #[repr(C)]
    struct Ucred {
        pid: libc::pid_t,
        uid: libc::uid_t,
        gid: libc::gid_t,
    }

    let mut cred = Ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<Ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut Ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 || cred.pid <= 0 {
        return Err("unable to read peer credentials".to_string());
    }
    Ok(cred.pid)
}

#[cfg(target_os = "linux")]
fn authorize_client(stream: &UnixStream) -> Result<(), String> {
    check_client(peer_pid(stream)?)
}

/// Whether this process is the app the helper works for.
#[cfg(target_os = "linux")]
fn check_client(pid: libc::pid_t) -> Result<(), String> {
    // Expected basenames for the AMS Access client binary. `ams-access` is the
    // Cargo bin/product name; the dev binary and the packaged binary share it.
    const EXPECTED_CLIENT_BASENAMES: &[&str] = &["ams-access", "AMS Access"];

    // Resolve the peer executable. A dead/zombie peer or a hidden /proc (e.g.
    // hidepid=2 in a namespace) makes this unreadable → fail closed.
    let exe = std::fs::read_link(format!("/proc/{pid}/exe"))
        .map_err(|e| format!("resolve peer exe (/proc/{pid}/exe): {e}"))?;
    // `readlink` may append " (deleted)" if the binary was replaced after exec.
    let exe_path = exe.to_string_lossy().replace(" (deleted)", "");

    // Strong mode: a pinned absolute path was installed → require an exact match.
    if let Ok(pinned) = std::fs::read_to_string(CLIENT_CONFIG_PATH) {
        let pinned = pinned.trim();
        if !pinned.is_empty() {
            return if exe_path == pinned {
                Ok(())
            } else {
                Err(format!(
                    "unauthorized client: peer exe {exe_path:?} does not match pinned client path {pinned:?}"
                ))
            };
        }
    }

    // Fallback mode (no pinned path): basename allowlist.
    let basename = std::path::Path::new(&exe_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if EXPECTED_CLIENT_BASENAMES
        .iter()
        .any(|expected| basename == *expected)
    {
        Ok(())
    } else {
        Err(format!(
            "unauthorized client: peer exe basename {basename:?} not in allowlist"
        ))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn authorize_client(_stream: &UnixStream) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "macos")]
fn peer_pid(stream: &UnixStream) -> Result<libc::pid_t, String> {
    const LOCAL_PEERPID: libc::c_int = 2;

    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            0,
            LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };

    if rc == 0 && pid > 0 {
        Ok(pid)
    } else {
        Err("unable to identify client process".to_string())
    }
}

#[cfg(target_os = "macos")]
fn pid_path(pid: libc::pid_t) -> Result<String, String> {
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    extern "C" {
        fn proc_pidpath(
            pid: libc::c_int,
            buffer: *mut libc::c_void,
            buffersize: u32,
        ) -> libc::c_int;
    }

    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
    let len = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if len <= 0 {
        return Err("unable to resolve client process path".to_string());
    }
    buf.truncate(len as usize);
    String::from_utf8(buf).map_err(|_| "client process path is not utf-8".to_string())
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

fn dispatch(json: &str, caller: Caller) -> String {
    let _deadline = FirewallDeadline::begin();
    match serde_json::from_str::<Request>(json.trim()) {
        Ok(Request::Ping) => json_ok(),
        #[cfg(target_os = "linux")]
        Ok(Request::PingV2) => json_ok(),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Ok(Request::PingProtocol { protocol }) if protocol <= PROTOCOL => json_ok(),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Ok(Request::PingProtocol { .. }) => json_err("unsupported protocol"),
        Ok(Request::Enable {
            ips,
            resolvers,
            #[cfg(target_os = "macos")]
            relays,
            token,
        }) => {
            #[cfg(target_os = "macos")]
            let result = firewall_enable(&ips, &resolvers, &relays, &token, caller);
            #[cfg(not(target_os = "macos"))]
            let result = firewall_enable(&ips, &resolvers, &token, caller);
            match result {
                Ok(()) => json_ok(),
                Err(e) => json_err(&e),
            }
        }
        Ok(Request::Disable { token }) => {
            let result = firewall_disable(&token, caller);
            match result {
                Ok(()) => json_ok(),
                Err(e) => json_err(&e),
            }
        }
        #[cfg(target_os = "macos")]
        Ok(Request::Check) => match firewall_check() {
            Ok(()) => json_ok(),
            Err(e) => json_err(&e),
        },
        #[cfg(target_os = "linux")]
        Ok(Request::Check {
            token,
            ips,
            resolvers,
        }) => match firewall_check(&token, caller, ips.as_deref(), &resolvers) {
            Ok(()) => json_ok(),
            Err(e) => json_err(&e),
        },
        Err(e) => json_err(&format!("invalid request: {e}")),
    }
}

/// Root-only record of the token that armed the live rules: this start of the
/// Mac, then the token and the app. pf rules do not survive a reboot, so
/// neither does the claim.
#[cfg(target_os = "macos")]
const OWNER_PATH: &str = "/private/var/run/ams-proctor.owner";

/// The token holding this boot's rules and the pid of the app that armed
/// them; `None` when nothing claims them.
#[cfg(target_os = "macos")]
fn pf_owner() -> Option<(String, libc::pid_t)> {
    let recorded = std::fs::read_to_string(OWNER_PATH).ok()?;
    let mut lines = recorded.lines();
    let boot = lines.next()?;
    let token = lines.next()?.trim();
    let pid = lines
        .next()
        .and_then(|p| p.trim().parse().ok())
        .unwrap_or(0);
    (same_boot(boot, &boot_session()) && !token.is_empty()).then(|| (token.to_string(), pid))
}

/// Root may signal any live process, so only ESRCH means it is gone.
#[cfg(target_os = "macos")]
fn pid_alive(pid: libc::pid_t) -> bool {
    let signalled = unsafe { libc::kill(pid, 0) } == 0;
    signalled || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(target_os = "macos")]
fn write_pf_owner(token: &str, pid: Caller) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = format!("{OWNER_PATH}.tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("write lockdown owner: {e}"))?;
    file.write_all(format!("{}\n{token}\n{pid}", boot_session()).as_bytes())
        .and_then(|()| std::fs::rename(&tmp, OWNER_PATH))
        .map_err(|e| format!("write lockdown owner: {e}"))
}

/// Only the session that armed the rules may change or lift them, unless the
/// app that armed them has exited: then a restore without its token (its
/// marker lost or deleted) can still lift them instead of waiting for a reboot.
#[cfg(target_os = "macos")]
fn check_pf_owner(token: &str) -> Result<(), String> {
    match pf_owner() {
        Some((owner, pid)) if owner != token && (pid <= 0 || pid_alive(pid)) => {
            Err("unauthorized: token mismatch".to_string())
        }
        _ => Ok(()),
    }
}

#[cfg(target_os = "macos")]
fn firewall_enable(
    ips: &[String],
    resolvers: &[String],
    relays: &[String],
    token: &str,
    caller: Caller,
) -> Result<(), String> {
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    check_pf_owner(token)?;
    // Resolvers are DNS-only and relays TURN-only. The client also lists them
    // in `ips` so an older helper keeps them; here they leave the all-ports table.
    let dns = pf_addresses(resolvers, "resolver")?;
    let relays = pf_addresses(relays, "relay")?;
    let ips = pf_api_addresses(pf_addresses(ips, "allowed")?, &dns, &relays)?;
    // Claim first, so rules that land are never left unclaimed. An older
    // client sends no token and keeps the previous, unclaimed behaviour.
    if !token.is_empty() {
        write_pf_owner(token, caller)?;
    }
    pfctl_enable(&ips, &dns, &relays)
}

#[cfg(target_os = "macos")]
fn firewall_disable(token: &str, _caller: Caller) -> Result<(), String> {
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    check_pf_owner(token)?;
    pfctl_disable()?;
    remove_pf_owner()
}

/// Rules that are loaded prove nothing: another program can switch pf off, or put
/// main rules in place that never lead to ours. An error that begins with one of
/// the names in `enforcement` says what is wrong; any other means that nothing is
/// known. Starts pfctl twice, and a third time only when something looks wrong.
#[cfg(target_os = "macos")]
fn firewall_check() -> Result<(), String> {
    use crate::enforcement::{
        counted, leads_to_ours, packets_left, send_probes, switched_off, Counted, History, Look,
        BYPASSED, NOT_ENFORCED, UNCONFIRMED,
    };
    static HISTORY: std::sync::Mutex<History> = std::sync::Mutex::new(History::new());
    // The rules must not change between two questions.
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    let ask = |args: &[&str]| -> Result<String, String> {
        let out = command_output(Command::new(PFCTL).args(args), None)
            .map_err(|e| format!("pfctl {args:?}: {e}"))?;
        if !out.status.success() {
            return Err(format!("pfctl {args:?} failed"));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    };
    if switched_off(&ask(&["-s", "info"])?) {
        return Err(format!("{NOT_ENFORCED}pf is switched off"));
    }
    let total = match counted(&ask(&["-a", ANCHOR, "-v", "-s", "rules"])?) {
        Counted::NoRules => {
            return Err(format!("{NOT_ENFORCED}the exam rules are no longer in pf"))
        }
        Counted::Unknown => return Ok(()),
        Counted::Total(total) => total,
    };
    let Some(left) = packets_left() else {
        return Ok(());
    };
    // The next look sees what became of them.
    let sent = send_probes();
    let look = Look { total, left, sent };
    let silent = HISTORY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .silent(look);
    if !silent {
        return Ok(());
    }
    match ask(&["-s", "rules"]) {
        Ok(main) if !leads_to_ours(&main) => Err(format!(
            "{BYPASSED}the main rules of this Mac do not lead to the exam rules"
        )),
        _ => Err(format!(
            "{UNCONFIRMED}packets leave this Mac, but the exam rules count none"
        )),
    }
}

#[cfg(target_os = "macos")]
fn remove_pf_owner() -> Result<(), String> {
    match std::fs::remove_file(OWNER_PATH) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("network restored but owner cleanup failed: {e}"))
        }
        _ => Ok(()),
    }
}

static FIREWALL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn acquire_firewall(lock: &std::sync::Mutex<()>) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    match lock.try_lock() {
        Ok(guard) => Ok(guard),
        Err(std::sync::TryLockError::WouldBlock) => Err("helper_busy".into()),
        // A prior worker panic must not permanently prevent explicit recovery.
        // Each transaction re-reads its durable marker and verifies OS results.
        Err(std::sync::TryLockError::Poisoned(error)) => Ok(error.into_inner()),
    }
}

/// Marker-first enable: persist intent, then apply. A crash between the two
/// leaves a marker → next startup re-applies (fail-closed). An apply failure
/// goes back to the lockdown this client already had, if any; otherwise it
/// persists cleanup intent and retains the recovery capability.
#[cfg(target_os = "linux")]
fn firewall_enable(
    ips: &[String],
    resolvers: &[String],
    token: &str,
    caller: Caller,
) -> Result<(), String> {
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    validate_linux_enable_input(ips, resolvers, token)?;
    let state = read_marker();
    check_not_held(&state, token, caller, Owner::gone)?;
    // Rules that nobody answers for would stay after the exam.
    let owner = caller
        .filter(|caller| !caller.gone())
        .ok_or("the app that asked for the network lockdown is gone")?;
    let live = live_lockdown(state, token);
    let marker = Marker {
        disabling: false,
        token: token.to_string(),
        ips: ips.to_vec(),
        resolvers: resolvers.to_vec(),
        owner: Some(owner),
        user: user_of(owner.pid),
    };
    write_marker(&marker).map_err(|e| format!("write marker: {e}"))?;

    if let Err(e) = iptables_enable(ips, resolvers) {
        if let Some(live) = live {
            // An exam is running under the old rules: never open the network
            // because a change to them failed. A restart applies them again.
            write_marker(&live).map_err(|journal| format!("{e}; write marker: {journal}"))?;
            return Err(match iptables_enable(&live.ips, &live.resolvers) {
                Ok(()) => e,
                Err(again) => format!("{e}; old rules: {again}"),
            });
        }
        // No rules of ours were up before, so none may stay.
        let _ = iptables_disable();
        // The deadline may have stopped rollback midway. Preserve the token
        // and cleanup intent; never hide potentially surviving kernel rules.
        let mut cleanup = marker;
        cleanup.disabling = true;
        if let Err(journal) = write_marker(&cleanup) {
            return Err(format!("{e}; could not persist cleanup intent: {journal}"));
        }
        return Err(e);
    }
    Ok(())
}

/// The lockdown that this client has up right now, by its marker.
#[cfg(target_os = "linux")]
fn live_lockdown(state: MarkerState, token: &str) -> Option<Marker> {
    match state {
        MarkerState::Present(marker) if !marker.disabling && marker.token == token => Some(marker),
        _ => None,
    }
}

/// Whether the lockdown of the app behind `token` is in the firewall as it was
/// loaded, for the addresses that the app expects. Other programs reset the
/// firewall without knowing of it. The app puts the rules back with an `enable`,
/// which decides again who may.
#[cfg(target_os = "linux")]
fn firewall_check(
    token: &str,
    caller: Caller,
    ips: Option<&[String]>,
    resolvers: &[String],
) -> Result<(), String> {
    use crate::chain_check::{check, NOT_ENFORCED};
    // The rules must not change between two questions.
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    let state = read_marker();
    check_not_held(&state, token, caller, Owner::gone)?;
    if state == MarkerState::Corrupt {
        return Err("lock state unreadable".into());
    }
    let Some(live) = live_lockdown(state, token) else {
        return Err(format!(
            "{NOT_ENFORCED}the network helper has no record of the exam rules"
        ));
    };
    if let Some(ips) = ips {
        if !same_destinations((&live.ips, &live.resolvers), (ips, resolvers))? {
            return Err(format!(
                "{NOT_ENFORCED}the rules in the firewall let through other addresses than the exam asked for"
            ));
        }
    }
    let look = |bin, loaded: &Mutex<Option<Vec<String>>>| {
        let loaded = loaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        check(&list_rules(bin)?, CHAIN, loaded.as_deref())
    };
    let v4 = look(IPTABLES, &LOADED_V4);
    let v6 = if should_build_v6_chain(ipv6_stack_present()) {
        look(IP6TABLES, &LOADED_V6)
    } else {
        Ok(())
    };
    // The worse of the two is the answer.
    match (&v4, &v6) {
        (_, Err(error)) if v4.is_ok() || error.starts_with(NOT_ENFORCED) => v6,
        _ => v4,
    }
}

/// Token-gated restore. Journal cleanup intent before mutation and clear the
/// marker only after verified teardown. Restart retries cleanup, never reapply.
#[cfg(target_os = "linux")]
fn firewall_disable(token: &str, caller: Caller) -> Result<(), String> {
    let _guard = acquire_firewall(&FIREWALL_LOCK)?;
    let state = read_marker();
    check_not_held(&state, token, caller, Owner::gone)?;
    let stored = match &state {
        MarkerState::Present(m) => Some(m),
        MarkerState::Absent => None,
        // Unreadable lock: cannot authorize, leave rules in place (fail-closed).
        MarkerState::Corrupt => return Err("disable refused: lock state unreadable".to_string()),
    };
    match authorize_disable(stored, token, Owner::gone) {
        DisableDecision::NoOp => iptables_disable(),
        DisableDecision::Reject => Err("unauthorized disable: token mismatch".to_string()),
        DisableDecision::Proceed => lift(stored.expect("authorized marker exists").clone()),
    }
}

/// End the lockdown on record. Call it with `FIREWALL_LOCK` held.
#[cfg(target_os = "linux")]
fn lift(mut marker: Marker) -> Result<(), String> {
    marker.disabling = true;
    write_marker(&marker).map_err(|error| format!("persist cleanup intent: {error}"))?;
    finish_cleanup(iptables_disable, remove_marker)
}

#[cfg(target_os = "linux")]
fn finish_cleanup(
    cleanup: impl FnOnce() -> Result<(), String>,
    clear: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    cleanup()?;
    clear()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn firewall_enable(
    _ips: &[String],
    _resolvers: &[String],
    _token: &str,
    _caller: Caller,
) -> Result<(), String> {
    Err("network lockdown not supported on this platform".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn firewall_disable(_token: &str, _caller: Caller) -> Result<(), String> {
    Ok(())
}

fn json_ok() -> String {
    serde_json::to_string(&Response {
        ok: true,
        error: None,
    })
    .unwrap_or_else(|_| r#"{"ok":true}"#.to_string())
}

fn json_err(msg: &str) -> String {
    serde_json::to_string(&Response {
        ok: false,
        error: Some(msg),
    })
    .unwrap_or_else(|_| r#"{"ok":false,"error":"serialization failed"}"#.to_string())
}

// ── macOS firewall (pfctl) ────────────────────────────────────────────────────

/// Every link-local address. The kernel writes the number of the interface into
/// such an address and, in the sources of macOS 11, 12 and the current one,
/// takes it out before pf sees an outgoing packet. The range matches either way.
#[cfg(any(target_os = "macos", test))]
const LINK_LOCAL: &str = "fe80::/10";

/// The addresses of a table, each once, in pf's own notation.
#[cfg(any(target_os = "macos", test))]
fn pf_addresses(raw_ips: &[String], kind: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for raw in raw_ips {
        let entry = match raw.parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V6(ip)) if ip.segments()[0] & 0xffc0 == 0xfe80 => {
                LINK_LOCAL.to_string()
            }
            Ok(ip) => ip.to_string(),
            Err(_) => return Err(format!("invalid {kind} IP: {raw}")),
        };
        if !out.contains(&entry) {
            out.push(entry);
        }
    }
    Ok(out)
}

/// What is reachable on every port: neither the DNS servers and relays, which
/// clients list here as well, nor anything on the local link.
#[cfg(any(target_os = "macos", test))]
fn pf_api_addresses(
    mut ips: Vec<String>,
    dns: &[String],
    relays: &[String],
) -> Result<Vec<String>, String> {
    ips.retain(|ip| ip != LINK_LOCAL && !dns.contains(ip) && !relays.contains(ip));
    if ips.is_empty() {
        return Err("no addresses available for lockdown allowlist".to_string());
    }
    Ok(ips)
}

#[cfg(target_os = "macos")]
fn pfctl_load_anchor(anchor: &str, rules: &str) -> Result<(), String> {
    let out = command_output(
        Command::new(PFCTL).args(["-a", anchor, "-f", "-"]),
        Some(rules.as_bytes()),
    )
    .map_err(|e| format!("pfctl -f: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

/// The anchor's rules. Pure text, so any platform's tests can check it.
#[cfg(any(target_os = "macos", test))]
fn pf_rules(ips: &[String], dns: &[String], relays: &[String]) -> String {
    let table = |name: &str, ips: &[String]| {
        if ips.is_empty() {
            format!("table <{name}> persist")
        } else {
            format!("table <{name}> persist {{ {} }}", ips.join(", "))
        }
    };
    let allowed_table = table("ams_allowed", ips);
    let dns_table = table("ams_dns", dns);
    let relay_table = table("ams_relay", relays);

    // The relay ports match the server's TURN URLs: turn:…:3478?transport=udp
    // and turns:…:443?transport=tcp.
    //
    // A stateful pass rule matches TCP only from its first packet (pf.conf(5):
    // "flags S/SA is applied by default"), so on its own it would block the
    // connections to the API that were open before lockdown. The `no state`
    // rule after it passes the packets of those connections. For the same reason
    // the rule for this Mac itself (lo0) keeps no state: programs that talk to
    // each other over an open connection would stop getting answers.
    //
    // IPv6 is held to the same tables. Some networks have IPv6 DNS servers only
    // or no IPv4 at all (NAT64, as behind some phone hotspots).
    //
    // IPv6 needs messages of its own, all on the local link (RFC 4890, 4.4.1).
    // ICMPv6 133, 135 and 136 find the router and the neighbours. 131, 132 and 143
    // name the groups this Mac listens to; some switches pass on the router's
    // questions only to those. DHCPv6 hands out addresses and DNS servers on some
    // networks, and unlike the IPv4 broadcast it goes through pf.
    format!(
        "{allowed_table}\n\
         {dns_table}\n\
         {relay_table}\n\
         pass out quick on lo0 all no state\n\
         pass out quick inet6 proto icmp6 all icmp6-type {{ 131, 132, 133, 135, 136, 143 }} no state\n\
         pass out quick inet6 proto udp from any port 546 to ff02::1:2 port 547 no state\n\
         pass out quick proto {{ udp tcp }} to <ams_dns> port 53\n\
         pass out quick proto tcp to <ams_dns> port 853\n\
         pass out quick proto udp to <ams_relay> port 3478\n\
         pass out quick proto tcp to <ams_relay> port 443\n\
         pass out quick to <ams_allowed>\n\
         pass out quick proto tcp to <ams_allowed> no state\n\
         block out quick inet all\n\
         block out quick inet6 all\n"
    )
}

#[cfg(target_os = "macos")]
fn pfctl_enable(ips: &[String], dns: &[String], relays: &[String]) -> Result<(), String> {
    let enabled = command_output(Command::new(PFCTL).arg("-e"), None)
        .map_err(|error| format!("pfctl enable: {error}"))?;
    if !enabled.status.success()
        && !String::from_utf8_lossy(&enabled.stderr)
            .to_ascii_lowercase()
            .contains("already enabled")
    {
        return Err(format!(
            "pfctl enable failed: {}",
            String::from_utf8_lossy(&enabled.stderr).trim()
        ));
    }

    // macOS' stock pf.conf evaluates com.apple/* anchors. Loading under that
    // namespace avoids editing /etc/pf.conf while still making the rules active.
    // pfctl replaces rules and tables together, so a second load leaves no
    // moment without them, and a failed one leaves the old ones in force.
    pfctl_load_anchor(ANCHOR, &pf_rules(ips, dns, relays))
}

#[cfg(target_os = "macos")]
fn pfctl_disable() -> Result<(), String> {
    let mut errors = Vec::new();
    for anchor in [ANCHOR, LEGACY_ANCHOR, "com.amsaccess.proctor6"] {
        let flushed = command_output(Command::new(PFCTL).args(["-a", anchor, "-F", "all"]), None);
        // A missing/empty anchor is harmless only when a read confirms it has
        // no filter rules. Error text mentioning "anchor" is not confirmation.
        let verified = command_output(Command::new(PFCTL).args(["-a", anchor, "-sr"]), None);
        let empty = verified.as_ref().is_ok_and(|out| {
            out.status.success() && out.stdout.iter().all(u8::is_ascii_whitespace)
        });
        if !empty {
            errors.push(format!(
                "could not verify restoration of {anchor}: flush={flushed:?}; verify={verified:?}"
            ));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

// ── Linux firewall (iptables + ip6tables) ─────────────────────────────────────

/// How many seconds to wait for another program that is changing the firewall.
/// Without it the tools give up at once where they need a lock (`iptables-legacy`);
/// where they need none they ignore it.
#[cfg(target_os = "linux")]
const LOCK_WAIT: &str = "2";

#[cfg(target_os = "linux")]
fn run_tables(bin: &str, args: &[&str]) -> Result<std::process::Output, String> {
    command_output(Command::new(bin).args(["-w", LOCK_WAIT]).args(args), None)
        .map_err(|e| format!("{bin} {}: {e}", args.join(" ")))
}

/// Every rule of the filter table, in the words of the tool.
#[cfg(target_os = "linux")]
fn list_rules(bin: &str) -> Result<String, String> {
    let out = run_tables(bin, &["-S"])?;
    if !out.status.success() {
        return Err(format!("{bin}: cannot inspect firewall rules"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Our rules as each tool named them right after they were loaded, for `check`.
/// `None` when that is not known.
#[cfg(target_os = "linux")]
static LOADED_V4: Mutex<Option<Vec<String>>> = Mutex::new(None);
#[cfg(target_os = "linux")]
static LOADED_V6: Mutex<Option<Vec<String>>> = Mutex::new(None);

/// How often OUTPUT leads into our chain, from the output of `iptables -S`.
#[cfg(target_os = "linux")]
fn own_jumps(rules: &str) -> Result<usize, String> {
    let jumps = rules
        .lines()
        .filter(|line| *line == "-A OUTPUT -j AMS_PROCTOR")
        .count();
    if jumps > 64 {
        return Err("unexpected number of AMS firewall jumps; recovery required".into());
    }
    Ok(jumps)
}

/// Verify scoped chain removal. A failed command is not proof of absence.
#[cfg(target_os = "linux")]
fn teardown_chain(bin: &str) -> Result<(), String> {
    teardown_with(|args| run_tables(bin, args))
}

#[cfg(target_os = "linux")]
fn teardown_with(
    mut run: impl FnMut(&[&str]) -> Result<std::process::Output, String>,
) -> Result<(), String> {
    let initial = run(&["-S"])?;
    if !initial.status.success() {
        return Err("cannot inspect firewall rules".into());
    }
    let rules = String::from_utf8_lossy(&initial.stdout);
    for _ in 0..own_jumps(&rules)? {
        let result = run(&["-D", "OUTPUT", "-j", CHAIN])?;
        if !result.status.success() {
            return Err("could not detach AMS firewall chain".into());
        }
    }
    if rules.lines().any(|line| line == "-N AMS_PROCTOR") {
        for operation in ["-F", "-X"] {
            let result = run(&[operation, CHAIN])?;
            if !result.status.success() {
                return Err(format!("firewall cleanup {operation} failed"));
            }
        }
    }
    let final_rules = run(&["-S"])?;
    if !final_rules.status.success() {
        return Err("cannot verify firewall restoration".into());
    }
    if String::from_utf8_lossy(&final_rules.stdout)
        .lines()
        .any(|line| {
            line == "-N AMS_PROCTOR"
                || line
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .windows(2)
                    .any(|pair| matches!(pair[0], "-j" | "-g") && pair[1] == CHAIN)
        })
    {
        return Err("AMS firewall rules remain; retry restoring system settings".into());
    }
    Ok(())
}

/// What IPv6 needs on the local link to work at all (RFC 4890, 4.4.1), as
/// matches for `ip6tables`. No router passes any of it on.
///
/// - ICMPv6 133, 135 and 136 find the router and the neighbours. IPv4 does this
///   with ARP, which iptables never sees; without them the exam server becomes
///   unreachable as soon as the kernel has to look up the router again.
/// - ICMPv6 131, 132 and 143 say which groups this computer listens to. Some
///   switches pass the questions of the router on only to those who said so.
/// - DHCPv6, to the servers of this link. Some networks hand out addresses and
///   DNS servers with it. The first questions of IPv4 go past iptables; these
///   do not.
#[cfg(target_os = "linux")]
const IPV6_LOCAL_LINK: &[&str] = &[
    "-p ipv6-icmp --icmpv6-type 131",
    "-p ipv6-icmp --icmpv6-type 132",
    "-p ipv6-icmp --icmpv6-type 133",
    "-p ipv6-icmp --icmpv6-type 135",
    "-p ipv6-icmp --icmpv6-type 136",
    "-p ipv6-icmp --icmpv6-type 143",
    "-d ff02::1:2 -p udp --sport 546 --dport 547",
];

/// Put the AMS_PROCTOR chain into one table, allowing only the given
/// same-family IP strings, and make it the first rule of OUTPUT.
///
/// The kernel changes the whole table in one step, so a lockdown that is being
/// replaced never leaves a moment without rules. When this fails, the table is
/// as it was before.
#[cfg(target_os = "linux")]
fn replace_chain(bin: &str, allowed: &[&str], resolvers: &[&str]) -> Result<(), String> {
    let local_link = if bin == IP6TABLES {
        IPV6_LOCAL_LINK
    } else {
        &[]
    };
    let jumps = own_jumps(&list_rules(bin)?)?;
    let table = chain_table(allowed, resolvers, local_link, jumps);
    // Comes with `iptables` itself, in the same package. `--noflush` leaves
    // every rule that is not ours alone.
    let restore = format!("{bin}-restore");
    let out = command_output(
        Command::new(&restore)
            .arg("--noflush")
            .arg(format!("--wait={LOCK_WAIT}")),
        Some(table.as_bytes()),
    )
    .map_err(|error| format!("{restore}: {error}"))?;
    if !out.status.success() {
        return Err(format!(
            "{restore} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let rules = table.matches(&format!("\n-A {CHAIN} ")).count();
    let loaded = list_rules(bin)
        .ok()
        .and_then(|listing| crate::chain_check::as_loaded(&listing, CHAIN, rules));
    let record = if bin == IP6TABLES {
        &LOADED_V6
    } else {
        &LOADED_V4
    };
    *record
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = loaded;
    Ok(())
}

/// The change to the filter table, in the format of `iptables-restore`. Naming
/// the chain creates it, or empties the one of a lockdown before this.
/// `old_jumps`: how often OUTPUT leads into it already.
#[cfg(target_os = "linux")]
fn chain_table(
    allowed: &[&str],
    resolvers: &[&str],
    local_link: &[&str],
    old_jumps: usize,
) -> String {
    let mut lines = vec!["*filter".to_string(), format!(":{CHAIN} - [0:0]")];
    lines.extend((0..old_jumps).map(|_| format!("-D OUTPUT -j {CHAIN}")));
    lines.push(format!("-A {CHAIN} -o lo -j ACCEPT"));
    // Destination rules also match subsequent packets in connections that were
    // open before lockdown. A blanket ESTABLISHED rule would preserve every
    // unrelated pre-existing egress connection and bypass resolver port scope.
    for ip in allowed {
        lines.push(format!("-A {CHAIN} -d {ip} -j ACCEPT"));
    }
    // Resolvers get DNS ports ONLY, never a bare `-d` rule. Parsed-address
    // filtering removes them from `allowed`, including equivalent IPv6 forms.
    for ip in resolvers {
        for (proto, port) in [("udp", "53"), ("tcp", "53"), ("tcp", "853")] {
            lines.push(format!(
                "-A {CHAIN} -d {ip} -p {proto} --dport {port} -j ACCEPT"
            ));
        }
    }
    for matching in local_link {
        lines.push(format!("-A {CHAIN} {matching} -j ACCEPT"));
    }
    lines.push(format!("-A {CHAIN} -j DROP"));
    lines.push(format!("-I OUTPUT 1 -j {CHAIN}"));
    lines.push("COMMIT\n".to_string());
    lines.join("\n")
}

#[cfg(target_os = "linux")]
fn validate_linux_enable_input(
    ips: &[String],
    resolvers: &[String],
    token: &str,
) -> Result<(), String> {
    use std::collections::HashSet;
    use std::net::IpAddr;

    if token.is_empty() {
        return Err("enable requires a non-empty session token".to_string());
    }
    let mut destinations = HashSet::new();
    for raw in ips {
        destinations.insert(
            raw.parse::<IpAddr>()
                .map_err(|_| format!("invalid allowed IP: {raw}"))?,
        );
    }
    for raw in resolvers {
        destinations.insert(
            raw.parse::<IpAddr>()
                .map_err(|_| format!("invalid resolver IP: {raw}"))?,
        );
    }
    if destinations.is_empty() {
        return Err("empty allowlist: refusing to apply a near-total egress block".to_string());
    }
    if destinations.len() > MAX_ALLOWED_DESTINATIONS {
        return Err(format!(
            "allowlist exceeds {MAX_ALLOWED_DESTINATIONS} unique destinations"
        ));
    }
    Ok(())
}

/// Apply the outbound firewall for BOTH families. Each allowed IP string is
/// parsed and routed to iptables (v4) or ip6tables (v6); feeding a v6 literal to
/// the v4 binary errors, which is exactly the LX-4 bug we are fixing.
/// Split a mixed allowlist into (IPv4, IPv6) literals, deduping each family.
/// An unparseable entry is a hard error, never silently dropped, so a malformed
/// allowlist can't accidentally widen the firewall. Pure (no I/O) so it is unit
/// tested directly; `iptables_enable` is the only caller.
#[cfg(target_os = "linux")]
fn split_ip_families(ips: &[String]) -> Result<(Vec<String>, Vec<String>), String> {
    use std::net::IpAddr;

    let mut v4: Vec<String> = Vec::new();
    let mut v6: Vec<String> = Vec::new();
    for raw in ips {
        match raw.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => {
                let canonical = ip.to_string();
                if !v4.contains(&canonical) {
                    v4.push(canonical);
                }
            }
            Ok(IpAddr::V6(ip)) => {
                let canonical = ip.to_string();
                if !v6.contains(&canonical) {
                    v6.push(canonical);
                }
            }
            Err(_) => return Err(format!("invalid allowed IP: {raw}")),
        }
    }
    Ok((v4, v6))
}

/// True IFF the kernel IPv6 stack is loaded. `/proc/sys/net/ipv6` is created by
/// the kernel exactly when the `ipv6` module is present; it is absent on hosts
/// booted with `ipv6.disable=1` or built without IPv6. This is a robust, pure
/// (modulo the filesystem) signal, far more reliable than probing for the
/// `ip6tables` binary, which may exist while the stack itself is gone.
#[cfg(target_os = "linux")]
fn ipv6_stack_present() -> bool {
    std::path::Path::new("/proc/sys/net/ipv6").is_dir()
}

/// Pure decision: given whether the IPv6 stack is present, should we build the
/// v6 DROP chain? We build it whenever IPv6 is present, even with an empty v6
/// allow-list, so a dual-stack host that only allow-lists v4 IPs still blocks
/// all v6 egress. We skip ONLY when the stack is absent (nothing can leak).
/// Factored out so the branch logic is unit-testable without shelling out.
#[cfg(target_os = "linux")]
fn should_build_v6_chain(ipv6_present: bool) -> bool {
    ipv6_present
}

#[cfg(target_os = "linux")]
fn unrestricted_ips(ips: &[String], resolvers: &[String]) -> Result<Vec<String>, String> {
    use std::net::IpAddr;

    let resolvers: Vec<IpAddr> = resolvers
        .iter()
        .map(|raw| {
            raw.parse()
                .map_err(|_| format!("invalid resolver IP: {raw}"))
        })
        .collect::<Result<_, _>>()?;
    let mut full = Vec::new();
    for raw in ips {
        let ip: IpAddr = raw
            .parse()
            .map_err(|_| format!("invalid allowed IP: {raw}"))?;
        if !resolvers.contains(&ip) {
            full.push(raw.clone());
        }
    }
    Ok(full)
}

/// Whether two lists, each of addresses and DNS servers, open the same, whatever
/// their order and spelling.
#[cfg(target_os = "linux")]
fn same_destinations(
    one: (&[String], &[String]),
    other: (&[String], &[String]),
) -> Result<bool, String> {
    let sorted = |(ips, resolvers): (&[String], &[String])| -> Result<_, String> {
        let mut lists = [
            split_ip_families(&unrestricted_ips(ips, resolvers)?)?,
            split_ip_families(resolvers)?,
        ];
        for (v4, v6) in &mut lists {
            v4.sort_unstable();
            v6.sort_unstable();
        }
        Ok(lists)
    };
    Ok(sorted(one)? == sorted(other)?)
}

/// Apply the lockdown, or replace the one that is up. On an error each table
/// holds either its old rules or its new ones.
#[cfg(target_os = "linux")]
fn iptables_enable(ips: &[String], resolvers: &[String]) -> Result<(), String> {
    // Clients include resolvers in both lists for older helpers. Scope them
    // by parsed address, so equivalent IPv6 spellings cannot retain a full
    // access rule. Apply the same check during enable and restart recovery.
    let full = unrestricted_ips(ips, resolvers)?;
    // Family-split first so a v6 literal can never reach the v4 binary (LX-4).
    let (v4, v6) = split_ip_families(&full)?;
    let (r4, r6) = split_ip_families(resolvers)?;
    let v4: Vec<&str> = v4.iter().map(String::as_str).collect();
    let v6: Vec<&str> = v6.iter().map(String::as_str).collect();
    let r4: Vec<&str> = r4.iter().map(String::as_str).collect();
    let r6: Vec<&str> = r6.iter().map(String::as_str).collect();

    // Refuse a degenerate allowlist: with no allowed destinations in either
    // family this would build a loopback+established+DROP chain, a near-total
    // egress block that also cuts the exam's own API. Almost certainly a caller
    // bug; fail closed with an error rather than silently applying it (parity
    // with the macOS validate_ipv4_allowlist empty-list rejection).
    // Resolvers count toward "not degenerate": they are now a separate list, so
    // checking only `v4`/`v6` would reject a legitimate DNS-only allowlist that
    // previously passed.
    if v4.is_empty() && v6.is_empty() && r4.is_empty() && r6.is_empty() {
        return Err("empty allowlist: refusing to apply a near-total egress block".to_string());
    }

    replace_chain(IPTABLES, &v4, &r4)?;

    // Build v6, but only if the kernel actually has an IPv6 stack. On a host
    // booted `ipv6.disable=1` (or without `ip6_tables`), `ip6tables` exits
    // non-zero, which previously hard-blocked launch even though there is no
    // IPv6 egress to leak. We distinguish the two cases:
    //   * stack ABSENT  → skip the v6 chain entirely (nothing to leak), no error.
    //   * stack PRESENT → build it (even for an empty v6 allow-list, so a
    //     dual-stack host still blocks all v6 egress) and treat any genuine
    //     ip6tables failure as FATAL: we must not claim lockdown while IPv6
    //     egress leaks. The caller decides what becomes of the v4 rules.
    if should_build_v6_chain(ipv6_stack_present()) {
        replace_chain(IP6TABLES, &v6, &r6)?;
    } else {
        eprintln!(
            "AMS helper: skipping IPv6 lockdown: no IPv6 stack present \
             (/proc/sys/net/ipv6 absent); no IPv6 egress to block"
        );
    }

    Ok(())
}

/// Whether a program is on this computer. Only a search that finds nothing says
/// no: with no list of folders to search, it may be anywhere.
#[cfg(target_os = "linux")]
fn installed(bin: &str, folders: Option<std::ffi::OsString>) -> bool {
    folders.is_none_or(|folders| {
        std::env::split_paths(&folders).any(|folder| folder.join(bin).exists())
    })
}

/// Remove the AMS_PROCTOR chain from BOTH tables. Without its tool a table has no
/// rule of ours: they are put there with the same one.
#[cfg(target_os = "linux")]
fn iptables_disable() -> Result<(), String> {
    let has = |bin| installed(bin, std::env::var_os("PATH"));
    let v4 = if has(IPTABLES) {
        teardown_chain(IPTABLES)
    } else {
        Ok(())
    };
    let v6 = if ipv6_stack_present() && has(IP6TABLES) {
        teardown_chain(IP6TABLES)
    } else {
        Ok(())
    };
    match (v4, v6) {
        (Err(first), Err(second)) => Err(format!("{first}; {second}")),
        (Err(error), _) | (_, Err(error)) => Err(error),
        _ => Ok(()),
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::{
        authorize_disable, check_not_held, read_marker_at, remove_marker_at, same_destinations,
        should_build_v6_chain, split_ip_families, startup_action, write_marker_at, DisableDecision,
        Marker, MarkerState, Owner, StartupAction, HELD_BY_ANOTHER_APP,
    };

    #[test]
    fn enable_validation_requires_owned_bounded_input() {
        assert!(super::validate_linux_enable_input(&["192.0.2.1".into()], &[], "").is_err());
        assert!(super::validate_linux_enable_input(&["bad".into()], &[], "token").is_err());
        assert!(super::validate_linux_enable_input(&[], &["bad".into()], "token").is_err());

        let too_many = (0..=super::MAX_ALLOWED_DESTINATIONS)
            .map(|index| format!("2001:db8::{:x}", index + 1))
            .collect::<Vec<_>>();
        assert!(super::validate_linux_enable_input(&too_many, &[], "token").is_err());

        // Equivalent spellings count once, matching resolver scoping semantics.
        assert!(super::validate_linux_enable_input(
            &["2606:4700:0:0:0:0:0:1111".into()],
            &["2606:4700::1111".into()],
            "token",
        )
        .is_ok());
    }

    #[test]
    fn builds_v6_chain_only_when_stack_present() {
        // Stack present → build (even if the v6 allow-list is later empty, the
        // caller still constructs the DROP chain to block all v6 egress).
        assert!(should_build_v6_chain(true));
        // Stack absent → skip; there is no IPv6 egress to leak.
        assert!(!should_build_v6_chain(false));
    }

    #[test]
    fn splits_mixed_families_and_dedupes() {
        let ips = [
            "1.2.3.4".to_string(),
            "2606:4700::1111".to_string(),
            "1.2.3.4".to_string(), // dup v4
            "8.8.8.8".to_string(),
            "2606:4700::1111".to_string(), // dup v6
        ];
        let (v4, v6) = split_ip_families(&ips).expect("valid IPs");
        assert_eq!(v4, vec!["1.2.3.4".to_string(), "8.8.8.8".to_string()]);
        assert_eq!(v6, vec!["2606:4700::1111".to_string()]);

        let (_, aliases) = split_ip_families(&[
            "2606:4700:0:0:0:0:0:1111".to_string(),
            "2606:4700::1111".to_string(),
        ])
        .expect("equivalent IPv6 forms");
        assert_eq!(aliases, vec!["2606:4700::1111".to_string()]);
    }

    #[test]
    fn rejects_invalid_ip_instead_of_dropping_it() {
        // A malformed entry must error, never be silently skipped, which would
        // widen the firewall (LX-4 hardening).
        let ips = ["1.2.3.4".to_string(), "not-an-ip".to_string()];
        assert!(split_ip_families(&ips).is_err());
    }

    #[test]
    fn ipv6_literal_never_lands_in_the_v4_bucket() {
        let ips = ["::1".to_string()];
        let (v4, v6) = split_ip_families(&ips).expect("valid IP");
        assert!(v4.is_empty());
        assert_eq!(v6, vec!["::1".to_string()]);
    }

    #[test]
    fn resolver_aliases_never_receive_unrestricted_access() {
        // Both literals identify the same host. String equality must not let
        // an expanded IPv6 spelling bypass the DNS-only resolver rules.
        let ips = vec!["2606:4700:0:0:0:0:0:1111".into(), "192.0.2.10".into()];
        let resolvers = vec!["2606:4700::1111".into()];
        assert_eq!(
            super::unrestricted_ips(&ips, &resolvers).unwrap(),
            vec!["192.0.2.10".to_string()]
        );
        let marker = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "t".into(),
            ips,
            resolvers,
        };
        let StartupAction::ReApply(ips, resolvers) = startup_action(MarkerState::Present(marker))
        else {
            panic!("expected restart reapply");
        };
        assert_eq!(
            super::unrestricted_ips(&ips, &resolvers).unwrap(),
            vec!["192.0.2.10".to_string()]
        );
    }

    #[test]
    fn resolver_scoping_validates_both_lists_and_preserves_other_destinations() {
        let ips = vec!["192.0.2.10".into(), "::1".into()];
        assert_eq!(super::unrestricted_ips(&ips, &[]).unwrap(), ips);
        assert_eq!(
            super::unrestricted_ips(&ips, &["192.0.2.10".into()]).unwrap(),
            vec!["::1".to_string()]
        );
        assert!(super::unrestricted_ips(&["bad-ip".into()], &[]).is_err());
        assert!(super::unrestricted_ips(&ips, &["bad-resolver".into()]).is_err());
    }

    #[test]
    fn startup_reapplies_when_marker_present() {
        let m = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "t".into(),
            ips: vec!["1.2.3.4".into()],
            resolvers: vec![],
        };
        assert_eq!(
            startup_action(MarkerState::Present(m)),
            StartupAction::ReApply(vec!["1.2.3.4".into()], vec![])
        );
    }

    #[test]
    fn startup_reapply_keeps_resolvers_scoped() {
        // A helper restart mid-exam must re-apply the SAME rules. Losing the
        // resolver split here would silently widen every nameserver back to
        // full egress on every restart, the bypass returning by the back door.
        let m = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "t".into(),
            ips: vec!["1.2.3.4".into(), "9.9.9.9".into()],
            resolvers: vec!["9.9.9.9".into()],
        };
        assert_eq!(
            startup_action(MarkerState::Present(m)),
            StartupAction::ReApply(
                vec!["1.2.3.4".into(), "9.9.9.9".into()],
                vec!["9.9.9.9".into()]
            )
        );
    }

    #[test]
    fn a_marker_without_resolvers_still_deserialises() {
        // Written by a pre-2.0.9 helper. It must not read as Corrupt: that
        // maps to LeaveAsIs, which would strand a live exam's rules.
        let old: Marker = serde_json::from_str(r#"{"token":"t","ips":["1.2.3.4"]}"#)
            .expect("legacy marker must still parse");
        assert_eq!(old.ips, vec!["1.2.3.4".to_string()]);
        assert!(old.resolvers.is_empty());
    }

    #[test]
    fn startup_flushes_when_marker_absent() {
        assert_eq!(startup_action(MarkerState::Absent), StartupAction::Flush);
    }

    #[test]
    fn startup_leaves_rules_when_marker_corrupt() {
        // Fail-closed: an unreadable lock must NOT flush a possibly-live firewall.
        assert_eq!(
            startup_action(MarkerState::Corrupt),
            StartupAction::LeaveAsIs
        );
    }

    #[test]
    fn disable_proceeds_only_on_exact_token_match() {
        let m = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "secret".into(),
            ips: vec![],
            resolvers: vec![],
        };
        let decide = |stored, token| authorize_disable(stored, token, |_| false);
        assert_eq!(decide(Some(&m), "secret"), DisableDecision::Proceed);
        assert_eq!(decide(Some(&m), "wrong"), DisableDecision::Reject);
        // An empty presented token never matches an active lockdown.
        assert_eq!(decide(Some(&m), ""), DisableDecision::Reject);
        // No active lockdown → nothing to do.
        assert_eq!(decide(None, "secret"), DisableDecision::NoOp);
    }

    #[test]
    fn a_lost_token_is_needed_only_while_the_app_of_the_lockdown_runs() {
        let mut app = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let pid = app.id() as libc::pid_t;
        let owner = Owner::of(pid);
        assert!(owner.is_some());
        let marker = |owner| Marker {
            disabling: false,
            owner,
            user: None,
            token: "secret".into(),
            ips: vec![],
            resolvers: vec![],
        };
        let decide = |owner| authorize_disable(Some(&marker(owner)), "", Owner::gone);
        assert_eq!(decide(owner), DisableDecision::Reject);
        app.kill().unwrap();
        // Not collected yet: the system still lists it.
        let gone_by = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while decide(owner) == DisableDecision::Reject {
            assert!(std::time::Instant::now() < gone_by);
        }
        app.wait().unwrap();
        assert_eq!(decide(owner), DisableDecision::Proceed);
        // A lockdown by an older helper does not say who has it up.
        assert_eq!(decide(None), DisableDecision::Reject);
        // The number belongs to another program now.
        let mut other = Owner::of(std::process::id() as libc::pid_t).unwrap();
        other.started += 1;
        assert_eq!(decide(Some(other)), DisableDecision::Proceed);
    }

    #[test]
    fn the_lockdown_of_a_running_app_belongs_to_it_alone() {
        let me = Owner::of(std::process::id() as libc::pid_t);
        assert!(me.is_some());
        let mut gone = me.unwrap();
        gone.started += 1;
        let asked_by = |client, token: &str, owner, disabling| {
            let state = MarkerState::Present(Marker {
                token: "first".into(),
                ips: vec![],
                resolvers: vec![],
                disabling,
                owner,
                user: None,
            });
            check_not_held(&state, token, client, Owner::gone).err()
        };
        let held = |token: &str, owner, disabling| asked_by(me, token, owner, disabling);
        for token in ["second", ""] {
            let refusal = held(token, me, false).unwrap();
            assert!(refusal.starts_with(HELD_BY_ANOTHER_APP), "{refusal}");
            // Its app is gone, it is being given back, or it is by an older
            // helper that does not say whose it is: nobody is shut out for good.
            assert_eq!(held(token, Some(gone), false), None);
            assert_eq!(held(token, me, true), None);
            assert_eq!(held(token, None, false), None);
        }
        assert_eq!(held("first", me, false), None);
        assert_eq!(
            check_not_held(&MarkerState::Absent, "", None, |_| false),
            Ok(())
        );
    }

    #[test]
    fn a_program_that_knows_the_token_is_not_the_app_that_has_the_exam() {
        let app = Owner::of(std::process::id() as libc::pid_t);
        assert!(app.is_some());
        let asks = |client, owner| {
            let state = MarkerState::Present(Marker {
                token: "token".into(),
                ips: vec![],
                resolvers: vec![],
                disabling: false,
                owner,
                user: None,
            });
            check_not_held(&state, "token", client, Owner::gone)
        };
        assert_eq!(asks(app, app), Ok(()));
        let earlier = |owner: Option<Owner>| {
            owner.map(|owner| Owner {
                started: owner.started - 1,
                ..owner
            })
        };
        let parent = Owner::of(std::os::unix::process::parent_id() as libc::pid_t);
        // Another program, and one that had the number of the app before it.
        for client in [parent, earlier(app)] {
            let refusal = asks(client, app).unwrap_err();
            assert!(refusal.starts_with(HELD_BY_ANOTHER_APP), "{refusal}");
        }
        // Refused too, but the app that asks must not take this for a loss.
        let refusal = asks(None, app).unwrap_err();
        assert!(!refusal.starts_with(HELD_BY_ANOTHER_APP), "{refusal}");
        // The app crashed and starts again, also under the number it had.
        assert_eq!(asks(app, earlier(app)), Ok(()));
        // The rules are by an older helper, which did not say whose they are.
        assert_eq!(asks(app, None), Ok(()));
    }

    #[test]
    fn lists_are_the_same_only_when_they_open_the_same() {
        let list = |ips: &[&str]| -> Vec<String> { ips.iter().map(|ip| (*ip).into()).collect() };
        let same = |ips: &[&str], resolvers: &[&str]| {
            let (up_ips, up_dns) = (
                list(&["192.0.2.10", "2001:db8::10", "9.9.9.9"]),
                list(&["9.9.9.9"]),
            );
            same_destinations((&up_ips, &up_dns), (&list(ips), &list(resolvers)))
        };
        let dns = &["9.9.9.9"][..];
        assert_eq!(
            same(&["9.9.9.9", "2001:db8::10", "192.0.2.10"], dns),
            Ok(true)
        );
        assert_eq!(same(&["2001:db8:0::10", "192.0.2.10"], dns), Ok(true));
        assert_eq!(same(&["192.0.2.10"], dns), Ok(false));
        let more = ["192.0.2.10", "2001:db8::10", "203.0.113.66"];
        assert_eq!(same(&more, dns), Ok(false));
        // One more DNS server.
        let more = ["192.0.2.10", "2001:db8::10", "9.9.9.9", "1.1.1.1"];
        assert_eq!(same(&more, &["9.9.9.9", "1.1.1.1"]), Ok(false));
        // The same address, but open on every port.
        assert_eq!(
            same(&["192.0.2.10", "2001:db8::10", "9.9.9.9"], &[]),
            Ok(false)
        );
        assert!(same(&["no address"], dns).is_err());
    }

    #[test]
    fn the_name_of_a_program_cannot_disguise_when_it_started() {
        let rest = "1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 9 0 4711 1000";
        let started = |stat: String| Owner::from_stat(7, &stat).map(|owner| owner.started);
        assert_eq!(started(format!("7 (AMS Access) S {rest}")), Some(4711));
        assert_eq!(started(format!("7 (a) Z 1 (b) S {rest}")), Some(4711));
        assert_eq!(started(format!("7 (AMS Access) Z {rest}")), None);
        assert_eq!(started("7 (AMS Access) S 1".into()), None);
        assert_eq!(started(String::new()), None);
    }

    #[test]
    fn marker_json_round_trips() {
        let m = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "abc".into(),
            ips: vec!["10.0.0.1".into(), "::1".into()],
            resolvers: vec![],
        };
        let json = serde_json::to_string(&m).unwrap();
        let back: Marker = serde_json::from_str(&json).unwrap();
        assert_eq!(m, back);
    }

    #[test]
    fn marker_write_then_read_round_trips_on_disk() {
        let path = std::env::temp_dir().join(format!("ams-marker-rt-{}.lock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let m = Marker {
            disabling: false,
            owner: None,
            user: None,
            token: "tok".into(),
            ips: vec!["1.1.1.1".into()],
            resolvers: vec![],
        };
        write_marker_at(&path, &m).expect("write");
        assert_eq!(read_marker_at(&path), MarkerState::Present(m));
        remove_marker_at(&path).unwrap();
        assert_eq!(read_marker_at(&path), MarkerState::Absent);
    }

    #[test]
    fn unreadable_marker_contents_are_corrupt_not_absent() {
        let path = std::env::temp_dir().join(format!("ams-marker-bad-{}.lock", std::process::id()));
        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(read_marker_at(&path), MarkerState::Corrupt);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn written_marker_is_owner_only_0600() {
        use std::os::unix::fs::PermissionsExt;
        let path =
            std::env::temp_dir().join(format!("ams-marker-perm-{}.lock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        write_marker_at(
            &path,
            &Marker {
                disabling: false,
                owner: None,
                user: None,
                token: "t".into(),
                ips: vec![],
                resolvers: vec![],
            },
        )
        .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod transport_tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn admission_is_bounded_and_released_on_drop_and_panic() {
        let limit = Arc::new(ConnectionLimiter::new(2));
        let first = limit.try_acquire().unwrap();
        let second = limit.try_acquire().unwrap();
        assert!(limit.try_acquire().is_none());
        drop(first);
        let replacement = limit.try_acquire().unwrap();
        drop(second);
        let panic_permit = limit.try_acquire().unwrap();
        assert!(std::panic::catch_unwind(move || {
            let _permit = panic_permit;
            panic!("test worker unwind");
        })
        .is_err());
        assert!(limit.try_acquire().is_some());
        drop(replacement);
        assert_eq!(limit.active.load(Ordering::Acquire), 0);
    }
    #[test]
    fn idle_unauthorized_peers_never_take_recovery_worker_slots() {
        let limit = Arc::new(ConnectionLimiter::new(2));
        let mut clients = Vec::new();
        for _ in 0..16 {
            let (client, server) = UnixStream::pair().unwrap();
            clients.push(client); // No request bytes; peer remains connected.
            assert!(admit_client(&server, &limit, |_| Err("unauthorized".into())).is_none());
            assert_eq!(limit.active.load(Ordering::Acquire), 0);
        }
        let (_client, server) = UnixStream::pair().unwrap();
        assert!(admit_client(&server, &limit, |_| Ok(())).is_some());
    }

    #[test]
    fn admission_remains_bounded_under_concurrent_attempts() {
        let limit = Arc::new(ConnectionLimiter::new(2));
        let barrier = Arc::new(std::sync::Barrier::new(9));
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let limit = limit.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let permit = limit.try_acquire();
                    barrier.wait();
                    permit.is_some()
                })
            })
            .collect();
        barrier.wait();
        let admitted = workers
            .into_iter()
            .map(|worker| worker.join().unwrap() as usize)
            .sum::<usize>();
        assert_eq!(admitted, 2);
        assert_eq!(limit.active.load(Ordering::Acquire), 0);
    }
    #[test]
    fn complete_requests_preserve_multiple_frames_and_crlf() {
        let (mut client, server) = UnixStream::pair().unwrap();
        client
            .write_all(b"{\"cmd\":\"ping\"}\r\n{\"cmd\":\"ping\"}\n")
            .unwrap();
        let mut reader = BufReader::new(server);
        for _ in 0..2 {
            assert_eq!(
                read_request(&mut reader, Duration::from_secs(1))
                    .unwrap()
                    .as_deref(),
                Some("{\"cmd\":\"ping\"}")
            );
        }
    }
    #[test]
    fn oversized_request_is_rejected_without_waiting_for_newline() {
        let (mut client, server) = UnixStream::pair().unwrap();
        let writer = std::thread::spawn(move || {
            let _ = client.write_all(&vec![b'x'; MAX_REQUEST_BYTES + 1]);
        });
        let error = read_request(&mut BufReader::new(server), Duration::from_secs(1)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        writer.join().unwrap();
    }
    #[test]
    fn incomplete_eof_is_not_dispatched_as_a_request() {
        let (mut client, server) = UnixStream::pair().unwrap();
        client.write_all(b"{\"cmd\":\"ping\"}").unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();
        let error = read_request(&mut BufReader::new(server), Duration::from_secs(1)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof);
    }
    #[test]
    fn idle_connection_times_out() {
        let (_client, server) = UnixStream::pair().unwrap();
        let start = Instant::now();
        let error =
            read_request(&mut BufReader::new(server), Duration::from_millis(30)).unwrap_err();
        assert!(matches!(
            error.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
        ));
        assert!(start.elapsed() < Duration::from_secs(2));
    }
    #[test]
    fn trickled_bytes_do_not_reset_total_request_deadline() {
        let (mut client, server) = UnixStream::pair().unwrap();
        let writer = std::thread::spawn(move || {
            for _ in 0..20 {
                if client.write_all(b"x").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        let error =
            read_request(&mut BufReader::new(server), Duration::from_millis(60)).unwrap_err();
        assert!(matches!(
            error.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
        ));
        writer.join().unwrap();
    }
    /// Requests that keep coming must not keep a connection open for good.
    #[test]
    fn a_connection_ends_after_its_time_however_busy_it_is() {
        let (mut client, server) = UnixStream::pair().unwrap();
        let began = Instant::now();
        let worker = std::thread::spawn(move || {
            serve_client(server, REQUEST_TIMEOUT, |_| Ok(()), |_| json_ok())
        });
        while client.write_all(b"{}\n").is_ok() {
            assert!(began.elapsed() < CONNECTION_LIFETIME + Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(20));
        }
        worker.join().unwrap();
        assert!(began.elapsed() >= CONNECTION_LIFETIME);
    }

    #[test]
    fn rejected_peer_never_reads_or_dispatches_request() {
        let (mut client, server) = UnixStream::pair().unwrap();
        serve_client(
            server,
            Duration::from_millis(30),
            |_| Err("unauthorized".into()),
            |_| panic!("must not dispatch"),
        );
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        assert!(response.contains("unauthorized"));
    }
    #[test]
    fn authorized_peer_receives_response_without_firewall_calls() {
        let (mut client, server) = UnixStream::pair().unwrap();
        client.write_all(b"{\"cmd\":\"ping\"}\n").unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();
        serve_client(
            server,
            Duration::from_millis(30),
            |_| Ok(()),
            |line| {
                assert_eq!(line, "{\"cmd\":\"ping\"}");
                "{\"ok\":true}".into()
            },
        );
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        assert_eq!(response, "{\"ok\":true}\n");
    }
}

#[cfg(test)]
mod bounded_firewall_tests {
    use super::*;

    #[test]
    fn overload_returns_explicit_predispatch_busy_to_authorized_peer() {
        let limits = Arc::new(ConnectionLimiter::new(0));
        let (client, server) = UnixStream::pair().unwrap();
        assert!(admit_client(&server, &limits, |_| Ok(())).is_none());
        let mut line = String::new();
        BufReader::new(client).read_line(&mut line).unwrap();
        assert_eq!(line, "{\"ok\":false,\"error\":\"helper_busy\"}\n");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn linux_v2_probe_is_explicit_and_unknown_capabilities_fail_closed() {
        assert_eq!(dispatch(r#"{"cmd":"ping_v2"}"#, None), json_ok());
        let unknown = dispatch(r#"{"cmd":"ping_v3"}"#, None);
        assert!(unknown.contains("invalid request"));
        assert!(unknown.contains("unknown variant"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn the_app_can_ask_whether_this_helper_is_older_than_it_needs() {
        let ask = |protocol: u32| {
            let request = format!(r#"{{"cmd":"ping_protocol","protocol":{protocol}}}"#);
            dispatch(&request, None)
        };
        assert_eq!(ask(PROTOCOL), json_ok());
        assert_eq!(ask(0), json_ok(), "an older app keeps this helper");
        assert_eq!(ask(PROTOCOL + 1), json_err("unsupported protocol"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn rules_are_left_behind_only_when_no_app_runs_any_more() {
        let mut app = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let owner = Owner::of(app.id() as libc::pid_t);
        assert!(owner.is_some());
        let marker = |owner| {
            MarkerState::Present(Marker {
                token: "token".into(),
                ips: vec![],
                resolvers: vec![],
                disabling: false,
                owner,
                user: None,
            })
        };
        let alive = |another: bool| owner_alive(marker(owner), |_| another);
        assert_eq!(alive(false), Some(true));
        // Stopped is the slowest an app can be. It still has the exam.
        let pid = app.id() as libc::pid_t;
        assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
        assert_eq!(alive(false), Some(true));
        app.kill().unwrap();
        app.wait().unwrap();
        assert_eq!(alive(false), Some(false));
        assert_eq!(alive(true), Some(true), "another app looks after them");
        // From an older helper, or not readable: nobody knows, so leave them.
        assert_eq!(owner_alive(marker(None), |_| false), None);
        assert_eq!(owner_alive(MarkerState::Corrupt, |_| false), None);
        assert_eq!(owner_alive(MarkerState::Absent, |_| false), None);
    }

    #[test]
    fn an_idle_helper_stays_with_live_rules_and_lifts_them_once_their_app_is_gone() {
        let (short, long) = (IDLE_EXIT - Duration::from_secs(1), IDLE_EXIT);
        // No lockdown on record: leave after the idle time, as before.
        assert_eq!(idle_step(None, short, Duration::ZERO), IdleStep::Stay);
        assert_eq!(idle_step(None, long, Duration::ZERO), IdleStep::Exit);
        // An exam in progress: never leave, never touch its rules.
        assert_eq!(
            idle_step(Some(true), long * 100, Duration::ZERO),
            IdleStep::Stay
        );
        // The app died: its watchdog and a relaunch get time to act first.
        assert_eq!(idle_step(Some(false), long * 100, short), IdleStep::Stay);
        assert_eq!(idle_step(Some(false), long * 100, long), IdleStep::Lift);
    }

    #[test]
    fn pf_rules_pass_connections_opened_before_lockdown_to_the_api_only() {
        let ip = |text: &str| text.to_string();
        let rules = pf_rules(
            &[ip("192.0.2.10"), ip("192.0.2.11")],
            &[ip("9.9.9.9")],
            &[ip("43.204.79.244")],
        );
        let lines: Vec<&str> = rules.lines().map(str::trim).collect();
        assert!(lines.contains(&"table <ams_allowed> persist { 192.0.2.10, 192.0.2.11 }"));
        // New connections keep their state; only what that rule leaves over
        // (packets of a connection that is already open) reaches the next one.
        let new = lines
            .iter()
            .position(|line| *line == "pass out quick to <ams_allowed>")
            .unwrap();
        assert_eq!(
            lines[new + 1],
            "pass out quick proto tcp to <ams_allowed> no state"
        );
        assert_eq!(
            lines[new + 2..],
            ["block out quick inet all", "block out quick inet6 all"]
        );
        // So do connections between programs on this Mac itself.
        assert!(lines.contains(&"pass out quick on lo0 all no state"));
        // DNS servers and the relay never get more than their ports.
        assert!(lines
            .iter()
            .filter(|line| line.starts_with("pass") && !line.contains("ams_allowed"))
            .all(|line| line.contains(" port ")
                || line.contains("lo0")
                || line.contains(" icmp6-type ")));
    }

    fn some_pf_rules() -> String {
        let list = |ips: &[&str]| ips.iter().map(ToString::to_string).collect::<Vec<_>>();
        let dns = pf_addresses(
            &list(&["9.9.9.9", "2620:fe::fe", "fe80::1", "fe80::2"]),
            "resolver",
        )
        .unwrap();
        let relays = pf_addresses(&list(&["43.204.79.244"]), "relay").unwrap();
        // As the app sends it: every address is in the first list as well.
        let all = list(&[
            "192.0.2.10",
            "64:ff9b::c000:20a",
            "192.0.2.10",
            "9.9.9.9",
            "2620:fe::fe",
            "fe80::1",
            "43.204.79.244",
        ]);
        let ips = pf_api_addresses(pf_addresses(&all, "allowed").unwrap(), &dns, &relays);
        pf_rules(&ips.unwrap(), &dns, &relays)
    }

    #[test]
    fn a_network_with_ipv6_dns_only_keeps_dns_and_the_api() {
        let rules = some_pf_rules();
        let lines: Vec<&str> = rules.lines().map(str::trim).collect();
        for line in [
            "table <ams_allowed> persist { 192.0.2.10, 64:ff9b::c000:20a }",
            // Link-local servers are matched as a whole, and once.
            "table <ams_dns> persist { 9.9.9.9, 2620:fe::fe, fe80::/10 }",
            "table <ams_relay> persist { 43.204.79.244 }",
        ] {
            assert!(lines.contains(&line), "{line} in {rules}");
        }
        // A rule for one family would leave the other one out.
        let to_tables = lines.iter().filter(|line| line.contains(" to <"));
        assert!(to_tables.clone().count() == 6);
        assert!(to_tables.into_iter().all(|line| !line.contains(" inet")));
        // Joining and staying on a network; echo stays closed.
        for line in [
            "pass out quick inet6 proto icmp6 all icmp6-type { 131, 132, 133, 135, 136, 143 } no state",
            "pass out quick inet6 proto udp from any port 546 to ff02::1:2 port 547 no state",
        ] {
            assert!(lines.contains(&line), "{line} in {rules}");
        }
        assert!(lines.ends_with(&["block out quick inet all", "block out quick inet6 all"]));
    }

    #[test]
    fn the_local_link_is_never_open_on_every_port() {
        let list = |ips: &[&str]| ips.iter().map(ToString::to_string).collect::<Vec<_>>();
        let local = pf_addresses(&list(&["fe80::1", "192.0.2.10"]), "allowed").unwrap();
        assert_eq!(
            pf_api_addresses(local, &[], &[]).unwrap(),
            ["192.0.2.10"],
            "an old app may list a server nowhere else"
        );
        let only_dns = pf_addresses(&list(&["fe80::1"]), "allowed").unwrap();
        assert!(pf_api_addresses(only_dns.clone(), &only_dns, &[]).is_err());
        for bad in ["", "example.com", "fe80::1%en0", "0/0"] {
            assert!(pf_addresses(&list(&[bad]), "allowed").is_err(), "{bad}");
        }
    }

    /// The real parser, without touching pf: `-n` only reads the rules.
    #[cfg(target_os = "macos")]
    #[test]
    fn pfctl_accepts_the_rules() {
        let output = command_output(
            Command::new(PFCTL).args(["-n", "-a", ANCHOR, "-f", "-"]),
            Some(some_pf_rules().as_bytes()),
        )
        .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        // Not being root is the only other reason to refuse.
        assert!(
            output.status.success() || said.contains("Permission denied"),
            "{said}"
        );
        assert!(!said.contains("syntax error"), "{said}");
    }

    #[test]
    fn contention_is_busy_before_any_firewall_mutation() {
        let _held = FIREWALL_LOCK.lock().unwrap();
        assert!(dispatch(
            r#"{"cmd":"enable","ips":["127.0.0.1"],"token":"t"}"#,
            Caller::default()
        )
        .contains("helper_busy"));
        assert!(
            dispatch(r#"{"cmd":"disable","token":"t"}"#, Caller::default()).contains("helper_busy")
        );
    }

    #[test]
    fn poisoned_transaction_lock_does_not_permanently_block_recovery() {
        let lock = std::sync::Mutex::new(());
        let _ = std::panic::catch_unwind(|| {
            let _held = lock.lock().unwrap();
            panic!("mock transaction panic");
        });
        assert!(acquire_firewall(&lock).is_ok());
    }

    #[test]
    fn aggregate_deadline_prevents_starting_another_command_and_restores_scope() {
        let before = FIREWALL_DEADLINE.with(|slot| slot.get());
        {
            let _scope = FirewallDeadline::begin();
            assert!(command_budget().unwrap() <= COMMAND_TIMEOUT);
            FIREWALL_DEADLINE
                .with(|slot| slot.set(Some(Instant::now() - Duration::from_millis(1))));
            assert_eq!(
                command_budget().unwrap_err().kind(),
                std::io::ErrorKind::TimedOut
            );
        }
        assert_eq!(FIREWALL_DEADLINE.with(|slot| slot.get()), before);
    }

    #[cfg(target_os = "linux")]
    fn output(success: bool, stdout: &str) -> std::process::Output {
        use std::os::unix::process::ExitStatusExt;
        std::process::Output {
            status: std::process::ExitStatus::from_raw(if success { 0 } else { 256 }),
            stdout: stdout.as_bytes().to_vec(),
            stderr: Vec::new(),
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn the_chain_scopes_existing_connections_by_destination_and_port() {
        assert_eq!(
            chain_table(&["192.0.2.10"], &["9.9.9.9"], &[], 0),
            "*filter\n\
             :AMS_PROCTOR - [0:0]\n\
             -A AMS_PROCTOR -o lo -j ACCEPT\n\
             -A AMS_PROCTOR -d 192.0.2.10 -j ACCEPT\n\
             -A AMS_PROCTOR -d 9.9.9.9 -p udp --dport 53 -j ACCEPT\n\
             -A AMS_PROCTOR -d 9.9.9.9 -p tcp --dport 53 -j ACCEPT\n\
             -A AMS_PROCTOR -d 9.9.9.9 -p tcp --dport 853 -j ACCEPT\n\
             -A AMS_PROCTOR -j DROP\n\
             -I OUTPUT 1 -j AMS_PROCTOR\n\
             COMMIT\n"
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn ipv6_stays_on_its_network_and_nothing_else_opens() {
        assert_eq!(
            chain_table(&["2001:db8::10"], &[], IPV6_LOCAL_LINK, 0),
            "*filter\n\
             :AMS_PROCTOR - [0:0]\n\
             -A AMS_PROCTOR -o lo -j ACCEPT\n\
             -A AMS_PROCTOR -d 2001:db8::10 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 131 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 132 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 133 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 135 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 136 -j ACCEPT\n\
             -A AMS_PROCTOR -p ipv6-icmp --icmpv6-type 143 -j ACCEPT\n\
             -A AMS_PROCTOR -d ff02::1:2 -p udp --sport 546 --dport 547 -j ACCEPT\n\
             -A AMS_PROCTOR -j DROP\n\
             -I OUTPUT 1 -j AMS_PROCTOR\n\
             COMMIT\n"
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn replacing_a_lockdown_moves_its_jumps_in_the_same_step() {
        let rules = "-P OUTPUT ACCEPT\n-N AMS_PROCTOR\n-A OUTPUT -j AMS_PROCTOR\n\
                     -A OUTPUT -d 9.9.9.9/32 -j AMS_PROCTOR\n-A OUTPUT -j AMS_PROCTOR\n";
        let jumps = own_jumps(rules).unwrap();
        assert_eq!(jumps, 2, "a rule that only looks like ours is not touched");
        let table = chain_table(&["192.0.2.10"], &[], &[], jumps);
        let lines: Vec<&str> = table.lines().collect();
        assert_eq!(
            lines[..4],
            [
                "*filter",
                ":AMS_PROCTOR - [0:0]",
                "-D OUTPUT -j AMS_PROCTOR",
                "-D OUTPUT -j AMS_PROCTOR",
            ]
        );
        assert_eq!(table.matches("COMMIT").count(), 1);
        assert!(own_jumps(&"-A OUTPUT -j AMS_PROCTOR\n".repeat(65)).is_err());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn a_failed_change_goes_back_only_to_a_lockdown_of_the_same_client() {
        let marker = |disabling| {
            MarkerState::Present(Marker {
                disabling,
                owner: None,
                user: None,
                token: "a".into(),
                ips: vec!["192.0.2.10".into()],
                resolvers: Vec::new(),
            })
        };
        assert!(live_lockdown(marker(false), "a").is_some());
        assert!(live_lockdown(marker(false), "b").is_none());
        assert!(live_lockdown(marker(true), "a").is_none());
        assert!(live_lockdown(MarkerState::Absent, "a").is_none());
        assert!(live_lockdown(MarkerState::Corrupt, "a").is_none());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn dedicated_relay_exception_keeps_dns_scoped_and_other_egress_dropped() {
        let ips = vec![
            "192.0.2.10".into(),
            "43.204.79.244".into(),
            "9.9.9.9".into(),
        ];
        let resolvers = vec!["9.9.9.9".into()];
        let full = unrestricted_ips(&ips, &resolvers).unwrap();
        let allowed: Vec<&str> = full.iter().map(String::as_str).collect();
        let table = chain_table(&allowed, &["9.9.9.9"], &[], 0);
        let destination_rules: Vec<&str> = table
            .lines()
            .filter(|line| line.starts_with("-A AMS_PROCTOR -d "))
            .collect();
        assert_eq!(
            destination_rules,
            [
                "-A AMS_PROCTOR -d 192.0.2.10 -j ACCEPT",
                "-A AMS_PROCTOR -d 43.204.79.244 -j ACCEPT",
                "-A AMS_PROCTOR -d 9.9.9.9 -p udp --dport 53 -j ACCEPT",
                "-A AMS_PROCTOR -d 9.9.9.9 -p tcp --dport 53 -j ACCEPT",
                "-A AMS_PROCTOR -d 9.9.9.9 -p tcp --dport 853 -j ACCEPT",
            ]
        );
        assert!(!table.contains("ESTABLISHED"));
    }

    /// With the real tools and the real kernel. It changes the firewall, so run
    /// it as root in a throwaway container that has a network:
    /// `<test binary> --ignored real_rules`
    #[test]
    #[cfg(target_os = "linux")]
    #[ignore = "changes the firewall of the computer it runs on"]
    fn real_rules_leave_no_gap_and_survive_a_failed_change() {
        use std::net::UdpSocket;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        // Nothing has to answer: a packet that OUTPUT drops makes `send` fail.
        let send = |address: &str| {
            let socket = UdpSocket::bind("0.0.0.0:0").unwrap();
            socket.send_to(b"x", (address, 9)).is_ok()
        };
        let rules = |bin| {
            let out = run_tables(bin, &["-S"]).unwrap();
            assert!(out.status.success(), "{bin} -S");
            String::from_utf8(out.stdout).unwrap()
        };
        let list = |ips: &[&str]| -> Vec<String> { ips.iter().map(|ip| (*ip).into()).collect() };
        let before = (rules(IPTABLES), rules(IP6TABLES));
        assert!(send("192.0.2.66"), "the container needs a network");

        let allowed = list(&["192.0.2.10", "2001:db8::10"]);
        iptables_enable(&allowed, &list(&["9.9.9.9"])).unwrap();
        let locked = (rules(IPTABLES), rules(IP6TABLES));
        assert!(send("192.0.2.10"));
        assert!(!send("192.0.2.66"));
        assert!(!send("9.9.9.9"), "a DNS server is open for DNS only");

        let (stop, tried, leaked) = (
            AtomicBool::new(false),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        );
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    tried.fetch_add(1, Ordering::Relaxed);
                    if send("192.0.2.66") {
                        leaked.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
            for _ in 0..100 {
                iptables_enable(&allowed, &list(&["9.9.9.9"])).unwrap();
            }
            stop.store(true, Ordering::Relaxed);
        });
        println!("{tried:?} tries during 100 changes, {leaked:?} got out");
        assert!(tried.load(Ordering::Relaxed) > 1000);
        assert_eq!(leaked.load(Ordering::Relaxed), 0);
        assert_eq!(locked, (rules(IPTABLES), rules(IP6TABLES)));

        assert!(replace_chain(IPTABLES, &["192.0.2.66", "no address"], &[]).is_err());
        assert_eq!(locked.0, rules(IPTABLES), "a failed change changes nothing");

        iptables_disable().unwrap();
        assert_eq!(before, (rules(IPTABLES), rules(IP6TABLES)));
        assert!(send("192.0.2.66"));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn a_tool_counts_as_missing_only_after_a_search() {
        let folders = |list: &str| Some(std::ffi::OsString::from(list));
        assert!(installed("sh", folders("/nowhere:/bin")));
        assert!(!installed("no-such-tool", folders("/usr/bin:/bin")));
        assert!(installed("no-such-tool", None));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn teardown_checks_every_step_and_proves_absence() {
        let mut calls = Vec::new();
        let mut initial = true;
        teardown_with(|args| {
            calls.push(args.join(" "));
            if args == ["-S"] && initial {
                initial = false;
                Ok(output(
                    true,
                    "-N AMS_PROCTOR\n-A OUTPUT -j AMS_PROCTOR\n-A OUTPUT -j AMS_PROCTOR\n",
                ))
            } else {
                Ok(output(true, "-P OUTPUT ACCEPT\n"))
            }
        })
        .unwrap();
        assert_eq!(
            calls,
            [
                "-S",
                "-D OUTPUT -j AMS_PROCTOR",
                "-D OUTPUT -j AMS_PROCTOR",
                "-F AMS_PROCTOR",
                "-X AMS_PROCTOR",
                "-S"
            ]
        );
        assert!(teardown_with(|_| Err("command timed out".into())).is_err());
        assert!(teardown_with(|_| Ok(output(false, ""))).is_err());
        assert!(teardown_with(|args| Ok(output(
            true,
            if args == ["-S"] {
                "-N AMS_PROCTOR\n"
            } else {
                ""
            }
        )))
        .is_err());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn failed_or_timed_out_restore_keeps_marker_and_restart_cleanup_intent() {
        let cleared = std::cell::Cell::new(false);
        assert!(finish_cleanup(
            || Err("deadline expired".into()),
            || {
                cleared.set(true);
                Ok(())
            }
        )
        .is_err());
        assert!(!cleared.get());
        finish_cleanup(
            || Ok(()),
            || {
                cleared.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(cleared.get());
        let old: Marker = serde_json::from_str(r#"{"token":"t","ips":[],"resolvers":[]}"#).unwrap();
        assert!(!old.disabling);
        let cleanup = Marker {
            disabling: true,
            ..old
        };
        assert_eq!(
            startup_action(MarkerState::Present(cleanup)),
            StartupAction::Flush
        );
    }
}
