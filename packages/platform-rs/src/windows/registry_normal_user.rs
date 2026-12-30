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

use super::registry_recovery::{applied, apply, snapshot, try_restore, Registry, Storage};
use super::registry_status::RegistryLockdown;

const NOT_ALLOWED: &str = "Windows allows this only with administrator rights";

/// Fails only when an earlier exam could not be undone, as with administrator rights.
/// But a setting that Windows keeps to administrators, and that an exam of theirs left
/// switched off, is not a reason: nobody could enter until one of them comes. It stays
/// switched off, so this exam is as safe, and its journal waits for them.
pub(super) fn engage(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
) -> Result<RegistryLockdown, String> {
    let journal = match try_restore(registry, storage) {
        Ok(_) => snapshot(registry).and_then(|journal| {
            storage.publish(&journal)?;
            Ok(journal)
        }),
        Err(unfinished) => Ok(unfinished.for_administrator.ok_or(unfinished.error)?),
    };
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
    use super::super::registry_recovery::{
        is_pending, restore_with, still_switched_off, FileStorage, RawValue, Restored, SETTINGS,
    };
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

        // A whole file that is not ours to understand, perhaps of a later version.
        let writes = reg.writes;
        let long = format!("[{}0]", "0,".repeat(40_000));
        for other in [r#"{"version":2,"entries":[]}"#, "{}", &long] {
            fs::write(&store.storage.0, other).unwrap();
            assert!(engage(&mut reg, &mut store.storage).is_err());
            assert!(is_pending(&mut reg, &mut store.storage));
            assert_eq!(reg.writes, writes);
            assert_eq!(fs::read(&store.storage.0).unwrap(), other.as_bytes());
        }
        // Nor one that cannot be opened.
        fs::remove_file(&store.storage.0).unwrap();
        fs::create_dir(&store.storage.0).unwrap();
        assert!(engage(&mut reg, &mut store.storage).is_err());
        assert!(is_pending(&mut reg, &mut store.storage));
        assert_eq!(reg.writes, writes);
    }

    /// Nothing can be restored from it, and nobody could enter any more.
    #[test]
    fn a_damaged_recovery_file_is_set_aside_and_keeps_nobody_out() {
        let half = &FROM_6_1_0.as_bytes()[..200];
        for damaged in [b"".as_slice(), half, b"\0\0\0\0", b"\xff\xfe{}", b"broken"] {
            let (mut reg, mut store) = (ordinary(), TestStore::new());
            let before = reg.values.clone();
            fs::write(&store.storage.0, damaged).unwrap();
            engage(&mut reg, &mut store.storage).unwrap();
            assert!(is_locked(&reg));
            let aside = store.storage.0.with_extension("json.unreadable");
            assert_eq!(fs::read(aside).unwrap(), damaged);
            restore_with(&mut reg, &mut store.storage).unwrap();
            assert_eq!(reg.values, before);
            assert!(!is_pending(&mut reg, &mut store.storage));
        }
    }

    /// An exam with administrator rights that never came to its end, and then an
    /// ordinary start of the same person.
    fn after_an_administrator() -> (Fake, TestStore, HashMap<(String, String), RawValue>) {
        let (mut reg, mut store) = (ordinary(), TestStore::new());
        let before = reg.values.clone();
        reg.closed = None;
        let journal = snapshot(&mut reg).unwrap();
        store.storage.publish(&journal).unwrap();
        for entry in &journal.entries {
            apply(&mut reg, entry).unwrap();
        }
        reg.closed = Some(POLICIES);
        (reg, store, before)
    }

    fn all_applied(reg: &Fake) -> bool {
        (0..SETTINGS.len()).all(|it| reg.values.get(&slot(it)) == Some(&applied(SETTINGS[it].2)))
    }

    #[test]
    fn what_only_an_administrator_can_put_back_keeps_nobody_out() {
        let (mut reg, mut store, before) = after_an_administrator();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        let file = fs::read(&store.storage.0).unwrap();
        let mut with_policy = before.clone();
        with_policy.insert(slot(0), applied(1));
        for exam in 1..=2 {
            let result = engage(&mut reg, &mut store.storage).unwrap();
            assert!(all_applied(&reg), "{exam}: {result:?}");
            assert!(result.not_applied.is_empty(), "{exam}: {result:?}");
            // The end of the exam: only the one value stays, and the file with it.
            assert!(restore_with(&mut reg, &mut store.storage).is_err());
            assert_eq!(reg.values, with_policy, "{exam}");
            assert_eq!(fs::read(&store.storage.0).unwrap(), file, "{exam}");
            assert!(!is_pending(&mut reg, &mut store.storage), "{exam}");
            assert_eq!(
                still_switched_off(&mut reg, &mut store.storage).unwrap(),
                "Still switched off: Task Manager"
            );
        }
        reg.closed = None;
        assert!(is_pending(&mut reg, &mut store.storage));
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values, before);
        assert!(store.storage.load().unwrap().is_none());
        assert!(!is_pending(&mut reg, &mut store.storage));
        assert_eq!(still_switched_off(&mut reg, &mut store.storage), None);
    }

    /// Also what the person has chosen in between is locked, and is there again after it.
    #[test]
    fn a_choice_beside_it_is_the_value_from_before() {
        let (mut reg, mut store, before) = after_an_administrator();
        reg.values.insert(slot(1), applied(42));
        engage(&mut reg, &mut store.storage).unwrap();
        assert!(all_applied(&reg));
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.values[&slot(1)], applied(42));
        reg.closed = None;
        restore_with(&mut reg, &mut store.storage).unwrap();
        let mut chosen = before;
        chosen.insert(slot(1), applied(42));
        assert_eq!(reg.values, chosen);
    }

    /// Where the journal cannot be written anew, the choice is not changed at all.
    #[test]
    fn a_choice_that_cannot_be_kept_for_later_is_left_alone() {
        let (mut reg, store, _) = after_an_administrator();
        reg.values.insert(slot(1), applied(42));
        let mut full = RejectPublish(FileStorage(store.storage.0.clone()));
        let result = engage(&mut reg, &mut full).unwrap();
        assert_eq!(result.applied.len(), 5);
        assert_eq!(result.not_applied[0].setting, "AppCaptureEnabled");
        assert!(restore_with(&mut reg, &mut full).is_err());
        assert_eq!(reg.values[&slot(1)], applied(42));
    }

    #[test]
    fn any_other_unfinished_recovery_refuses_as_before() {
        let refused = |change: &dyn Fn(&mut Fake)| {
            let (mut reg, mut store, _) = after_an_administrator();
            let file = fs::read(&store.storage.0).unwrap();
            change(&mut reg);
            assert!(engage(&mut reg, &mut store.storage).is_err());
            assert!(is_pending(&mut reg, &mut store.storage));
            assert_eq!(fs::read(&store.storage.0).unwrap(), file);
        };
        // A setting of the person's own that does not go back.
        for write in 2..=SETTINGS.len() {
            refused(&|reg| reg.fail_at = Some(reg.writes + write));
        }
        refused(&|reg| reg.silent_write = true);
        for (_, name, _) in SETTINGS {
            refused(&|reg| reg.fail_read = Some(name.into()));
        }
        // Not closed, and still refused: nobody knows why.
        refused(&|reg| {
            reg.closed = None;
            reg.fail_at = Some(reg.writes + 1);
        });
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
