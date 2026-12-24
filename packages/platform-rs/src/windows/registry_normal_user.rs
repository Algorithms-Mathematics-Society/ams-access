//! The settings of the lockdown for somebody without administrator rights, which is
//! everybody with the ordinary download.
//!
//! Most of the settings are the person's own. Windows keeps its folder for policies to
//! administrators, also below HKCU. So each setting that may be written is written, and
//! the answer names the others.
//!
//! The journal has every setting in it, also one that is not written: an earlier version
//! of the app refuses the exam over any other journal. A setting that was not written
//! still has its value from before, so there is nothing to put back for either version.

use super::registry_recovery::{applied, apply, restore_with, snapshot, Registry, Storage};
use super::registry_status::RegistryLockdown;

const NOT_ALLOWED: &str = "Windows allows this only with administrator rights";

/// Fails only when an earlier exam could not be undone, as with administrator rights.
pub(super) fn engage(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
) -> Result<RegistryLockdown, String> {
    restore_with(registry, storage)?;
    let journal = snapshot(registry).and_then(|journal| {
        storage.publish(&journal)?;
        Ok(journal)
    });
    let journal = match journal {
        Ok(journal) => journal,
        // Nothing is changed that could not be put back after a crash.
        Err(error) => return Ok(RegistryLockdown::of(|_| Err(error.clone()))),
    };
    Ok(RegistryLockdown::of(|index| {
        let entry = &journal.entries[index];
        let is_so = registry.read(&entry.key, &entry.name)? == Some(applied(entry.applied));
        if !is_so && !registry.may_write(&entry.key) {
            return Err(NOT_ALLOWED.into());
        }
        apply(registry, entry)
    }))
}

#[cfg(test)]
mod tests {
    use super::super::registry_recovery::tests::{Fake, RejectPublish, TestStore};
    use super::super::registry_recovery::{FileStorage, Restored, SETTINGS};
    use super::super::registry_status::RegistryLockdownStatus::{AppliedInPart, SkippedUnelevated};
    use super::*;
    use std::collections::HashMap;
    use std::fs;

    const POLICIES: &str = r"Software\Microsoft\Windows\CurrentVersion\Policies";

    fn slot(index: usize) -> (String, String) {
        let (key, name, _) = SETTINGS[index];
        (key.into(), name.into())
    }

    /// As Windows treats an ordinary account. One setting was chosen by the person.
    fn ordinary() -> Fake {
        Fake {
            closed: Some(POLICIES),
            values: HashMap::from([(slot(4), applied(2))]),
            ..Default::default()
        }
    }

    fn is_locked(reg: &Fake) -> bool {
        (1..SETTINGS.len()).all(|it| reg.values.get(&slot(it)) == Some(&applied(SETTINGS[it].2)))
            && !reg.values.contains_key(&slot(0))
    }

    #[test]
    fn everything_but_the_policy_is_applied_and_put_back() {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        let before = reg.values.clone();
        let result = engage(&mut reg, &mut store.storage).unwrap();
        assert!(is_locked(&reg), "{result:?}");
        assert_eq!(result.status, AppliedInPart);
        assert_eq!(result.applied.len(), 5);
        assert_eq!(result.not_applied.len(), 1);
        assert_eq!(result.not_applied[0].setting, "DisableTaskMgr");
        assert_eq!(result.not_applied[0].reason, NOT_ALLOWED);
        // The refusal was known before, so nothing was tried in vain.
        assert_eq!(reg.writes, 5);
        assert_eq!(
            restore_with(&mut reg, &mut store.storage),
            Ok(Restored::All)
        );
        assert_eq!(reg.values, before);
        assert!(store.storage.load().unwrap().is_none());
    }

    /// The power can fail at every single write. The next exam puts the former values
    /// back first and never takes those of the exam for them.
    #[test]
    fn the_values_from_before_survive_a_crash_at_every_write() {
        for writes in 0..=5 {
            let (mut reg, mut store) = (ordinary(), TestStore::new());
            let before = reg.values.clone();
            let journal = snapshot(&mut reg).unwrap();
            store.storage.publish(&journal).unwrap();
            for entry in journal.entries.iter().skip(1).take(writes) {
                apply(&mut reg, entry).unwrap();
            }
            // Crash. Then the next exam, a crash in that one too, and the next start.
            engage(&mut reg, &mut store.storage).unwrap();
            assert!(is_locked(&reg), "{writes}");
            restore_with(&mut reg, &mut store.storage).unwrap();
            assert_eq!(reg.values, before, "{writes}");
        }
    }

    #[test]
    fn a_refused_write_is_told_and_keeps_nobody_out() {
        for (refused, (_, name, _)) in SETTINGS.into_iter().enumerate().skip(1) {
            let (mut reg, mut store) = (ordinary(), TestStore::new());
            let before = reg.values.clone();
            reg.fail_at = Some(refused);
            let result = engage(&mut reg, &mut store.storage).unwrap();
            assert_eq!(result.applied.len(), 4, "{result:?}");
            assert_eq!(result.not_applied[1].setting, name);
            assert_eq!(result.not_applied[1].reason, "injected write failure");
            reg.fail_at = None;
            restore_with(&mut reg, &mut store.storage).unwrap();
            assert_eq!(reg.values, before);
        }
    }

    #[test]
    fn a_write_that_does_nothing_is_not_called_applied() {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        reg.silent_write = true;
        let result = engage(&mut reg, &mut store.storage).unwrap();
        assert_eq!(result.status, SkippedUnelevated);
        assert_eq!(result.not_applied.len(), SETTINGS.len());
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert!(store.storage.load().unwrap().is_none());
    }

    /// Without the values from before, or a place to keep them, nothing is changed. The
    /// exam goes on, as it did for these people before.
    #[test]
    fn nothing_is_changed_that_could_not_be_put_back() {
        let (mut reg, store) = (ordinary(), TestStore::new());
        let before = reg.values.clone();
        let mut full = RejectPublish(FileStorage(store.storage.0.clone()));
        let result = engage(&mut reg, &mut full).unwrap();
        assert_eq!(result.status, SkippedUnelevated);
        assert_eq!(result.not_applied[3].reason, "injected publish failure");

        reg.fail_read = Some("GameDVR_Enabled".into());
        let mut store = TestStore::new();
        let result = engage(&mut reg, &mut store.storage).unwrap();
        assert_eq!(result.status, SkippedUnelevated);
        assert!(store.storage.load().unwrap().is_none());
        assert_eq!((reg.writes, reg.values), (0, before));
    }

    #[test]
    fn a_policy_that_is_in_force_already_counts_as_applied_and_stays() {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        reg.values.insert(slot(0), applied(1));
        let result = engage(&mut reg, &mut store.storage).unwrap();
        assert!(result.not_applied.is_empty(), "{result:?}");
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values[&slot(0)], applied(1));
    }

    /// What somebody chose after a crash stays and keeps nobody out of the next exam.
    #[test]
    fn a_choice_after_a_crash_is_the_value_from_before() {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        engage(&mut reg, &mut store.storage).unwrap();
        reg.values.insert(slot(1), applied(42));
        engage(&mut reg, &mut store.storage).unwrap();
        assert!(is_locked(&reg));
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values[&slot(1)], applied(42));
        assert_eq!(reg.values[&slot(4)], applied(2));
        assert_eq!(reg.values.len(), 2);
    }

    #[test]
    fn an_unfinished_recovery_still_refuses_the_exam() {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        engage(&mut reg, &mut store.storage).unwrap();
        reg.fail_at = Some(reg.writes + 1);
        assert!(engage(&mut reg, &mut store.storage).is_err());
        assert!(store.storage.load().unwrap().is_some());

        fs::write(&store.storage.0, b"broken").unwrap();
        let writes = reg.writes;
        assert!(engage(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, writes);
        assert_eq!(fs::read(&store.storage.0).unwrap(), b"broken");
    }

    /// Word for word a journal that version 6.1.0 left with administrator rights.
    const FROM_6_1_0: &str = r#"{"version":1,"entries":[{"key":"Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System","name":"DisableTaskMgr","applied":1,"original":null},{"key":"Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR","name":"AppCaptureEnabled","applied":0,"original":{"kind":4,"bytes":[1,0,0,0]}},{"key":"System\\GameConfigStore","name":"GameDVR_Enabled","applied":0,"original":null},{"key":"Software\\Microsoft\\GameBar","name":"UseNexusForGameBarEnabled","applied":0,"original":null},{"key":"Software\\Microsoft\\Windows\\CurrentVersion\\PrecisionTouchPad","name":"ThreeFingerSlideEnabled","applied":0,"original":null},{"key":"Software\\Microsoft\\Windows\\CurrentVersion\\PrecisionTouchPad","name":"FourFingerSlideEnabled","applied":0,"original":null}]}"#;

    #[test]
    fn a_journal_of_an_earlier_version_is_still_restored() {
        let mut store = TestStore::new();
        fs::write(&store.storage.0, FROM_6_1_0).unwrap();
        let mut reg = Fake::default();
        for (index, &(_, _, value)) in SETTINGS.iter().enumerate() {
            reg.values.insert(slot(index), applied(value));
        }
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values, HashMap::from([(slot(1), applied(1))]));
        assert!(store.storage.load().unwrap().is_none());
    }

    /// Somebody may go back to an earlier version. That one takes a journal only with
    /// the same version, settings and fields, and 6.0 refuses the exam while a value is
    /// neither `original` nor `applied`.
    #[test]
    fn an_earlier_version_can_restore_the_journal() {
        for refused in [None, Some(1), Some(5)] {
            let (mut reg, mut store) = (ordinary(), TestStore::new());
            reg.fail_at = refused;
            engage(&mut reg, &mut store.storage).unwrap();
            let written = fs::read_to_string(&store.storage.0).unwrap();
            let expected = FROM_6_1_0
                .replace(
                    r#"0,"original":{"kind":4,"bytes":[1,0,0,0]}"#,
                    r#"0,"original":null"#,
                )
                .replace(
                    r#""ThreeFingerSlideEnabled","applied":0,"original":null"#,
                    r#""ThreeFingerSlideEnabled","applied":0,"original":{"kind":4,"bytes":[2,0,0,0]}"#,
                );
            assert_eq!(written, expected);
            let journal = store.storage.load().unwrap().unwrap();
            for (index, entry) in journal.entries.iter().enumerate() {
                let now = reg.values.get(&slot(index)).cloned();
                let ours = now == Some(applied(entry.applied)) && reg.may_write(&entry.key);
                assert!(now == entry.original || ours, "{refused:?}: {index}");
            }
        }
    }
}
