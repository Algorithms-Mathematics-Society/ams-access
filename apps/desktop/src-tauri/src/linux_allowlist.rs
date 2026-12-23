//! Keeps the exam firewall usable when the network changes during an exam.
//!
//! The helper lets through a list of addresses and nothing else. Two of them go
//! stale while the lockdown is up: the DNS servers, when the computer moves to
//! another network, and the exam server's own addresses. Both are checked while
//! the lockdown is live. macOS does the same (`platform_rs::macos::allowlist`).

use crate::{resolv_conf_nameservers, LINUX_NETWORK};
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// How long a new DNS server can stay blocked. Short, because the candidate is
/// offline for that time; the check reads two small files and nothing more.
const CHECK_EVERY: Duration = Duration::from_secs(10);
/// How often the exam server is looked up again on an unchanged network. Not
/// every computer keeps the answer, so this one may go out as a request.
const LOOK_UP_EVERY: Duration = Duration::from_secs(60);

/// What the live lockdown was built from.
#[derive(Clone, Debug, PartialEq)]
struct Live {
    /// Of the engagement in `LINUX_NETWORK`; a release makes it invalid.
    ticket: u64,
    domains: Vec<String>,
    /// The exam server and the voice relay: every port.
    ips: Vec<String>,
    /// DNS servers: DNS ports only.
    resolvers: Vec<String>,
}

impl Live {
    /// On other DNS servers, or `None` when they are the same. The old ones are
    /// dropped: they belong to a network this computer has left. An empty list
    /// is a file that is being written, not a computer without DNS.
    fn moved_to(&self, resolvers: Vec<String>) -> Option<Self> {
        (!resolvers.is_empty() && resolvers != self.resolvers).then(|| Self {
            resolvers,
            ..self.clone()
        })
    }

    /// With new addresses of the exam server, or `None` when all are known. Old
    /// ones are kept so that open connections to them are not cut.
    fn extended_by(&self, fresh: &[String]) -> Option<Self> {
        let ips = merged(&self.ips, fresh);
        (ips.len() != self.ips.len()).then(|| Self {
            ips,
            ..self.clone()
        })
    }

    fn apply(&self) -> Result<(), String> {
        platform_rs::linux::enable_scoped_network_lockdown(&self.ips, &self.resolvers)
    }
}

/// Locked only inside an operation of `LINUX_NETWORK` or on its own, never the
/// other way round.
static LIVE: Mutex<Option<Live>> = Mutex::new(None);
static FOLLOWER: AtomicBool = AtomicBool::new(false);

fn live() -> MutexGuard<'static, Option<Live>> {
    LIVE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The addresses of `domains`, together with those of a lockdown that is up for
/// them already: its own rules may be what keeps the lookup from working.
pub fn addresses(ticket: u64, domains: &[String]) -> Vec<String> {
    let known = live()
        .as_ref()
        .filter(|live| live.ticket == ticket && live.domains == domains)
        .map(|live| live.ips.clone())
        .unwrap_or_default();
    merged(&known, &look_up(domains))
}

/// Apply the lockdown and keep it current until it is released. Call it inside
/// `LINUX_NETWORK.apply`.
pub fn engage(ticket: u64, domains: Vec<String>, ips: Vec<String>) -> Result<(), String> {
    let next = Live {
        ticket,
        domains,
        ips,
        resolvers: resolv_conf_nameservers(),
    };
    next.apply()?;
    *live() = Some(next);
    if !FOLLOWER.swap(true, Ordering::SeqCst) {
        let spawned = std::thread::Builder::new()
            .name("ams-allowlist".into())
            .spawn(|| {
                let mut looked_up = Instant::now();
                loop {
                    std::thread::sleep(CHECK_EVERY);
                    follow(&mut looked_up);
                }
            });
        if spawned.is_err() {
            FOLLOWER.store(false, Ordering::SeqCst);
        }
    }
    Ok(())
}

fn follow(looked_up: &mut Instant) {
    let Some(current) = live().clone() else {
        return;
    };
    // The new DNS server goes into the rules first and on its own: until then a
    // lookup through it would wait out its whole timeout.
    let moved = change(current.ticket, |live| {
        live.moved_to(resolv_conf_nameservers())
    });
    if moved || looked_up.elapsed() >= LOOK_UP_EVERY {
        // Without any lock: a slow lookup must not hold up a release.
        let fresh = look_up(&current.domains);
        *looked_up = Instant::now();
        change(current.ticket, |live| live.extended_by(&fresh));
    }
}

/// Replace the live rules when `next` has something new, and say whether it had.
/// A change that fails leaves the old rules up and is tried again next time.
fn change(ticket: u64, next: impl FnOnce(&Live) -> Option<Live>) -> bool {
    let done = LINUX_NETWORK.adjust(ticket, || {
        let mut live = live();
        let Some(next) = live
            .as_ref()
            .filter(|live| live.ticket == ticket)
            .and_then(next)
        else {
            return false;
        };
        if let Err(error) = next.apply() {
            eprintln!("AMS network: could not follow a change of network: {error}");
            return false;
        }
        *live = Some(next);
        true
    });
    done.unwrap_or_else(|| {
        // Released, or engaged anew, meanwhile.
        live().take_if(|live| live.ticket == ticket);
        false
    })
}

fn look_up(domains: &[String]) -> Vec<String> {
    let mut ips = Vec::new();
    for domain in domains {
        if let Ok(ip) = domain.parse::<IpAddr>() {
            ips = merged(&ips, &[ip.to_string()]);
        } else if let Ok(found) = (domain.as_str(), 443).to_socket_addrs() {
            let found: Vec<String> = found.map(|address| address.ip().to_string()).collect();
            ips = merged(&ips, &found);
        }
    }
    ips
}

fn merged(current: &[String], fresh: &[String]) -> Vec<String> {
    let mut all = current.to_vec();
    for ip in fresh {
        if !all.contains(ip) {
            all.push(ip.clone());
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn at_home() -> Live {
        Live {
            ticket: 1,
            domains: list(&["api.example"]),
            ips: list(&["192.0.2.10", "43.204.79.244"]),
            resolvers: list(&["192.168.1.1"]),
        }
    }

    #[test]
    fn another_network_replaces_the_dns_servers_and_nothing_else() {
        let moved = at_home().moved_to(list(&["172.20.10.1"])).unwrap();
        assert_eq!(moved.resolvers, ["172.20.10.1"]);
        assert_eq!(moved.ips, at_home().ips);
        assert!(!moved.ips.contains(&"192.168.1.1".to_string()));
    }

    #[test]
    fn the_same_network_or_an_unreadable_file_changes_nothing() {
        assert_eq!(at_home().moved_to(list(&["192.168.1.1"])), None);
        assert_eq!(at_home().moved_to(Vec::new()), None);
    }

    #[test]
    fn a_new_address_of_the_exam_server_is_added_and_the_relay_stays() {
        let more = at_home()
            .extended_by(&list(&["192.0.2.11", "192.0.2.10"]))
            .unwrap();
        assert_eq!(more.ips, ["192.0.2.10", "43.204.79.244", "192.0.2.11"]);
        assert_eq!(more.resolvers, at_home().resolvers);
        assert_eq!(at_home().extended_by(&list(&["192.0.2.10"])), None);
        assert_eq!(at_home().extended_by(&[]), None, "a failed lookup");
    }

    #[test]
    fn literal_addresses_need_no_lookup_and_are_listed_once() {
        let domains = list(&["192.0.2.10", "2001:db8:0::10", "192.0.2.10"]);
        assert_eq!(look_up(&domains), ["192.0.2.10", "2001:db8::10"]);
    }
}
