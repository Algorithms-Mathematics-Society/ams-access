//! Pure address planning for process-scoped outbound firewall rules.
//! Callers must validate the plan and all target programs before changing rules.

use super::firewall_recovery::{remove, Rule, Rules, Set};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Plan {
    pub(super) allowed: Vec<String>,
    pub(super) blocked_ipv4: Vec<String>,
    pub(super) blocked_ipv6: Vec<String>,
}

/// Complement the allowed endpoints, without creating any overlapping block.
/// No implicit DNS, loopback, or other business-policy exceptions are added.
pub(super) fn plan(allowed_ips: &[String]) -> Result<Plan, String> {
    if allowed_ips.is_empty() {
        return Err("At least one allowed IP address is required".into());
    }

    let mut ipv4 = Vec::new();
    let mut ipv6 = Vec::new();
    for text in allowed_ips {
        match text.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => ipv4.push(u32::from(ip)),
            Ok(IpAddr::V6(ip)) => ipv6.push(u128::from(ip)),
            Err(_) => return Err(format!("Invalid allowed IP address: {text:?}")),
        }
    }
    ipv4.sort_unstable();
    ipv4.dedup();
    ipv6.sort_unstable();
    ipv6.dedup();

    let allowed = ipv4
        .iter()
        .map(|&ip| Ipv4Addr::from(ip).to_string())
        .chain(ipv6.iter().map(|&ip| Ipv6Addr::from(ip).to_string()))
        .collect();
    let blocked_ipv4 = complement(
        &ipv4.iter().map(|&ip| u128::from(ip)).collect::<Vec<_>>(),
        u128::from(u32::MAX),
        |ip| Ipv4Addr::from(ip as u32).to_string(),
    );
    let blocked_ipv6 = complement(&ipv6, u128::MAX, |ip| Ipv6Addr::from(ip).to_string());

    Ok(Plan {
        allowed,
        blocked_ipv4,
        blocked_ipv6,
    })
}

/// Why the new rules are not in force.
#[derive(Debug, PartialEq, Eq)]
pub struct NotInstalled {
    pub reason: String,
    /// Whether everything is exactly as before: the rules from before, or none.
    /// If not, the rules must be removed before the network is trusted.
    pub unchanged: bool,
}

impl NotInstalled {
    pub(super) fn as_before(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            unchanged: true,
        }
    }

    pub(super) fn halfway(reason: String) -> Self {
        Self {
            reason,
            unchanged: false,
        }
    }
}

/// Puts the rules of `plan` in force for all `programs`, each a path and the
/// ending of its rule names.
///
/// The new set is complete and checked before the old one goes. Windows blocks
/// an address as soon as one rule blocks it, so in between only addresses both
/// sets allow can be reached, and at no moment are there no rules. If anything
/// fails, the new set is removed and the old one was never touched.
///
/// `commit` is asked once, before the old set goes. An error ends the change.
pub(super) fn replace(
    plan: &Plan,
    programs: &[(&str, &str)],
    rules: &mut impl Rules,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), NotInstalled> {
    if plan.allowed.is_empty() || plan.allowed.iter().any(String::is_empty) {
        return Err(NotInstalled::as_before(
            "Cannot install firewall policy without allowed IPs",
        ));
    }
    if programs.is_empty() || programs.iter().any(|(path, _)| path.is_empty()) {
        return Err(NotInstalled::as_before(
            "Cannot install firewall policy without verified programs",
        ));
    }
    let present = rules.names().map_err(NotInstalled::as_before)?;
    // The set with more rules is the one in force. The other can only be what
    // was left when a change was cut off.
    let set = if Set::A.count(&present) > Set::B.count(&present) {
        Set::B
    } else {
        Set::A
    };
    remove(rules, |name| set.contains(name)).map_err(NotInstalled::halfway)?;

    if let Err(reason) = add(plan, programs, rules, set).and_then(|()| commit()) {
        return Err(match remove(rules, |name| set.contains(name)) {
            Ok(()) => NotInstalled::as_before(reason),
            Err(error) => NotInstalled::halfway(format!("{reason}; rollback failed: {error}")),
        });
    }
    remove(rules, |name| !set.contains(name)).map_err(|error| {
        NotInstalled::halfway(format!("Cannot remove the previous rules: {error}"))
    })
}

fn add(
    plan: &Plan,
    programs: &[(&str, &str)],
    rules: &mut impl Rules,
    set: Set,
) -> Result<(), String> {
    let mut added = Vec::new();
    for (program, ending) in programs {
        for (kind, addresses) in [
            ("BLOCK_V4", &plan.blocked_ipv4),
            ("BLOCK_V6", &plan.blocked_ipv6),
            ("ALLOW", &plan.allowed),
        ] {
            // Without addresses a rule would hold for all of them.
            if addresses.is_empty() {
                continue;
            }
            let name = set.rule(kind, ending);
            rules
                .add(&Rule {
                    name: &name,
                    program,
                    block: kind != "ALLOW",
                    addresses: &addresses.join(","),
                })
                .map_err(|error| format!("Cannot install firewall rule {name}: {error}"))?;
            added.push(name);
        }
    }
    let present = rules.names()?;
    match added.iter().find(|name| !present.contains(name)) {
        Some(name) => Err(format!("Windows did not keep the firewall rule {name}")),
        None => Ok(()),
    }
}

fn complement(allowed: &[u128], max: u128, render: impl Fn(u128) -> String) -> Vec<String> {
    let mut ranges = Vec::new();
    let mut next = Some(0);
    for &ip in allowed {
        if let (Some(start), Some(end)) = (next, ip.checked_sub(1)) {
            if start <= end {
                ranges.push(range(start, end, &render));
            }
        }
        next = ip.checked_add(1).filter(|&value| value <= max);
    }
    if let Some(start) = next {
        ranges.push(range(start, max, &render));
    }
    ranges
}

fn range(start: u128, end: u128, render: &impl Fn(u128) -> String) -> String {
    if start == end {
        render(start)
    } else {
        format!("{}-{}", render(start), render(end))
    }
}

#[cfg(test)]
mod tests {
    use super::super::firewall_recovery::{testing::Computer, OLD_RULES};
    use super::*;

    fn make(addresses: &[&str]) -> Plan {
        plan(
            &addresses
                .iter()
                .map(|ip| (*ip).to_owned())
                .collect::<Vec<_>>(),
        )
        .unwrap()
    }

    fn contains(ranges: &[String], ip: IpAddr) -> bool {
        let number = match ip {
            IpAddr::V4(v4) => u128::from(u32::from(v4)),
            IpAddr::V6(v6) => u128::from(v6),
        };
        ranges.iter().any(|text| {
            let (first, last) = text.split_once('-').unwrap_or((text, text));
            let first = first.parse::<IpAddr>().unwrap();
            let last = last.parse::<IpAddr>().unwrap();
            let to_number = |addr| match addr {
                IpAddr::V4(v4) => u128::from(u32::from(v4)),
                IpAddr::V6(v6) => u128::from(v6),
            };
            to_number(first) <= number && number <= to_number(last)
        })
    }

    /// firewall_probe relies on this: whatever is not allowed is blocked,
    /// whole, also the name server of the network.
    #[test]
    fn a_name_server_has_no_exception_of_its_own() {
        let plan = make(&["203.0.113.10"]);
        assert_eq!(plan.allowed, ["203.0.113.10"]);
        assert_eq!(
            plan.blocked_ipv4,
            ["0.0.0.0-203.0.113.9", "203.0.113.11-255.255.255.255"]
        );
    }

    #[test]
    fn dedicated_voice_relay_is_reachable_without_opening_adjacent_or_ipv6_destinations() {
        let planned = make(&["192.0.2.10", "43.204.79.244"]);
        assert_eq!(planned.allowed, ["43.204.79.244", "192.0.2.10"]);
        for endpoint in ["192.0.2.10", "43.204.79.244"] {
            assert!(!contains(&planned.blocked_ipv4, endpoint.parse().unwrap()));
        }
        for blocked in ["43.204.79.243", "43.204.79.245", "192.0.2.11", "8.8.8.8"] {
            assert!(contains(&planned.blocked_ipv4, blocked.parse().unwrap()));
        }
        for blocked in ["::1", "2001:db8::10", "::ffff:43.204.79.244"] {
            assert!(contains(&planned.blocked_ipv6, blocked.parse().unwrap()));
        }
    }

    const PROGRAMS: [(&str, &str); 2] = [("ams.exe", ""), ("webview.exe", "_WEBVIEW2")];

    #[test]
    fn each_program_gets_its_blocks_before_its_allow_and_none_overlap() {
        let plan = make(&[
            "2001:db8::12",
            "10.0.0.12",
            "10.0.0.10",
            "2001:db8::10",
            "10.0.0.10",
        ]);
        let mut computer = Computer::with(&["Other rule"]);
        replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap();
        let v4 = "0.0.0.0-10.0.0.9,10.0.0.11,10.0.0.13-255.255.255.255";
        let v6 = "::-2001:db8::f,2001:db8::11,2001:db8::13-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";
        let allowed = "10.0.0.10,10.0.0.12,2001:db8::10,2001:db8::12";
        let rule = |name: &str, program: &str, block: bool, addresses: &str| {
            (name.into(), program.into(), block, addresses.into())
        };
        assert_eq!(
            computer.rules[1..],
            [
                rule("AMS_PROCTOR_BLOCK_V4_A", "ams.exe", true, v4),
                rule("AMS_PROCTOR_BLOCK_V6_A", "ams.exe", true, v6),
                rule("AMS_PROCTOR_ALLOW_A", "ams.exe", false, allowed),
                rule("AMS_PROCTOR_BLOCK_V4_WEBVIEW2_A", "webview.exe", true, v4),
                rule("AMS_PROCTOR_BLOCK_V6_WEBVIEW2_A", "webview.exe", true, v6),
                rule(
                    "AMS_PROCTOR_ALLOW_WEBVIEW2_A",
                    "webview.exe",
                    false,
                    allowed
                ),
            ]
        );
        for allowed in &plan.allowed {
            let ip = allowed.parse::<IpAddr>().unwrap();
            let blocks = if ip.is_ipv4() {
                &plan.blocked_ipv4
            } else {
                &plan.blocked_ipv6
            };
            assert!(!contains(blocks, ip), "allow overlaps block: {ip}");
        }
    }

    /// Whether Windows lets `program` reach `address`, as it decides: a block
    /// wins, and without one everything is open.
    fn open(rules: &[(String, String, bool, String)], program: &str, address: &str) -> bool {
        !rules.iter().any(|(_, of, block, addresses)| {
            let same_family = |range: &&str| range.contains(':') == address.contains(':');
            let addresses = addresses.split(',').filter(same_family);
            let addresses: Vec<String> = addresses.map(String::from).collect();
            *block && of == program && contains(&addresses, address.parse().unwrap())
        })
    }

    /// A change whose last step failed leaves some old rules beside the new.
    #[test]
    fn leftovers_never_take_the_place_of_the_complete_rules() {
        let plan = make(&["203.0.113.10"]);
        for old in [Set::A, Set::B] {
            let new = if old == Set::A { Set::B } else { Set::A };
            let blocks = plan.blocked_ipv4.join(",");
            let mut computer = Computer::watched(&[], |rules| {
                for (program, _) in PROGRAMS {
                    assert!(!open(rules, program, "8.8.8.8"), "{rules:?}");
                }
            });
            for (set, kind, count) in [(new, "BLOCK_V4", 2), (new, "ALLOW", 2), (old, "ALLOW", 1)] {
                for (program, ending) in &PROGRAMS[..count] {
                    let name = set.rule(kind, ending);
                    let rule = (name, program.to_string(), kind != "ALLOW", blocks.clone());
                    computer.rules.push(rule);
                }
            }
            replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap();
            assert!(computer.ours().iter().all(|name| old.contains(name)));
        }
    }

    /// The exam goes on while its rules are replaced, whatever goes wrong.
    #[test]
    fn at_no_moment_is_the_network_open_or_the_exam_server_cut_off() {
        let old = make(&["203.0.113.10"]);
        let new = make(&["203.0.113.10", "203.0.113.99"]);
        for refused in [
            (|_, _| false) as fn(usize, &str) -> bool,
            |change, _| change == 0,
            |change, _| change == 3,
            |change, _| change == 5,
            |_, step| step == "remove",
        ] {
            let moments = std::cell::Cell::new(0);
            let mut computer = Computer::watched(&[], |rules| {
                moments.set(moments.get() + 1);
                for (program, _) in PROGRAMS {
                    assert!(!open(rules, program, "8.8.8.8"), "{rules:?}");
                    assert!(open(rules, program, "203.0.113.10"), "{rules:?}");
                }
            });
            // The first set, put up before the exam began.
            for (program, ending) in PROGRAMS {
                for (kind, addresses) in [("BLOCK_V4", &old.blocked_ipv4), ("ALLOW", &old.allowed)]
                {
                    let name = Set::A.rule(kind, ending);
                    let addresses = addresses.join(",");
                    computer
                        .rules
                        .push((name, program.into(), kind != "ALLOW", addresses));
                }
            }
            computer.refused = refused;
            let _ = replace(&new, &PROGRAMS, &mut computer, || Ok(()));
            assert!(moments.get() > 0 || computer.changes == 1);
        }
    }

    #[test]
    fn a_failed_change_leaves_exactly_what_was_there_before() {
        let plan = make(&["203.0.113.10", "2001:db8::10"]);
        for there in [
            vec![],
            OLD_RULES.to_vec(),
            vec!["AMS_PROCTOR_BLOCK_V4_A", "AMS_PROCTOR_ALLOW_A"],
            vec!["AMS_PROCTOR_BLOCK_V4_B", "AMS_PROCTOR_ALLOW_B"],
        ] {
            // Each of the six new rules, and then the last question.
            for failure in 0..=6 {
                let mut computer = Computer::with(&there);
                computer.refused = match failure {
                    0 => |change, _| change == 0,
                    1 => |change, _| change == 1,
                    2 => |change, _| change == 2,
                    3 => |change, _| change == 3,
                    4 => |change, _| change == 4,
                    5 => |change, _| change == 5,
                    _ => |_, _| false,
                };
                let commit = || match failure {
                    6 => Err("too late".into()),
                    _ => Ok(()),
                };
                let error = replace(&plan, &PROGRAMS, &mut computer, commit).unwrap_err();
                assert!(error.unchanged, "{there:?}, {failure}: {}", error.reason);
                assert_eq!(computer.ours(), there, "{failure}");
            }
        }
    }

    #[test]
    fn the_rules_change_places_and_nothing_old_stays() {
        let plan = make(&["203.0.113.10"]);
        let mut computer = Computer::with(&OLD_RULES);
        for set in [Set::A, Set::B, Set::A] {
            replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap();
            assert_eq!(computer.ours().len(), 6);
            assert!(computer.ours().iter().all(|name| set.contains(name)));
        }
        // Both sets, because the app ended in the middle of a change.
        computer.rules.push((
            "AMS_PROCTOR_ALLOW_B".into(),
            "x".into(),
            false,
            "::1".into(),
        ));
        replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap();
        assert_eq!(computer.ours().len(), 6);
        assert!(computer.ours().iter().all(|name| Set::B.contains(name)));
    }

    #[test]
    fn rules_that_cannot_be_removed_again_are_reported() {
        let plan = make(&["203.0.113.10"]);
        let mut computer = Computer::with(&[]);
        computer.refused = |change, step| change == 1 || step == "remove";
        let error = replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap_err();
        assert!(!error.unchanged);
        assert!(error.reason.contains("Cannot install"), "{}", error.reason);
        assert!(error.reason.contains("rollback failed"), "{}", error.reason);

        let mut computer = Computer::with(&OLD_RULES);
        computer.refused = |_, step| step == "remove";
        let error = replace(&plan, &PROGRAMS, &mut computer, || Ok(())).unwrap_err();
        assert!(!error.unchanged);
    }

    #[test]
    fn skips_an_empty_block_instead_of_blocking_every_address() {
        let plan = Plan {
            allowed: vec!["::1".into()],
            blocked_ipv4: vec![],
            blocked_ipv6: vec!["::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff".into()],
        };
        let mut computer = Computer::with(&[]);
        replace(&plan, &PROGRAMS[..1], &mut computer, || Ok(())).unwrap();
        assert_eq!(
            computer.ours(),
            ["AMS_PROCTOR_BLOCK_V6_A", "AMS_PROCTOR_ALLOW_A"]
        );
    }

    #[test]
    fn a_wrong_plan_or_an_unreadable_list_changes_nothing() {
        let good = make(&["10.0.0.10"]);
        let empty = Plan {
            allowed: vec![],
            blocked_ipv4: vec!["0.0.0.0-255.255.255.255".into()],
            blocked_ipv6: vec![],
        };
        let mut computer = Computer::with(&OLD_RULES);
        assert!(replace(&empty, &PROGRAMS, &mut computer, || Ok(())).is_err());
        assert!(replace(&good, &[], &mut computer, || Ok(())).is_err());
        assert!(replace(&good, &[("", "")], &mut computer, || Ok(())).is_err());
        computer.unreadable = true;
        assert!(replace(&good, &PROGRAMS, &mut computer, || Ok(())).is_err());
        assert_eq!(computer.changes, 0);
    }

    #[test]
    fn rejects_empty_and_invalid_input_instead_of_skipping_it() {
        assert!(plan(&[]).is_err());
        for invalid in ["", " ", "any", "1.2.3.4-1.2.3.5", "::1%4"] {
            assert!(
                plan(&["127.0.0.1".into(), invalid.into()]).is_err(),
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn normalizes_sorts_and_deduplicates_both_families() {
        let result = make(&["::2", "255.255.255.255", "0.0.0.1", "::2", "0.0.0.1", "::1"]);
        assert_eq!(result.allowed, ["0.0.0.1", "255.255.255.255", "::1", "::2"]);
        assert_eq!(result.blocked_ipv4, ["0.0.0.0", "0.0.0.2-255.255.255.254"]);
        assert_eq!(
            result.blocked_ipv6,
            ["::", "::3-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"]
        );
    }

    #[test]
    fn handles_zero_max_and_adjacent_endpoints() {
        let result = make(&[
            "0.0.0.0",
            "0.0.0.1",
            "255.255.255.254",
            "255.255.255.255",
            "::",
            "::1",
            "ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe",
            "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        ]);
        assert_eq!(result.blocked_ipv4, ["0.0.0.2-255.255.255.253"]);
        assert_eq!(
            result.blocked_ipv6,
            ["::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffd"]
        );
        assert!(make(&["0.0.0.0", "::"]).blocked_ipv4[0].starts_with("0.0.0.1-"));
        assert!(
            make(&["255.255.255.255", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"]).blocked_ipv6[0]
                .ends_with("-ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffe")
        );
    }

    #[test]
    fn missing_family_blocks_its_entire_address_space() {
        let v4_only = make(&["127.0.0.1"]);
        assert_eq!(
            v4_only.blocked_ipv6,
            ["::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"]
        );
        let v6_only = make(&["::1"]);
        assert_eq!(v6_only.blocked_ipv4, ["0.0.0.0-255.255.255.255"]);
    }

    #[test]
    fn every_synthetic_address_is_in_exactly_one_side_of_the_policy() {
        for family in 0..2 {
            for allowed in [
                vec![0u8],
                vec![255],
                vec![0, 1, 2, 127, 128, 254, 255],
                vec![33, 33, 34],
            ] {
                let ips: Vec<String> = allowed
                    .iter()
                    .map(|&n| {
                        if family == 0 {
                            Ipv4Addr::from(u32::from(n)).to_string()
                        } else {
                            Ipv6Addr::from(u128::from(n)).to_string()
                        }
                    })
                    .collect();
                let result = plan(&ips).unwrap();
                let ranges = if family == 0 {
                    &result.blocked_ipv4
                } else {
                    &result.blocked_ipv6
                };
                for n in 0..=255u8 {
                    let ip = if family == 0 {
                        IpAddr::V4(Ipv4Addr::from(u32::from(n)))
                    } else {
                        IpAddr::V6(Ipv6Addr::from(u128::from(n)))
                    };
                    assert_eq!(contains(ranges, ip), !allowed.contains(&n), "{ip}");
                }
            }
        }
    }
}
