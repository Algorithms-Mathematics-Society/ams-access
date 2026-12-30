//! What the lockdown changed in the settings of Windows and what it did not, for the
//! record of staff.

use super::registry_recovery::SETTINGS;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RegistryLockdownStatus {
    Applied,
    /// Without administrator rights: some of the settings.
    AppliedInPart,
    /// Without administrator rights: none of them.
    SkippedUnelevated,
    NotApplicablePackaged,
}

/// One setting that the exam goes on without, and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct NotApplied {
    pub setting: &'static str,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegistryLockdown {
    pub status: RegistryLockdownStatus,
    pub applied: Vec<&'static str>,
    pub not_applied: Vec<NotApplied>,
}

impl RegistryLockdown {
    pub(super) fn packaged() -> Self {
        Self {
            status: RegistryLockdownStatus::NotApplicablePackaged,
            applied: Vec::new(),
            not_applied: Vec::new(),
        }
    }

    /// `result`: what came of a setting, by its place in `SETTINGS`.
    pub(super) fn of(mut result: impl FnMut(usize) -> Result<(), String>) -> Self {
        let (mut applied, mut not_applied) = (Vec::new(), Vec::new());
        for (index, (_, setting, _)) in SETTINGS.into_iter().enumerate() {
            match result(index) {
                Ok(()) => applied.push(setting),
                Err(reason) => not_applied.push(NotApplied { setting, reason }),
            }
        }
        let status = match (applied.is_empty(), not_applied.is_empty()) {
            (_, true) => RegistryLockdownStatus::Applied,
            (true, false) => RegistryLockdownStatus::SkippedUnelevated,
            (false, false) => RegistryLockdownStatus::AppliedInPart,
        };
        Self {
            status,
            applied,
            not_applied,
        }
    }

    /// In words, for staff. Nothing when there is nothing to tell.
    pub fn advice(&self) -> Option<String> {
        if self.not_applied.is_empty() {
            return None;
        }
        let missing = self
            .not_applied
            .iter()
            .map(|it| format!("{} ({})", in_words(it.setting), it.reason))
            .collect::<Vec<_>>()
            .join(", ");
        let mut text =
            format!("Windows settings that were not switched off for the exam: {missing}.");
        if !self.applied.is_empty() {
            let done: Vec<_> = self.applied.iter().map(|it| in_words(it)).collect();
            text += &format!(" Switched off: {}.", done.join(", "));
        }
        if self
            .applied
            .iter()
            .any(|it| it.ends_with("FingerSlideEnabled"))
        {
            text += " Some computers follow the touchpad settings only after the next sign-in.";
        }
        Some(text + " Keyboard and full-screen protections are checked separately.")
    }
}

pub(super) fn in_words(setting: &str) -> &str {
    match setting {
        "DisableTaskMgr" => "Task Manager",
        "AppCaptureEnabled" => "game captures",
        "GameDVR_Enabled" => "game recording",
        "UseNexusForGameBarEnabled" => "the Game Bar button",
        "ThreeFingerSlideEnabled" => "three-finger swipes",
        "FourFingerSlideEnabled" => "four-finger swipes",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with(refused: &[&str]) -> RegistryLockdown {
        RegistryLockdown::of(|index| match refused.contains(&SETTINGS[index].1) {
            true => Err("no rights".into()),
            false => Ok(()),
        })
    }

    #[test]
    fn staff_read_exactly_what_was_applied_and_what_was_not() {
        let usual = with(&["DisableTaskMgr"]);
        assert_eq!(usual.status, RegistryLockdownStatus::AppliedInPart);
        assert_eq!(
            usual.advice().unwrap(),
            "Windows settings that were not switched off for the exam: Task Manager (no rights). \
             Switched off: game captures, game recording, the Game Bar button, three-finger swipes, \
             four-finger swipes. Some computers follow the touchpad settings only after the next \
             sign-in. Keyboard and full-screen protections are checked separately."
        );
        let all = with(&[]);
        assert_eq!(all.status, RegistryLockdownStatus::Applied);
        assert_eq!(all.advice(), None);
        assert_eq!(RegistryLockdown::packaged().advice(), None);
    }

    #[test]
    fn where_nothing_was_applied_nothing_is_claimed() {
        let names: Vec<_> = SETTINGS.iter().map(|it| it.1).collect();
        let none = with(&names);
        assert_eq!(none.status, RegistryLockdownStatus::SkippedUnelevated);
        let advice = none.advice().unwrap();
        assert!(!advice.contains("Switched off"), "{advice}");
        assert!(!advice.contains("sign-in"), "{advice}");
        // Every setting has a name that people understand.
        for name in names {
            assert!(!advice.contains(name), "{advice}");
        }
    }

    /// The names of the answers as they were, for whoever counts them.
    #[test]
    fn the_status_keeps_its_names() {
        use RegistryLockdownStatus::*;
        let names = [
            (Applied, "\"applied\""),
            (AppliedInPart, "\"applied_in_part\""),
            (SkippedUnelevated, "\"skipped_unelevated\""),
            (NotApplicablePackaged, "\"not_applicable_packaged\""),
        ];
        for (status, name) in names {
            assert_eq!(serde_json::to_string(&status).unwrap(), name);
        }
    }
}
