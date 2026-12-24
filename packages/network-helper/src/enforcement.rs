//! Whether pf acts on the exam rules at all, read from the counters it keeps
//! for each rule.
//!
//! A packet that is not counted proves little: a content filter, a VPN or a
//! firewall program can take it before pf does. But every packet that does get to
//! pf is counted by the first exam rule, whatever becomes of it. So only this is
//! held against the rules: packets left the Mac again and again, among them two
//! kinds of our own, and not one exam rule counted anything.

// The app tells these answers from all other errors by their beginning.
/// Loading the rules again helps.
#[cfg(target_os = "macos")]
pub const NOT_ENFORCED: &str = "not_enforced: ";
/// Traffic certainly does not get to the rules.
#[cfg(target_os = "macos")]
pub const BYPASSED: &str = "bypassed: ";
/// Odd, and possibly harmless.
#[cfg(target_os = "macos")]
pub const UNCONFIRMED: &str = "unconfirmed: ";

/// Looks without any count, while packets left, before that means anything.
const LOOKS: u32 = 3;
/// Packets between two looks that make the network count as used. An idle Mac
/// sends a few that never get to pf, such as ARP.
const USED: u64 = 20;

pub fn switched_off(info: &str) -> bool {
    info.lines()
        .any(|line| line.trim_start().starts_with("Status: Disabled"))
}

/// Whether `pfctl -s rules` leads to the exam rules, which live in an anchor
/// under `com.apple/`.
pub fn leads_to_ours(main_rules: &str) -> bool {
    main_rules.lines().map(str::trim).any(|line| {
        line.starts_with("anchor ") && (line.contains("\"com.apple") || line.contains("\"*\""))
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Counted {
    NoRules,
    /// Evaluations and packets of all rules together.
    Total(u64),
    /// There are rules, without counters this can read.
    Unknown,
}

/// Reads `pfctl -v -s rules`.
pub fn counted(rules: &str) -> Counted {
    let mut any = false;
    let mut total = None;
    for line in rules.lines().map(str::trim) {
        any |= line.starts_with("pass ") || line.starts_with("block ");
        // "[ Evaluations: 793  Packets: 792  Bytes: 57024  States: 0 ]"
        if !line.starts_with("[ Evaluations:") {
            continue;
        }
        for name in ["Evaluations:", "Packets:"] {
            let count = line
                .split_once(name)
                .and_then(|(_, rest)| rest.split_whitespace().next()?.parse::<u64>().ok());
            let Some(count) = count else {
                return Counted::Unknown;
            };
            total = Some(total.unwrap_or(0u64).saturating_add(count));
        }
    }
    match (any, total) {
        (false, _) => Counted::NoRules,
        (true, Some(total)) => Counted::Total(total),
        (true, None) => Counted::Unknown,
    }
}

/// What the looks before this one saw.
pub struct History {
    last: Option<Look>,
    silent: u32,
}

#[derive(Clone, Copy)]
pub struct Look {
    /// What the exam rules counted so far.
    pub total: u64,
    /// Packets that left through a real interface so far.
    pub left: u64,
    /// The system took our own packets of both kinds after this look.
    pub sent: bool,
}

impl History {
    pub const fn new() -> Self {
        Self {
            last: None,
            silent: 0,
        }
    }

    /// Whether packets keep leaving without any exam rule counting one.
    pub fn silent(&mut self, now: Look) -> bool {
        let Some(last) = self.last.replace(now) else {
            return false;
        };
        if now.total > last.total {
            self.silent = 0;
        } else if now.total == last.total && last.sent && now.left.saturating_sub(last.left) >= USED
        {
            self.silent = self.silent.saturating_add(1);
        }
        // Fewer than before: the rules were loaded again, which says nothing.
        self.silent >= LOOKS
    }
}

/// Packets that left through every interface but the loopback one.
#[cfg(target_os = "macos")]
pub fn packets_left() -> Option<u64> {
    let mut first: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: `first` receives a list that stays valid until it is freed below.
    if unsafe { libc::getifaddrs(&mut first) } != 0 {
        return None;
    }
    let mut sum = 0u64;
    let mut next = first;
    while !next.is_null() {
        // SAFETY: an entry of that list; for AF_LINK its data is an if_data.
        unsafe {
            let entry = &*next;
            if !entry.ifa_addr.is_null()
                && i32::from((*entry.ifa_addr).sa_family) == libc::AF_LINK
                && entry.ifa_flags & libc::IFF_LOOPBACK as u32 == 0
                && !entry.ifa_data.is_null()
            {
                let data = std::ptr::read_unaligned(entry.ifa_data.cast::<libc::if_data>());
                sum = sum.saturating_add(u64::from(data.ifi_opackets));
            }
            next = entry.ifa_next;
        }
    }
    // SAFETY: freed once, and not used after this.
    unsafe { libc::freeifaddrs(first) };
    Some(sum)
}

/// A byte over UDP and the start of a TCP connection, to addresses that belong to
/// nobody (RFC 5737, RFC 3849). The rules must stop them; without rules the first
/// router drops them. True when the system took one of each kind.
#[cfg(target_os = "macos")]
pub fn send_probes() -> bool {
    use std::net::{SocketAddr, TcpStream, UdpSocket};
    let udp = |from: &str, to: &str| {
        UdpSocket::bind(from).is_ok_and(|socket| socket.send_to(&[0], to).is_ok())
    };
    let tcp = |to: &str| {
        to.parse::<SocketAddr>().is_ok_and(|to| {
            // Nobody answers: the time runs out when the packet was sent.
            TcpStream::connect_timeout(&to, std::time::Duration::from_millis(1))
                .is_err_and(|error| error.kind() == std::io::ErrorKind::TimedOut)
        })
    };
    let udp = [
        udp("0.0.0.0:0", "192.0.2.1:9"),
        udp("[::]:0", "[2001:db8::1]:9"),
    ];
    let tcp = [tcp("192.0.2.1:443"), tcp("[2001:db8::1]:443")];
    udp.contains(&true) && tcp.contains(&true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As macOS 26 prints it.
    fn rules(evaluated: u64, passed: u64, stopped: u64) -> String {
        format!(
            "pass out quick on lo0 all no state\n  \
             [ Evaluations: {evaluated}       Packets: 0         Bytes: 0           States: 0     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 0     ]\n\
             pass out quick from any to <ams_allowed> flags S/SA keep state\n  \
             [ Evaluations: 10        Packets: {passed}        Bytes: 9120        States: 2     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 2     ]\n\
             block drop out quick inet all\n  \
             [ Evaluations: 10        Packets: {stopped}       Bytes: 57024       States: 0     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 0     ]\n"
        )
    }

    /// A Mac under observation, one look after the other.
    struct Mac {
        history: History,
        rules: (u64, u64, u64),
        left: u64,
        sent: bool,
    }

    impl Mac {
        fn new() -> Self {
            let mut mac = Self {
                history: History::new(),
                rules: (800, 32, 792),
                left: 5_000,
                sent: true,
            };
            assert!(!mac.look());
            mac
        }

        fn look(&mut self) -> bool {
            let (evaluated, passed, stopped) = self.rules;
            let Counted::Total(total) = counted(&rules(evaluated, passed, stopped)) else {
                panic!("the counters are not read");
            };
            self.history.silent(Look {
                total,
                left: self.left,
                sent: self.sent,
            })
        }
    }

    #[test]
    fn rules_and_their_counters_are_read() {
        assert_eq!(counted(&rules(793, 32, 700)), Counted::Total(1545));
        assert_eq!(counted(""), Counted::NoRules);
        assert_eq!(
            counted("No ALTQ support in kernel\nALTQ related functions disabled\n"),
            Counted::NoRules
        );
        assert_eq!(counted("block drop out quick inet all\n"), Counted::Unknown);
        assert_eq!(
            counted("block drop out quick inet all\n[ Evaluations: x Packets: 1 ]\n"),
            Counted::Unknown
        );
    }

    #[test]
    fn a_filter_that_takes_the_probes_is_no_problem_while_other_traffic_is_counted() {
        // Something new each time, then only packets of an open connection.
        for change in [(3, 1, 0), (0, 40, 0)] {
            let mut mac = Mac::new();
            for _ in 0..20 {
                mac.left += 200;
                mac.rules.0 += change.0;
                mac.rules.1 += change.1;
                assert!(!mac.look());
            }
        }
    }

    #[test]
    fn an_idle_mac_and_one_without_a_network_are_no_problem() {
        // Even where a filter takes the probes as well, so nothing is counted.
        let mut idle = Mac::new();
        for _ in 0..100 {
            idle.left += USED - 1;
            assert!(!idle.look());
        }
        let mut offline = Mac::new();
        offline.sent = false;
        offline.look();
        for _ in 0..100 {
            offline.left += 100;
            assert!(!offline.look());
        }
    }

    #[test]
    fn packets_that_leave_past_every_rule_are_found_and_stay_found() {
        let mut mac = Mac::new();
        let mut looks = 0;
        loop {
            mac.left += 200;
            looks += 1;
            if mac.look() {
                break;
            }
        }
        assert_eq!(looks, LOOKS);
        // Loading the rules again sets the counters back. That is no traffic.
        mac.rules = (0, 0, 0);
        assert!(mac.look());
        mac.left += 200;
        assert!(mac.look());
        // One counted packet ends it.
        mac.rules.0 += 1;
        assert!(!mac.look());
    }

    #[test]
    fn the_state_and_the_main_rules_of_pf_are_read() {
        assert!(switched_off(
            "Status: Disabled for 0 days 00:01:02  Debug: Urgent\n"
        ));
        assert!(!switched_off(
            "Status: Enabled for 0 days 00:01:02  Debug: Urgent\n"
        ));
        assert!(!switched_off(""));

        let stock =
            "scrub-anchor \"com.apple/*\" all fragment reassemble\nanchor \"com.apple/*\" all\n";
        assert!(leads_to_ours(stock));
        assert!(!leads_to_ours(
            "scrub-anchor \"com.apple/*\" all fragment reassemble\npass all\n"
        ));
        assert!(!leads_to_ours("anchor \"other/*\" all\n"));
    }
}
