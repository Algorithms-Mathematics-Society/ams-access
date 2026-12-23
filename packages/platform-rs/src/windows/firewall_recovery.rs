//! The firewall rules this app owns: their names, and removing them again.
//! Only a complete list of the names on the computer proves that they are gone.
//! Tests use an invented list and never touch the rules of this computer.

/// Rules of versions up to 6.0.1. Nothing makes them any more, but a crash of
/// such a version can have left them behind.
pub(super) const OLD_RULES: [&str; 4] = [
    "AMS_PROCTOR_BLOCK_ALL",
    "AMS_PROCTOR_ALLOW",
    "AMS_PROCTOR_BLOCK_ALL_WEBVIEW2",
    "AMS_PROCTOR_ALLOW_WEBVIEW2",
];
const KINDS: [&str; 3] = ["BLOCK_V4", "BLOCK_V6", "ALLOW"];
const PROGRAMS: [&str; 2] = ["", "_WEBVIEW2"];

/// Two complete sets of rules can exist beside each other, so a new set is in
/// force before the one it replaces goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Set {
    A,
    B,
}

impl Set {
    /// The name of a rule in this set. `kind` and `program` are from the lists
    /// above, or [`cleanup`] could not find the rule again.
    pub fn rule(self, kind: &str, program: &str) -> String {
        debug_assert!(KINDS.contains(&kind) && PROGRAMS.contains(&program));
        format!("AMS_PROCTOR_{kind}{program}_{self:?}")
    }

    fn rules(self) -> impl Iterator<Item = String> {
        KINDS
            .iter()
            .flat_map(move |kind| PROGRAMS.map(|program| self.rule(kind, program)))
    }

    pub fn contains(self, name: &str) -> bool {
        self.rules().any(|rule| name.eq_ignore_ascii_case(&rule))
    }

    /// How many of the rules of this set are among `names`.
    pub fn count(self, names: &[String]) -> usize {
        self.rules()
            .filter(|rule| names.iter().any(|name| name.eq_ignore_ascii_case(rule)))
            .count()
    }
}

pub(super) fn is_ours(name: &str) -> bool {
    OLD_RULES.iter().any(|old| name.eq_ignore_ascii_case(old))
        || Set::A.contains(name)
        || Set::B.contains(name)
}

pub(super) struct Rule<'a> {
    pub name: &'a str,
    /// Full path of the only program the rule is for.
    pub program: &'a str,
    pub block: bool,
    pub addresses: &'a str,
}

/// The rules of the Windows firewall.
pub(super) trait Rules {
    /// The names of all rules on this computer. A name can be there twice. An
    /// incomplete list is an error.
    fn names(&mut self) -> Result<Vec<String>, String>;
    fn add(&mut self, rule: &Rule<'_>) -> Result<(), String>;
    /// Removes a rule of this name. No such rule is not an error.
    fn remove(&mut self, name: &str) -> Result<(), String>;
}

/// Removes every rule of ours that `which` names, and checks that it is gone.
pub(super) fn remove(rules: &mut impl Rules, which: impl Fn(&str) -> bool) -> Result<(), String> {
    let mut refusal = None;
    // Windows does not say whether one call removes all rules of a name.
    for _ in 0..3 {
        let left: Vec<String> = rules
            .names()?
            .into_iter()
            .filter(|name| is_ours(name) && which(name))
            .collect();
        if left.is_empty() {
            return Ok(());
        }
        for name in &left {
            if let Err(error) = rules.remove(name) {
                refusal = Some(error);
            }
        }
    }
    if !rules
        .names()?
        .iter()
        .any(|name| is_ours(name) && which(name))
    {
        return Ok(());
    }
    let reason = refusal.map_or(String::new(), |error| format!(" ({error})"));
    Err(format!("AMS firewall rules remain active{reason}. Retry restoring network access with administrator permission."))
}

/// Removes every rule of ours.
pub(super) fn cleanup(rules: &mut impl Rules) -> Result<(), String> {
    remove(rules, |_| true)
}

#[cfg(test)]
pub(super) mod testing {
    use super::*;

    /// An invented computer. `watch` sees the rules after every change.
    pub struct Computer<W: FnMut(&[(String, String, bool, String)])> {
        /// Name, program, block, addresses.
        pub rules: Vec<(String, String, bool, String)>,
        pub changes: usize,
        /// The changes, counted from 0, that Windows refuses.
        pub refused: fn(usize, &str) -> bool,
        pub unreadable: bool,
        pub watch: W,
    }

    impl Computer<fn(&[(String, String, bool, String)])> {
        pub fn with(names: &[&str]) -> Self {
            Self::watched(names, |_| ())
        }
    }

    impl<W: FnMut(&[(String, String, bool, String)])> Computer<W> {
        pub fn watched(names: &[&str], watch: W) -> Self {
            Self {
                rules: names
                    .iter()
                    .map(|name| {
                        let block = name.to_ascii_uppercase().contains("BLOCK");
                        (name.to_string(), "old.exe".into(), block, String::new())
                    })
                    .collect(),
                changes: 0,
                refused: |_, _| false,
                unreadable: false,
                watch,
            }
        }

        pub fn ours(&self) -> Vec<&str> {
            let names = self.rules.iter().map(|rule| rule.0.as_str());
            names.filter(|name| is_ours(name)).collect()
        }

        fn change(&mut self, step: &str) -> Result<(), String> {
            self.changes += 1;
            if (self.refused)(self.changes - 1, step) {
                return Err("access denied".into());
            }
            Ok(())
        }
    }

    impl<W: FnMut(&[(String, String, bool, String)])> Rules for Computer<W> {
        fn names(&mut self) -> Result<Vec<String>, String> {
            if self.unreadable {
                return Err("the list broke off".into());
            }
            Ok(self.rules.iter().map(|rule| rule.0.clone()).collect())
        }
        fn add(&mut self, rule: &Rule<'_>) -> Result<(), String> {
            self.change("add")?;
            self.rules.push((
                rule.name.into(),
                rule.program.into(),
                rule.block,
                rule.addresses.into(),
            ));
            (self.watch)(&self.rules);
            Ok(())
        }
        fn remove(&mut self, name: &str) -> Result<(), String> {
            self.change("remove")?;
            let same = |rule: &(String, String, bool, String)| rule.0.eq_ignore_ascii_case(name);
            if let Some(index) = self.rules.iter().position(same) {
                self.rules.remove(index);
            }
            (self.watch)(&self.rules);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::Computer;
    use super::*;

    #[test]
    fn every_rule_an_older_or_this_version_can_leave_is_removed() {
        let mut names: Vec<String> = OLD_RULES.map(String::from).to_vec();
        for set in [Set::A, Set::B] {
            for kind in KINDS {
                names.extend(PROGRAMS.map(|program| set.rule(kind, program)));
            }
        }
        assert_eq!(names.len(), 16);
        // Versions up to 6.0.1 gave the same name to two rules.
        names.push("AMS_PROCTOR_BLOCK_ALL".into());
        names.push("ams_proctor_allow".into());
        names.push("Other rule".into());
        let mut computer = Computer::with(&names.iter().map(String::as_str).collect::<Vec<_>>());
        cleanup(&mut computer).unwrap();
        assert_eq!(computer.rules.len(), 1);
        assert_eq!(computer.rules[0].0, "Other rule");
    }

    #[test]
    fn access_denied_is_not_success_while_rules_remain() {
        let mut computer = Computer::with(&["AMS_PROCTOR_BLOCK_ALL", "AMS_PROCTOR_ALLOW"]);
        computer.refused = |_, _| true;
        let error = cleanup(&mut computer).unwrap_err();
        assert!(error.contains("remain active (access denied)"), "{error}");
        assert_eq!(computer.changes, 6, "each rule was tried each time");
    }

    #[test]
    fn nothing_to_remove_is_success_and_changes_nothing() {
        let mut computer = Computer::with(&["Other rule"]);
        assert_eq!(cleanup(&mut computer), Ok(()));
        assert_eq!(computer.changes, 0);
    }

    #[test]
    fn a_list_that_broke_off_is_no_evidence_of_success() {
        let mut computer = Computer::with(&[]);
        computer.unreadable = true;
        assert!(cleanup(&mut computer).is_err());
    }

    #[test]
    fn full_rule_names_do_not_match_backups_prefixes_suffixes_or_descriptions() {
        for name in [
            "AMS_PROCTOR_ALLOW (backup)",
            "AMS_PROCTOR_ALLOW-old",
            "OLD_AMS_PROCTOR_ALLOW",
            "AMS_PROCTOR_ALLOW_other",
            "AMS_PROCTOR_ALLOW_C",
            "AMS_PROCTOR_BLOCK_V4",
            "Description mentions AMS_PROCTOR_BLOCK_ALL",
            "规则名称：AMS_PROCTOR_ALLOW",
        ] {
            assert!(!is_ours(name), "{name}");
        }
    }
}
