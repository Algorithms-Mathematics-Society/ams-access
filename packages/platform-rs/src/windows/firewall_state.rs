//! Whether Windows acts on our firewall rules at all. It keeps and lists rules
//! that have no effect, so rules that are there prove nothing.

/// One kind of network this computer is connected to right now.
pub(super) struct Network {
    pub kind: &'static str,
    /// The setting of this computer, which a policy of the organisation can
    /// override without changing it.
    pub switched_on: bool,
    /// What such a policy says, if anything.
    pub policy_on: Option<bool>,
    pub policy_keeps_local_rules: Option<bool>,
}

/// Why the exam rules have no effect, for the record of the exam. More than one
/// network can be connected, and one without a firewall is enough.
pub(super) fn problem(networks: &[Network], rules_overridden: bool) -> Option<String> {
    for network in networks {
        let by = match (network.policy_on, network.switched_on) {
            (Some(false), _) => " by a policy of the organisation",
            (None, false) => "",
            _ => continue,
        };
        return Some(format!(
            "Windows Firewall is switched off{by} on the {} network, so the exam rules have no effect",
            network.kind
        ));
    }
    let ignored = |network: &Network| network.policy_keeps_local_rules == Some(false);
    (rules_overridden || networks.iter().any(ignored)).then(|| {
        "A policy of the organisation makes Windows Firewall ignore the exam rules".to_owned()
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum FirewallChange {
    Lost(String),
    Restored,
}

/// Follows the answers during an exam and says when there is something to
/// record. One bad answer is not enough: while Windows changes to another
/// network, or its service is busy, one can be wrong.
#[derive(Default)]
pub struct FirewallWatch {
    suspected: bool,
    lost: bool,
}

impl FirewallWatch {
    /// `answer` is what is wrong, if anything.
    pub fn answer(&mut self, answer: Option<String>) -> Option<FirewallChange> {
        let Some(problem) = answer else {
            self.suspected = false;
            return std::mem::take(&mut self.lost).then_some(FirewallChange::Restored);
        };
        let again = std::mem::replace(&mut self.suspected, true);
        (again && !std::mem::replace(&mut self.lost, true)).then_some(FirewallChange::Lost(problem))
    }

    /// Whether to ask again soon instead of at the usual time.
    pub fn unsure(&self) -> bool {
        self.suspected && !self.lost
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn network(kind: &'static str, switched_on: bool) -> Network {
        Network {
            kind,
            switched_on,
            policy_on: None,
            policy_keeps_local_rules: None,
        }
    }

    #[test]
    fn a_firewall_in_order_and_no_network_are_no_problem() {
        assert_eq!(problem(&[], false), None);
        assert_eq!(problem(&[network("private", true)], false), None);
        let managed = Network {
            policy_on: Some(true),
            policy_keeps_local_rules: Some(true),
            ..network("domain", true)
        };
        assert_eq!(problem(&[managed], false), None);
    }

    #[test]
    fn one_network_without_a_firewall_is_enough() {
        let networks = [network("private", true), network("public", false)];
        let reason = problem(&networks, false).unwrap();
        assert!(reason.contains("switched off on the public network"));
    }

    /// Windows goes on reporting the computer's own setting when a policy
    /// decides, in both directions.
    #[test]
    fn a_policy_counts_more_than_the_setting_of_the_computer() {
        let policy = |on, switched_on| Network {
            policy_on: Some(on),
            ..network("domain", switched_on)
        };
        let reason = problem(&[policy(false, true)], false).unwrap();
        assert!(reason.contains("off by a policy"), "{reason}");
        assert_eq!(problem(&[policy(true, false)], false), None);
    }

    #[test]
    fn a_policy_that_ignores_local_rules_is_a_problem() {
        let strict = Network {
            policy_keeps_local_rules: Some(false),
            ..network("domain", true)
        };
        for (networks, overridden) in [
            (vec![network("private", true), strict], false),
            (vec![network("domain", true)], true),
        ] {
            let reason = problem(&networks, overridden).unwrap();
            assert!(reason.contains("ignore the exam rules"), "{reason}");
        }
    }

    #[test]
    fn only_a_second_bad_answer_is_recorded_and_only_once() {
        let mut watch = FirewallWatch::default();
        let bad = || Some("off".to_owned());
        assert_eq!(watch.answer(None), None);
        // One wrong answer during a change of network.
        assert_eq!(watch.answer(bad()), None);
        assert!(watch.unsure());
        assert_eq!(watch.answer(None), None);
        assert!(!watch.unsure());

        assert_eq!(watch.answer(bad()), None);
        assert_eq!(
            watch.answer(bad()),
            Some(FirewallChange::Lost("off".into()))
        );
        assert_eq!(watch.answer(bad()), None);
        assert!(!watch.unsure());
        assert_eq!(watch.answer(None), Some(FirewallChange::Restored));
        assert_eq!(watch.answer(None), None);
    }
}
