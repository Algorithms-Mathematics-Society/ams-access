//! Keeps the pf allowlist usable for a whole exam.
//!
//! The helper's rules allow listed IPs and block everything else, and they are
//! resolved once at lockdown. Two things go stale under that: DNS (the
//! resolvers were not on the list, so once the cache expired no name could be
//! looked up) and the API's addresses (a failover or new load balancer IP cut
//! every locked Mac off). So the resolvers are allowed, and both are looked up
//! again every few seconds while the lockdown is live.

use crate::process_runner::CommandDeadlineExt;
use std::net::{IpAddr, Ipv4Addr, ToSocketAddrs};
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

/// Every allowed domain resolved to IPs, plus the system's DNS resolvers.
pub fn resolve_allowlist(domains: &[String]) -> Vec<String> {
    let ips = resolve_domains(domains);
    // Resolvers only when the API itself resolved to IPv4: the pf rules drop
    // IPv6, so a list of nothing but DNS servers (or IPv6-only API addresses on
    // a NAT64 network) must not pass for a working lockdown.
    if !ips.iter().any(|ip| ip.parse::<Ipv4Addr>().is_ok()) {
        return Vec::new();
    }
    merged(&ips, &dns_resolvers())
}

fn resolve_domains(domains: &[String]) -> Vec<String> {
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
    // them. Like an API without an IPv4 address: not a working lockdown.
    if blocked_dns(&dns).is_some() {
        return Err(
            "dns_blocked_by_lockdown: this Mac's DNS server is not reachable under lockdown".into(),
        );
    }
    // `ips` comes from resolve_allowlist: split the resolvers and relays back
    // out so the helper can hold them to their ports.
    let current = parse_scutil_resolvers(&dns);
    let (resolvers, ips): (Vec<String>, Vec<String>) = ips
        .iter()
        .filter(|ip| !relays.contains(ip))
        .cloned()
        .partition(|ip| current.contains(ip));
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
    follow(&domains, resolve_domains, dns_resolvers, allow);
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
    parse_scutil_resolvers(&scutil_dns())
}

/// Empty when scutil could not be read.
pub(super) fn scutil_dns() -> String {
    Command::new("/usr/sbin/scutil")
        .arg("--dns")
        .bounded_output()
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

/// The Mac's default DNS servers when lockdown blocks every one of them: IPv6
/// servers, which the rules drop, or a program on this Mac (Cloudflare WARP, a
/// DNS filter) whose own server is not in the rules. `None` when one of them
/// stays reachable, or nothing is known.
pub(super) fn blocked_dns(scutil: &str) -> Option<Vec<String>> {
    let servers = default_nameservers(scutil);
    let reachable = |server: &String| server.parse::<Ipv4Addr>().is_ok_and(|ip| !ip.is_loopback());
    (!servers.is_empty() && !servers.iter().any(reachable)).then_some(servers)
}

/// Nameservers of the resolvers that serve every name: those before the scoped
/// section and without a `domain` line (`/etc/resolver` files, mDNS and
/// split-tunnel VPNs have one).
fn default_nameservers(scutil: &str) -> Vec<String> {
    let general = scutil
        .split("(for scoped queries)")
        .next()
        .unwrap_or_default();
    general
        .split("resolver #")
        .skip(1)
        .filter(|resolver| {
            !resolver
                .lines()
                .any(|line| line.trim_start().starts_with("domain"))
        })
        .flat_map(str::lines)
        .filter(|line| line.trim_start().starts_with("nameserver["))
        .filter_map(|line| line.split_once(':'))
        .map(|(_, server)| server.trim().to_string())
        .collect()
}

/// `nameserver[0] : 192.168.1.1` lines. Scoped IPv6 (`fe80::1%en0`) does not
/// parse as an IP and is skipped; other IPv6 resolvers are kept, and the helper
/// drops them because the pf rules are IPv4-only.
fn parse_scutil_resolvers(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines().map(str::trim) {
        if !line.starts_with("nameserver[") {
            continue;
        }
        let Some((_, ip)) = line.split_once(':') else {
            continue;
        };
        let ip = ip.trim();
        if ip.parse::<IpAddr>().is_ok() && !out.iter().any(|known| known == ip) {
            out.push(ip.to_string());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_resolvers_across_scopes_without_duplicates() {
        let text = "DNS configuration\n\nresolver #1\n  search domain[0] : lan\n  nameserver[0] : 192.168.1.1\n  nameserver[1] : fe80::1%en0\n  nameserver[2] : 2001:4860:4860::8888\n  if_index : 14 (en0)\n\nDNS configuration (for scoped queries)\n\nresolver #1\n  nameserver[0] : 192.168.1.1\n";
        assert_eq!(
            parse_scutil_resolvers(text),
            vec![
                "192.168.1.1".to_string(),
                "2001:4860:4860::8888".to_string()
            ]
        );
    }

    #[test]
    fn dns_that_lockdown_cuts_off_is_recognised() {
        let dns = |default: &str| {
            format!(
                "DNS configuration\n\nresolver #1\n  search domain[0] : lan\n{default}  if_index : 14 (en0)\n  flags    : Request A records\n\nresolver #2\n  domain   : local\n  options  : mdns\n  timeout  : 5\n\nresolver #3\n  domain   : test\n  nameserver[0] : 127.0.0.1\n\nDNS configuration (for scoped queries)\n\nresolver #1\n  nameserver[0] : 192.168.1.1\n  if_index : 14 (en0)\n"
            )
        };
        // The usual router, also beside an IPv6 one, and with a local resolver
        // for a developer's own domain.
        assert_eq!(blocked_dns(&dns("  nameserver[0] : 192.168.1.1\n")), None);
        assert_eq!(
            blocked_dns(&dns(
                "  nameserver[0] : fe80::1%en0\n  nameserver[1] : 192.168.1.1\n"
            )),
            None
        );
        assert_eq!(
            blocked_dns(&dns(
                "  nameserver[0] : 127.0.2.2\n  nameserver[1] : 127.0.2.3\n"
            )),
            Some(vec!["127.0.2.2".to_string(), "127.0.2.3".to_string()])
        );
        assert_eq!(
            blocked_dns(&dns("  nameserver[0] : fe80::1%en0\n")),
            Some(vec!["fe80::1%en0".to_string()])
        );
        // Nothing readable is not evidence.
        assert_eq!(blocked_dns(""), None);
        assert_eq!(blocked_dns("No DNS configuration available\n"), None);
    }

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
    fn resolvers_are_not_added_when_the_api_did_not_resolve() {
        assert!(resolve_allowlist(&["nonexistent.invalid".to_string()]).is_empty());
        // IPv6-only API (NAT64): pf would allow only DNS and the relay.
        assert!(resolve_allowlist(&["2001:db8::10".to_string()]).is_empty());
    }
}
