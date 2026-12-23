//! Keeps the pf allowlist usable for a whole exam.
//!
//! The helper's rules allow listed IPs and block everything else, and they are
//! resolved once at lockdown. Two things go stale under that: DNS (the
//! resolvers were not on the list, so once the cache expired no name could be
//! looked up) and the API's addresses (a failover or new load balancer IP cut
//! every locked Mac off). So the resolvers are allowed, and both are looked up
//! again every few seconds while the lockdown is live.

use super::dns_servers::{all, blocked_by_lockdown, ipv6_only};
use super::nat64::with_nat64;
use super::network_record::{News, Record};
use crate::process_runner::CommandDeadlineExt;
use std::net::{IpAddr, ToSocketAddrs};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a new DNS server or a new API address can stay blocked. Short,
/// because the candidate is offline for that time; the lookup is answered from
/// the system's DNS cache until the record expires, so it costs no traffic.
const REFRESH_EVERY: Duration = Duration::from_secs(10);

/// The page waits 8 s for the lockdown at the start, then records an open
/// network and lets the candidate in. A little less, because it counts from
/// before its request arrives here.
const PAGE_WAITS: Duration = Duration::from_secs(7);

/// Turns the exam's domains into the addresses that may be reached, or says why
/// there are none.
type Addresses = fn(&[String]) -> Result<Vec<String>, String>;

/// A lockdown somebody asked for and has not given back.
struct Exam {
    id: u64,
    domains: Vec<String>,
    addresses: Addresses,
    /// Voice relays: TURN ports only.
    relays: Vec<String>,
    asked: Instant,
    /// The rules in force; `None` until they are.
    live: Option<Live>,
    record: Record,
}

struct Live {
    /// The API's addresses: every port.
    ips: Vec<String>,
    /// DNS servers: port 53/853 only.
    resolvers: Vec<String>,
    /// The relays, with the addresses a network without IPv4 has for them.
    relays: Vec<String>,
}

static EXAM: Mutex<Option<Exam>> = Mutex::new(None);
/// The exam in `EXAM`, 0 for none. Read without the lock, so that work for an
/// exam that is over stops early instead of keeping its release waiting.
static CURRENT: AtomicU64 = AtomicU64::new(0);
static LAST_ID: AtomicU64 = AtomicU64::new(0);
static FOLLOWER: AtomicBool = AtomicBool::new(false);

fn exam() -> std::sync::MutexGuard<'static, Option<Exam>> {
    EXAM.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn is_current(id: u64) -> bool {
    CURRENT.load(Ordering::SeqCst) == id
}

/// Whether this process holds a network lockdown, or still tries to get one.
pub(super) fn live() -> bool {
    CURRENT.load(Ordering::SeqCst) != 0
}

/// Every allowed domain resolved to IPs. Without the DNS servers, which
/// `raise` reads itself: a list of nothing but DNS servers must not
/// pass for a working lockdown.
pub fn resolve_allowlist(domains: &[String]) -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    for domain in domains {
        if domain.parse::<IpAddr>().is_ok() {
            ips = merged(&ips, std::slice::from_ref(domain));
        } else if let Ok(addresses) = (domain.as_str(), 443).to_socket_addrs() {
            let found: Vec<String> = addresses.map(|a| a.ip().to_string()).collect();
            ips = merged(&ips, &found);
        }
    }
    ips
}

/// Apply the lockdown for `domains` and keep it current until it is released.
/// `relays` are held to the TURN ports by the helper. A lockdown that fails, or
/// that pf does not act on, is an error, and is tried again until it holds.
pub fn enable_and_follow(
    domains: &[String],
    relays: &[String],
    addresses: Addresses,
) -> Result<(), String> {
    let id = LAST_ID.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut exam = exam();
        *exam = Some(Exam {
            id,
            domains: domains.to_vec(),
            addresses,
            relays: relays.to_vec(),
            asked: Instant::now(),
            live: None,
            record: Record::default(),
        });
        CURRENT.store(id, Ordering::SeqCst);
    }
    start_follower();
    let result = raise(id).and_then(|()| match enforce(id) {
        Some(problem) => Err(problem),
        None => Ok(()),
    });
    let mut exam = exam();
    let Some(exam) = exam.as_mut().filter(|exam| exam.id == id) else {
        return Err("network_lockdown_released: released before it was in force".into());
    };
    if result.is_err() {
        exam.record.open = true;
    } else if exam.asked.elapsed() > PAGE_WAITS {
        holds_now(exam);
    }
    result
}

/// The page did not see this lockdown start, so its record says otherwise.
fn holds_now(exam: &Exam) {
    super::emit_lockdown_notice(
        "network_lockdown_restored",
        &format!(
            "The network protection holds, {} s after it was asked for",
            exam.asked.elapsed().as_secs()
        ),
    );
}

/// Put the rules in place, once. Nothing of a failed try stays behind.
fn raise(id: u64) -> Result<(), String> {
    let released = || "network_lockdown_released: released before it was in force".to_string();
    let (domains, addresses, relays) = exam()
        .as_ref()
        .filter(|exam| exam.id == id)
        .map(|exam| (exam.domains.clone(), exam.addresses, exam.relays.clone()))
        .ok_or_else(released)?;
    // Looked up without the lock: a slow lookup must not hold up a release.
    let ips = addresses(&domains)?;
    let dns = scutil_dns();
    // Names would stop resolving once the cache runs out, and the exam with
    // them. Like an API without an address: not a working lockdown.
    if blocked_by_lockdown(&dns).is_some() {
        return Err(
            "dns_blocked_by_lockdown: this Mac's DNS server is not reachable under lockdown".into(),
        );
    }
    // A helper from before IPv6 support stays when its replacement was
    // refused. It drops IPv6 servers and still reports a working lockdown.
    if ipv6_only(&dns) && super::network_helper_outdated() {
        return Err(
            "dns_blocked_by_lockdown: this Mac's IPv6 DNS servers need the current network helper"
                .into(),
        );
    }
    let resolvers = all(&dns);
    let relays = with_nat64(&relays);
    let ips = on_every_port(&ips, &resolvers, &relays);
    let mut exam = exam();
    let Some(exam) = exam.as_mut().filter(|exam| exam.id == id) else {
        return Err(released());
    };
    if let Err(error) = super::enable_network_lockdown(&ips, &resolvers, &relays) {
        // The answer can be lost after the rules are in. Nobody would follow
        // them to another network. A release that waits does this itself.
        if is_current(id) {
            let _ = super::lift_network_lockdown();
        }
        return Err(error);
    }
    exam.live = Some(Live {
        ips,
        resolvers,
        relays,
    });
    Ok(())
}

/// What is wrong with the rules in force, if pf still does not act on them
/// after they were loaded once more, which also switches pf on.
fn enforce(id: u64) -> Option<String> {
    super::network_lockdown_problem()?;
    {
        let exam = exam();
        let live = exam.as_ref().filter(|exam| exam.id == id)?.live.as_ref()?;
        let _ = super::enable_network_lockdown(&live.ips, &live.resolvers, &live.relays);
    }
    super::network_lockdown_problem()
}

fn start_follower() {
    if !FOLLOWER.swap(true, Ordering::SeqCst) {
        let spawned = std::thread::Builder::new()
            .name("ams-allowlist-refresh".into())
            .spawn(|| loop {
                std::thread::sleep(REFRESH_EVERY);
                refresh();
            });
        if spawned.is_err() {
            FOLLOWER.store(false, Ordering::SeqCst);
        }
    }
}

/// The addresses open on every port: DNS servers and relays keep to their own.
fn on_every_port(ips: &[String], resolvers: &[String], relays: &[String]) -> Vec<String> {
    ips.iter()
        .filter(|ip| !resolvers.contains(ip) && !relays.contains(ip))
        .cloned()
        .collect()
}

/// Stop following; called before the rules are flushed so a refresh can
/// never put them back.
pub(super) fn forget() {
    CURRENT.store(0, Ordering::SeqCst);
    *exam() = None;
}

/// The page gives back a lockdown that failed, and the exam goes on: lift what
/// may be there, and go on trying.
pub fn lift_and_keep_trying() -> Result<(), String> {
    let mut exam = exam();
    if let Some(exam) = exam.as_mut() {
        exam.live = None;
        exam.record.open = true;
    }
    super::lift_network_lockdown()
}

/// Every few seconds: put the rules in place if they are not, let them follow
/// the network, and see whether pf acts on them.
fn refresh() {
    let Some((id, domains, held)) = exam()
        .as_ref()
        .map(|exam| (exam.id, exam.domains.clone(), exam.live.is_some()))
    else {
        return;
    };
    // The first try may still be running; it reports for itself.
    if held {
        follow(
            &domains,
            resolve_allowlist,
            dns_resolvers,
            |ips, resolvers| {
                allow(id, ips, resolvers);
            },
        );
    } else if !waits_for_another_try(id) || raise(id).is_err() {
        return;
    }
    let problem = enforce(id);
    let mut exam = exam();
    let Some(exam) = (exam.as_mut()).filter(|exam| exam.id == id && exam.live.is_some()) else {
        return;
    };
    match exam.record.answer(problem) {
        Some(News::Lost(problem)) => super::emit_lockdown_event(
            "network_lockdown_degraded",
            &format!("The network may be open: {problem}"),
        ),
        Some(News::Holds) => holds_now(exam),
        None => {}
    }
}

fn waits_for_another_try(id: u64) -> bool {
    (exam().as_ref()).is_some_and(|exam| exam.id == id && exam.record.open)
}

/// The current DNS servers go into the rules first and on their own: after a
/// move to another network the new server is blocked until then, and a lookup
/// through it would wait out its whole timeout.
fn follow(
    domains: &[String],
    lookup: impl Fn(&[String]) -> Vec<String>,
    resolvers: impl Fn() -> Vec<String>,
    mut allow: impl FnMut(&[String], &[String]),
) {
    allow(&[], &resolvers());
    // Resolved without the lock: a slow lookup must not hold up a release.
    allow(&lookup(domains), &[]);
}

/// Add what is new to the live rules. No change, no request.
fn allow(id: u64, fresh: &[String], fresh_resolvers: &[String]) {
    let mut exam = exam();
    let Some(exam) = exam.as_mut().filter(|exam| exam.id == id) else {
        return; // released, or re-armed for another contest, meanwhile
    };
    let Some(live) = exam.live.as_mut() else {
        return;
    };
    let next_relays = merged(&live.relays, &with_nat64(&exam.relays));
    let next_resolvers = merged(&live.resolvers, fresh_resolvers);
    let next = merged(&live.ips, fresh);
    let changed = next.len() != live.ips.len()
        || next_resolvers.len() != live.resolvers.len()
        || next_relays.len() != live.relays.len();
    if changed && super::enable_network_lockdown(&next, &next_resolvers, &next_relays).is_ok() {
        *live = Live {
            ips: next,
            resolvers: next_resolvers,
            relays: next_relays,
        };
    }
}

/// Old addresses are kept so open connections to them are not cut.
fn merged(current: &[String], fresh: &[String]) -> Vec<String> {
    let mut out = current.to_vec();
    for ip in fresh {
        if !out.contains(ip) {
            out.push(ip.clone());
        }
    }
    out
}

fn dns_resolvers() -> Vec<String> {
    all(&scutil_dns())
}

/// Empty when scutil could not be read.
pub(super) fn scutil_dns() -> String {
    Command::new("/usr/sbin/scutil")
        .arg("--dns")
        .bounded_output()
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_dns_server_is_allowed_before_the_lookup_that_needs_it() {
        let steps = std::cell::RefCell::new(Vec::new());
        follow(
            &["api.example".to_string()],
            |_| {
                steps.borrow_mut().push("lookup".to_string());
                vec!["192.0.2.11".to_string(), "192.0.2.12".to_string()]
            },
            || vec!["172.20.10.1".to_string()],
            |ips, resolvers| {
                steps
                    .borrow_mut()
                    .push(format!("allow {ips:?} {resolvers:?}"));
            },
        );
        assert_eq!(
            steps.into_inner(),
            [
                r#"allow [] ["172.20.10.1"]"#,
                "lookup",
                r#"allow ["192.0.2.11", "192.0.2.12"] []"#,
            ]
        );
    }

    #[test]
    fn merge_keeps_old_addresses_and_adds_new_ones() {
        let current = vec!["1.1.1.1".to_string(), "2.2.2.2".to_string()];
        let fresh = vec!["2.2.2.2".to_string(), "3.3.3.3".to_string()];
        assert_eq!(
            merged(&current, &fresh),
            vec!["1.1.1.1", "2.2.2.2", "3.3.3.3"]
        );
    }

    #[test]
    fn api_dns_refresh_retains_initial_dedicated_voice_relay() {
        let live = vec!["192.0.2.10".to_string(), "43.204.79.244".to_string()];
        assert_eq!(merged(&live, &[]), live);
        assert_eq!(
            merged(&live, &["192.0.2.11".to_string()]),
            ["192.0.2.10", "43.204.79.244", "192.0.2.11"]
        );
    }

    #[test]
    fn only_the_api_is_resolved_and_open_on_every_port() {
        assert!(resolve_allowlist(&["nonexistent.invalid".to_string()]).is_empty());
        // An API with IPv6 addresses only, as on a NAT64 network, is reachable.
        // This Mac's DNS servers are never in the list: read a second time after
        // a change of network, one of them would count as the API.
        let api = ["192.0.2.10".to_string(), "64:ff9b::c000:20a".to_string()];
        assert_eq!(resolve_allowlist(&api), api);

        let list = |ips: &[&str]| ips.iter().map(ToString::to_string).collect::<Vec<_>>();
        assert_eq!(
            on_every_port(
                &list(&["192.0.2.10", "9.9.9.9", "43.204.79.244"]),
                &list(&["9.9.9.9"]),
                &list(&["43.204.79.244"]),
            ),
            ["192.0.2.10"]
        );
    }
}
