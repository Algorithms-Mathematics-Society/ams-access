//! Keeps the pf allowlist usable for a whole exam.
//!
//! The helper's rules allow listed IPs and block everything else, and they are
//! resolved once at lockdown. Two things go stale under that: DNS (the
//! resolvers were not on the list, so once the cache expired no name could be
//! looked up) and the API's addresses (a failover or new load balancer IP cut
//! every locked Mac off). So the resolvers are allowed, and both are looked up
//! again every few seconds while the lockdown is live.

use super::dns_servers::{all, blocked_by_lockdown, ipv6_only};
use crate::process_runner::CommandDeadlineExt;
use std::net::{IpAddr, ToSocketAddrs};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// How long a new DNS server or a new API address can stay blocked. Short,
/// because the candidate is offline for that time; the lookup is answered from
/// the system's DNS cache until the record expires, so it costs no traffic.
const REFRESH_EVERY: Duration = Duration::from_secs(10);

struct Live {
    domains: Vec<String>,
    /// The API's addresses: every port.
    ips: Vec<String>,
    /// DNS servers: port 53/853 only.
    resolvers: Vec<String>,
    /// Voice relays: TURN ports only.
    relays: Vec<String>,
}

/// What the live lockdown was built from; `None` once it is released.
static LIVE: Mutex<Option<Live>> = Mutex::new(None);
static REFRESHER: AtomicBool = AtomicBool::new(false);

/// Whether a network lockdown of this process is live.
pub(super) fn live() -> bool {
    LIVE.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .is_some()
}

/// Every allowed domain resolved to IPs. Without the DNS servers, which
/// `enable_and_follow` reads itself: a list of nothing but DNS servers must not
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
/// `relays` (also listed in `ips`) are held to the TURN ports by the helper.
pub fn enable_and_follow(
    domains: &[String],
    ips: &[String],
    relays: &[String],
) -> Result<(), String> {
    let mut live = LIVE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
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
    let ips = on_every_port(ips, &resolvers, relays);
    super::enable_network_lockdown(&ips, &resolvers, relays)?;
    *live = Some(Live {
        domains: domains.to_vec(),
        ips,
        resolvers,
        relays: relays.to_vec(),
    });
    drop(live);
    if !REFRESHER.swap(true, Ordering::SeqCst) {
        let spawned = std::thread::Builder::new()
            .name("ams-allowlist-refresh".into())
            .spawn(|| loop {
                std::thread::sleep(REFRESH_EVERY);
                refresh();
            });
        if spawned.is_err() {
            REFRESHER.store(false, Ordering::SeqCst);
        }
    }
    Ok(())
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
    *LIVE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
}

fn refresh() {
    let Some(domains) = LIVE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .map(|live| live.domains.clone())
    else {
        return;
    };
    follow(&domains, resolve_allowlist, dns_resolvers, allow);
}

/// The current DNS servers go into the rules first and on their own: after a
/// move to another network the new server is blocked until then, and a lookup
/// through it would wait out its whole timeout.
fn follow(
    domains: &[String],
    lookup: impl Fn(&[String]) -> Vec<String>,
    resolvers: impl Fn() -> Vec<String>,
    mut allow: impl FnMut(&[String], &[String], &[String]),
) {
    allow(domains, &[], &resolvers());
    // Resolved without the lock: a slow lookup must not hold up a release.
    allow(domains, &lookup(domains), &[]);
}

/// Add what is new to the live rules. No change, no request.
fn allow(domains: &[String], fresh: &[String], fresh_resolvers: &[String]) {
    let mut guard = LIVE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(live) = guard.as_mut().filter(|live| live.domains == domains) else {
        return; // released, or re-armed for another contest, meanwhile
    };
    let next = merged(&live.ips, fresh);
    let next_resolvers = merged(&live.resolvers, fresh_resolvers);
    let changed = next.len() != live.ips.len() || next_resolvers.len() != live.resolvers.len();
    if changed && super::enable_network_lockdown(&next, &next_resolvers, &live.relays).is_ok() {
        live.ips = next;
        live.resolvers = next_resolvers;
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
            |_, ips, resolvers| {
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
