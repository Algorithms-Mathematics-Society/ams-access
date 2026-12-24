//! Whether Windows acts on our firewall rules at all. It keeps and lists rules
//! that have no effect, so rules that are there prove nothing.

use super::firewall_probe::Reach;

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

/// Why rules have no effect.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Problem {
    Off {
        network: &'static str,
        by_policy: bool,
    },
    Ignored,
}

/// For the record of the exam.
impl std::fmt::Display for Problem {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Off { network, by_policy } => {
                let by = if *by_policy {
                    " by a policy of the organisation"
                } else {
                    ""
                };
                write!(out, "Windows Firewall is switched off{by} on the {network} network, so the exam rules have no effect")
            }
            Self::Ignored => out.write_str(
                "A policy of the organisation makes Windows Firewall ignore the exam rules",
            ),
        }
    }
}

/// What the candidate can do about it before the exam. `None` stands for a
/// firewall that does not answer.
pub(super) fn advice(problem: Option<Problem>) -> &'static str {
    match problem {
        Some(Problem::Off {
            by_policy: false, ..
        }) => "Windows Firewall is switched off, so it cannot protect the contest. Open the firewall settings, select the network marked active and switch Microsoft Defender Firewall on. Then retry.",
        Some(Problem::Off { by_policy: true, .. }) => "The organization that manages this computer has switched Windows Firewall off, so it cannot protect the contest. Only the person who manages this computer can switch it on.",
        Some(Problem::Ignored) => "The organization that manages this computer does not let Windows Firewall use the contest settings. Only the person who manages this computer can change that.",
        None => "Windows Firewall does not answer, so it cannot protect the contest. Restart the computer, then open AMS Access again.",
    }
}

/// More than one network can be connected, and one without a firewall is enough.
pub(super) fn problem(networks: &[Network], rules_overridden: bool) -> Option<Problem> {
    for network in networks {
        let by_policy = match (network.policy_on, network.switched_on) {
            (Some(false), _) => true,
            (None, false) => false,
            _ => continue,
        };
        return Some(Problem::Off {
            network: network.kind,
            by_policy,
        });
    }
    let ignored = |network: &Network| network.policy_keeps_local_rules == Some(false);
    (rules_overridden || networks.iter().any(ignored)).then_some(Problem::Ignored)
}

/// Whether the exam rules have an effect right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FirewallAnswer {
    Fine,
    /// Windows sees no problem, but whether a connection gets out is not known.
    Unproven,
    /// Windows says why they have none.
    Reported(String),
    /// Seen by trying, whatever Windows says.
    Tried(String),
}

/// `reported` is the answer of Windows, or why there was none. `other` is the
/// name of a firewall that has taken the place of Windows Firewall.
pub(super) fn answer(
    reported: Result<Option<Problem>, String>,
    other: Option<String>,
    reach: Reach,
) -> FirewallAnswer {
    match (reported, reach, other) {
        // One network can be in order while another one is not.
        (Ok(Some(problem)), _, _) => FirewallAnswer::Reported(problem.to_string()),
        // No answer in time, but the rules act.
        (_, Reach::Blocked, _) => FirewallAnswer::Fine,
        (Err(error), _, _) => FirewallAnswer::Reported(error),
        (_, Reach::LetOut, None) => FirewallAnswer::Tried(
            "A connection the exam rules forbid went through, so they have no effect".to_owned(),
        ),
        (_, Reach::LetOut, Some(other)) => FirewallAnswer::Tried(format!(
            "A connection the exam rules forbid went through: {other} is in use instead of Windows Firewall"
        )),
        (_, Reach::Unknown, Some(other)) => FirewallAnswer::Reported(format!(
            "{other} is in use instead of Windows Firewall, so the exam rules may have no effect"
        )),
        (_, Reach::Unknown, None) => FirewallAnswer::Unproven,
    }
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
    /// The last bad answer came from trying, so only trying can end it.
    tried: bool,
}

impl FirewallWatch {
    pub fn answer(&mut self, answer: FirewallAnswer) -> Option<FirewallChange> {
        let (problem, tried) = match answer {
            FirewallAnswer::Reported(problem) => (problem, false),
            FirewallAnswer::Tried(problem) => (problem, true),
            // The network is away for a moment. That puts nothing right.
            FirewallAnswer::Unproven if self.tried && self.lost => return None,
            FirewallAnswer::Fine | FirewallAnswer::Unproven => {
                self.suspected = false;
                self.tried = false;
                return std::mem::take(&mut self.lost).then_some(FirewallChange::Restored);
            }
        };
        self.tried = tried;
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
        let reason = problem(&networks, false).unwrap().to_string();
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
        let reason = problem(&[policy(false, true)], false).unwrap().to_string();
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
            let reason = problem(&networks, overridden).unwrap().to_string();
            assert!(reason.contains("ignore the exam rules"), "{reason}");
        }
    }

    /// The candidate reads these, so they say what happened and what to do.
    #[test]
    fn every_problem_has_its_advice() {
        let off = |by_policy| {
            Some(Problem::Off {
                network: "public",
                by_policy,
            })
        };
        assert!(advice(off(false)).contains("switch Microsoft Defender Firewall on"));
        for managed in [off(true), Some(Problem::Ignored)] {
            assert!(advice(managed).contains("the person who manages this computer"));
        }
        assert!(advice(None).contains("Restart the computer"));
    }

    const OFF: Problem = Problem::Off {
        network: "public",
        by_policy: false,
    };

    #[test]
    fn what_windows_reports_counts_even_if_one_network_is_blocked() {
        for reach in [Reach::Blocked, Reach::LetOut, Reach::Unknown] {
            let got = answer(Ok(Some(OFF)), None, reach);
            assert_eq!(got, FirewallAnswer::Reported(OFF.to_string()));
        }
    }

    #[test]
    fn rules_that_act_need_no_answer_and_no_other_firewall_matters() {
        let slow = || Err("The Windows firewall took too long".to_owned());
        let other = || Some("Another Firewall".to_owned());
        for (reported, other) in [(slow(), None), (Ok(None), other()), (slow(), other())] {
            assert_eq!(
                answer(reported, other, Reach::Blocked),
                FirewallAnswer::Fine
            );
        }
        let got = answer(slow(), None, Reach::Unknown);
        assert_eq!(got, FirewallAnswer::Reported(slow().unwrap_err()));
    }

    #[test]
    fn a_connection_that_got_out_is_a_problem_and_silence_is_none() {
        assert!(matches!(
            answer(Ok(None), None, Reach::LetOut),
            FirewallAnswer::Tried(_)
        ));
        assert_eq!(
            answer(Ok(None), None, Reach::Unknown),
            FirewallAnswer::Unproven
        );
        for reach in [Reach::LetOut, Reach::Unknown] {
            let got = answer(Ok(None), Some("Another Firewall".into()), reach);
            assert!(format!("{got:?}").contains("Another Firewall is in use"));
        }
    }

    #[test]
    fn only_a_second_bad_answer_is_recorded_and_only_once() {
        let mut watch = FirewallWatch::default();
        let bad = || FirewallAnswer::Reported("off".to_owned());
        assert_eq!(watch.answer(FirewallAnswer::Fine), None);
        // One wrong answer during a change of network.
        assert_eq!(watch.answer(bad()), None);
        assert!(watch.unsure());
        assert_eq!(watch.answer(FirewallAnswer::Fine), None);
        assert!(!watch.unsure());

        assert_eq!(watch.answer(bad()), None);
        assert_eq!(
            watch.answer(bad()),
            Some(FirewallChange::Lost("off".into()))
        );
        assert_eq!(watch.answer(bad()), None);
        assert!(!watch.unsure());
        assert_eq!(
            watch.answer(FirewallAnswer::Fine),
            Some(FirewallChange::Restored)
        );
        assert_eq!(watch.answer(FirewallAnswer::Fine), None);
    }

    #[test]
    fn a_network_that_is_away_does_not_end_a_problem_seen_by_trying() {
        let tried = || FirewallAnswer::Tried("got out".to_owned());
        let mut watch = FirewallWatch::default();
        // A single one, during a change of network.
        assert_eq!(watch.answer(tried()), None);
        assert_eq!(watch.answer(FirewallAnswer::Unproven), None);
        assert_eq!(watch.answer(tried()), None);
        assert!(watch.answer(tried()).is_some());
        for _ in 0..5 {
            assert_eq!(watch.answer(FirewallAnswer::Unproven), None);
        }
        assert_eq!(watch.answer(tried()), None);
        let restored = Some(FirewallChange::Restored);
        assert_eq!(watch.answer(FirewallAnswer::Fine), restored);
        // Windows itself says when its own setting is right again.
        let off = || FirewallAnswer::Reported("off".to_owned());
        watch.answer(off());
        assert!(watch.answer(off()).is_some());
        assert_eq!(watch.answer(FirewallAnswer::Unproven), restored);
    }
}
