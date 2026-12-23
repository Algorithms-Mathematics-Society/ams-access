//! The Mac's DNS servers, read from `scutil --dns`, and which of them an exam
//! can use. Text only, so it is tested on every system.

use std::net::IpAddr;

/// The Mac's default DNS servers when lockdown cuts off every one of them: a
/// program on this Mac (Cloudflare WARP, a DNS filter) asks a server of its own
/// that is not in the rules. `None` when one of them stays reachable, or
/// nothing is known.
pub(super) fn blocked_by_lockdown(scutil: &str) -> Option<Vec<String>> {
    without_any(scutil, |ip| !ip.is_loopback())
}

/// Whether the default DNS servers are reached over IPv6 only, which a network
/// helper before protocol 5 blocks.
pub(super) fn ipv6_only(scutil: &str) -> bool {
    without_any(scutil, |ip| ip.is_ipv4() && !ip.is_loopback()).is_some()
}

/// The default servers, when there are some and none of them is `usable`.
fn without_any(scutil: &str, usable: impl Fn(IpAddr) -> bool) -> Option<Vec<String>> {
    let servers = default_servers(scutil);
    let usable = |server: &String| address(server).is_some_and(&usable);
    (!servers.is_empty() && !servers.iter().any(usable)).then_some(servers)
}

/// Nameservers of the resolvers that serve every name: those before the scoped
/// section and without a `domain` line (`/etc/resolver` files, mDNS and
/// split-tunnel VPNs have one).
fn default_servers(scutil: &str) -> Vec<String> {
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
        .filter_map(server)
        .map(str::to_string)
        .collect()
}

/// Every DNS server of the Mac, each once. Without the interface a link-local
/// one is written with (`fe80::1%en0`): a network helper of an earlier release
/// refuses the whole lockdown over it.
pub(super) fn all(scutil: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for ip in scutil.lines().filter_map(server).filter_map(address) {
        let ip = ip.to_string();
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    out
}

/// The server in a `nameserver[0] : 192.168.1.1` line.
fn server(line: &str) -> Option<&str> {
    let line = line.trim().strip_prefix("nameserver[")?;
    line.split_once(':').map(|(_, server)| server.trim())
}

fn address(server: &str) -> Option<IpAddr> {
    server.split('%').next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn servers_are_read_across_scopes_without_duplicates() {
        let text = "DNS configuration\n\nresolver #1\n  search domain[0] : lan\n  nameserver[0] : 192.168.1.1\n  nameserver[1] : fe80::1%en0\n  nameserver[2] : 2001:4860:4860::8888\n  nameserver[3] : unknown\n  if_index : 14 (en0)\n\nDNS configuration (for scoped queries)\n\nresolver #1\n  nameserver[0] : 192.168.1.1\n";
        assert_eq!(
            all(text),
            ["192.168.1.1", "fe80::1", "2001:4860:4860::8888"]
        );
    }

    #[test]
    fn dns_that_lockdown_cuts_off_is_recognised() {
        let dns = |default: &str| {
            format!(
                "DNS configuration\n\nresolver #1\n  search domain[0] : lan\n{default}  if_index : 14 (en0)\n  flags    : Request A records\n\nresolver #2\n  domain   : local\n  options  : mdns\n  timeout  : 5\n\nresolver #3\n  domain   : test\n  nameserver[0] : 127.0.0.1\n\nDNS configuration (for scoped queries)\n\nresolver #1\n  nameserver[0] : 192.168.1.1\n  if_index : 14 (en0)\n"
            )
        };
        // The usual router, and with a local resolver for a developer's own
        // domain. IPv6 servers alone are what a network without IPv4 has.
        for reachable in [
            "  nameserver[0] : 192.168.1.1\n",
            "  nameserver[0] : fe80::1%en0\n  nameserver[1] : 192.168.1.1\n",
            "  nameserver[0] : fe80::1%en0\n",
            "  nameserver[0] : 2001:4860:4860::6464\n",
        ] {
            assert_eq!(blocked_by_lockdown(&dns(reachable)), None, "{reachable}");
            // An older helper lets IPv4 servers through and no others.
            let ipv4 = reachable.contains("192.168.1.1");
            assert_eq!(ipv6_only(&dns(reachable)), !ipv4, "{reachable}");
        }
        for local in [&["127.0.2.2", "127.0.2.3"][..], &["::1"]] {
            let lines: String = (local.iter().enumerate())
                .map(|(index, server)| format!("  nameserver[{index}] : {server}\n"))
                .collect();
            let blocked = blocked_by_lockdown(&dns(&lines)).unwrap();
            assert_eq!(blocked, local);
        }
        // Nothing readable is not evidence.
        assert!(!ipv6_only(""));
        assert_eq!(blocked_by_lockdown(""), None);
        assert_eq!(
            blocked_by_lockdown("No DNS configuration available\n"),
            None
        );
    }
}
