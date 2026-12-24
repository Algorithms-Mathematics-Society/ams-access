//! Whether the exam rules are still in a Linux firewall table as they were
//! loaded, read from the output of `iptables -S`.
//!
//! Other programs work on the same table: a firewall that is reloaded, a VPN, a
//! container service. Most only add rules of their own, and some empty the table.
//! The rules are compared with what the same tool said about them right after
//! they were loaded, because each version of it writes them a little differently.

// The app tells these answers from all other errors by their beginning.
/// Loading the rules again helps.
pub const NOT_ENFORCED: &str = "not_enforced: ";
/// Odd, and possibly harmless.
pub const UNCONFIRMED: &str = "unconfirmed: ";

/// The rules of our chain, in their order.
fn own_rules(listing: &str, chain: &str) -> Vec<String> {
    let begin = format!("-A {chain} ");
    listing
        .lines()
        .filter(|line| line.starts_with(&begin))
        .map(str::to_string)
        .collect()
}

/// What to compare with later. `None` when another program changed something
/// since the `loaded` rules were put there.
pub fn as_loaded(listing: &str, chain: &str, loaded: usize) -> Option<Vec<String>> {
    Some(own_rules(listing, chain)).filter(|rules| rules.len() == loaded)
}

/// An error that begins with neither of the two above means that nothing is known.
pub fn check(listing: &str, chain: &str, loaded: Option<&[String]>) -> Result<(), String> {
    // Every list of this table names the policy of OUTPUT.
    if !listing.lines().any(|line| line.starts_with("-P OUTPUT ")) {
        return Err("the firewall rules could not be read".into());
    }
    let own = own_rules(listing, chain);
    let ours = format!("-A OUTPUT -j {chain}");
    let output: Vec<&str> = listing
        .lines()
        .filter(|line| line.starts_with("-A OUTPUT "))
        .collect();
    let Some(before) = output.iter().position(|line| *line == ours) else {
        return Err(format!(
            "{NOT_ENFORCED}the exam rules were no longer in the firewall. Another program can do this when it resets or reloads the firewall"
        ));
    };
    let complete = match loaded {
        Some(loaded) => own == loaded,
        None => own.last() == Some(&format!("-A {chain} -j DROP")),
    };
    if !complete {
        return Err(format!(
            "{NOT_ENFORCED}the exam rules in the firewall were changed. Another program can do this when it resets or reloads the firewall"
        ));
    }
    if output[..before].contains(&"-A OUTPUT -j ACCEPT") {
        return Err(format!(
            "{NOT_ENFORCED}another firewall rule let everything through before the exam rules"
        ));
    }
    if before != 0 {
        return Err(format!(
            "{UNCONFIRMED}Another program put a firewall rule before them"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIVE: &str = "-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT\n\
        -N AMS_PROCTOR\n-A OUTPUT -j AMS_PROCTOR\n\
        -A AMS_PROCTOR -o lo -j ACCEPT\n\
        -A AMS_PROCTOR -d 192.0.2.1/32 -j ACCEPT\n\
        -A AMS_PROCTOR -d 9.9.9.9/32 -p udp -m udp --dport 53 -j ACCEPT\n\
        -A AMS_PROCTOR -j DROP\n";

    fn look(listing: &str) -> Result<(), String> {
        check(
            listing,
            "AMS_PROCTOR",
            as_loaded(LIVE, "AMS_PROCTOR", 4).as_deref(),
        )
    }

    fn gone(listing: &str) -> bool {
        look(listing).is_err_and(|error| error.starts_with(NOT_ENFORCED))
    }

    #[test]
    fn rules_of_other_programs_after_ours_change_nothing() {
        assert_eq!(look(LIVE), Ok(()));
        let ufw = format!(
            "{LIVE}-N ufw-before-output\n-A OUTPUT -j ufw-before-output\n\
             -A OUTPUT -j ACCEPT\n-A ufw-before-output -o lo -j ACCEPT\n"
        );
        assert_eq!(look(&ufw), Ok(()));
        assert_eq!(
            look(&LIVE.replace("-P FORWARD ACCEPT", "-P FORWARD DROP")),
            Ok(())
        );
    }

    #[test]
    fn missing_or_changed_rules_are_noticed() {
        let without = |line: &str| {
            assert!(LIVE.contains(line), "{line}");
            LIVE.replace(line, "")
        };
        // The whole table emptied, only its rules, and only OUTPUT.
        assert!(gone(
            "-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT\n"
        ));
        assert!(gone("-P OUTPUT ACCEPT\n-N AMS_PROCTOR\n"));
        assert!(gone(&without("-A OUTPUT -j AMS_PROCTOR\n")));
        // Our chain without a rule, with one more, and in another order.
        assert!(gone(&without("-A AMS_PROCTOR -j DROP\n")));
        assert!(gone(&without("-A AMS_PROCTOR -d 192.0.2.1/32 -j ACCEPT\n")));
        assert!(gone(&LIVE.replace(
            "-A AMS_PROCTOR -o lo -j ACCEPT\n",
            "-A AMS_PROCTOR -j ACCEPT\n-A AMS_PROCTOR -o lo -j ACCEPT\n"
        )));
    }

    #[test]
    fn a_rule_before_ours_counts_as_open_only_when_it_lets_everything_through() {
        let before = |rule: &str| {
            LIVE.replace(
                "-A OUTPUT -j AMS_PROCTOR",
                &format!("-A OUTPUT {rule}\n-A OUTPUT -j AMS_PROCTOR"),
            )
        };
        assert!(gone(&before("-j ACCEPT")));
        for harmless in [
            "-j LOG",
            "-o tun0 -j ACCEPT",
            "-m owner --uid-owner 0 -j DROP",
        ] {
            let answer = look(&before(harmless)).unwrap_err();
            assert!(answer.starts_with(UNCONFIRMED), "{answer}");
        }
    }

    #[test]
    fn a_listing_that_cannot_be_read_says_nothing_about_the_rules() {
        for listing in ["", "iptables: Resource temporarily unavailable.\n"] {
            let answer = look(listing).unwrap_err();
            assert!(!answer.starts_with(NOT_ENFORCED) && !answer.starts_with(UNCONFIRMED));
        }
    }

    #[test]
    fn without_a_record_of_the_loaded_rules_the_end_of_the_chain_decides() {
        assert_eq!(as_loaded(LIVE, "AMS_PROCTOR", 5), None, "changed meanwhile");
        assert_eq!(check(LIVE, "AMS_PROCTOR", None), Ok(()));
        let open = LIVE.replace("-A AMS_PROCTOR -j DROP\n", "");
        assert!(check(&open, "AMS_PROCTOR", None).is_err());
    }
}
