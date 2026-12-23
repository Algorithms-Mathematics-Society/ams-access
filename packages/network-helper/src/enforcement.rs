//! Whether pf acts on the exam rules at all, read from the counters it keeps
//! for each rule.

/// The app tells these answers from all other errors by this beginning.
#[cfg(target_os = "macos")]
pub const NOT_ENFORCED: &str = "not_enforced: ";

/// What the block rules in `pfctl -v -s rules` have stopped so far.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Counted {
    /// There is no block rule.
    NoRules,
    Packets(u64),
    /// There is one, without a counter this can read.
    Unknown,
}

pub fn counted(rules: &str) -> Counted {
    let mut total = Counted::NoRules;
    let mut lines = rules.lines().map(str::trim).filter(|line| !line.is_empty());
    while let Some(line) = lines.next() {
        if !line.starts_with("block ") {
            continue;
        }
        // "[ Evaluations: 793  Packets: 792  Bytes: 57024  States: 0 ]"
        let packets = lines
            .next()
            .and_then(|counters| counters.split_once("Packets:"))
            .and_then(|(_, rest)| rest.split_whitespace().next()?.parse::<u64>().ok());
        total = match (total, packets) {
            (Counted::Unknown, _) | (_, None) => return Counted::Unknown,
            (Counted::NoRules, Some(packets)) => Counted::Packets(packets),
            (Counted::Packets(sum), Some(packets)) => Counted::Packets(sum + packets),
        };
    }
    total
}

/// What is wrong, if anything is known to be. `sent` says that the system took
/// the probes: without a network it refuses them, and nothing can be said.
pub fn problem(
    before: Counted,
    after: Counted,
    sent: bool,
    info: impl FnOnce() -> Result<String, String>,
) -> Option<&'static str> {
    match (before, after) {
        (_, Counted::NoRules) => return Some("the exam rules are no longer in pf"),
        (Counted::Packets(before), Counted::Packets(after)) if after <= before && sent => {}
        _ => return None,
    }
    let off = info().is_ok_and(|info| {
        info.lines()
            .any(|line| line.trim_start().starts_with("Status: Disabled"))
    });
    Some(if off {
        "pf is switched off"
    } else {
        "pf is on, but traffic does not reach the exam rules"
    })
}

/// One byte to an address of each family that belongs to nobody (RFC 5737, RFC
/// 3849). The rules must stop it; without them the first router drops it. True
/// when the system took one of them.
#[cfg(target_os = "macos")]
pub fn send_probes() -> bool {
    use std::net::UdpSocket;
    let send = |from: &str, to: &str| {
        UdpSocket::bind(from).is_ok_and(|socket| socket.send_to(&[0], to).is_ok())
    };
    let v4 = send("0.0.0.0:0", "192.0.2.1:9");
    let v6 = send("[::]:0", "[2001:db8::1]:9");
    v4 || v6
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As macOS 26 prints it.
    fn rules(v4: u64, v6: u64) -> String {
        format!(
            "pass out quick from any to <ams_allowed> flags S/SA keep state\n  \
             [ Evaluations: 812       Packets: 32        Bytes: 9120        States: 2     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 2     ]\n\
             block drop out quick inet all\n  \
             [ Evaluations: 793       Packets: {v4}       Bytes: 57024       States: 0     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 0     ]\n\
             block drop out quick inet6 all\n  \
             [ Evaluations: 1         Packets: {v6}         Bytes: 72          States: 0     ]\n  \
             [ Inserted: uid 0 pid 4711 State Creations: 0     ]\n"
        )
    }

    #[test]
    fn only_what_the_block_rules_stopped_is_counted() {
        assert_eq!(counted(&rules(792, 1)), Counted::Packets(793));
        assert_eq!(counted(""), Counted::NoRules);
        let other = "block drop out quick inet all\nblock drop out quick inet6 all\n";
        assert_eq!(counted(other), Counted::Unknown);
    }

    #[test]
    fn a_probe_that_was_not_stopped_is_a_problem_and_says_why() {
        let count = |v4, v6| counted(&rules(v4, v6));
        let info = |status: &str| {
            Ok(format!(
                "Status: {status} for 0 days 00:01:02  Debug: Urgent\n"
            ))
        };
        let off = problem(count(5, 1), count(5, 1), true, || info("Disabled"));
        assert_eq!(off, Some("pf is switched off"));
        for answer in [info("Enabled"), Err("no answer".into())] {
            let reason = problem(count(5, 1), count(5, 1), true, || answer).unwrap();
            assert!(reason.contains("does not reach"), "{reason}");
        }
        let gone = problem(count(5, 1), Counted::NoRules, true, || info("Enabled"));
        assert!(gone.unwrap().contains("no longer in pf"));
    }

    #[test]
    fn a_doubt_is_no_problem() {
        let count = |v4| counted(&rules(v4, 0));
        let never = || panic!("there is nothing to explain");
        // Stopped, no network to send into, and counters this cannot read.
        assert_eq!(problem(count(5), count(6), true, never), None);
        assert_eq!(problem(count(5), count(5), false, never), None);
        assert_eq!(
            problem(Counted::Unknown, Counted::Unknown, true, never),
            None
        );
    }
}
