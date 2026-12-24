//! Decides whether an update may start, and keeps an update and an exam apart.
//!
//! [`Exclusion`] is the single place both sides ask. Every step that can begin
//! an exam (keyboard setup, lockdown, arming a session) holds an [`ExamStep`]
//! while it runs; an update holds the claim from before the first downloaded
//! byte until it has failed, was cancelled or has closed the app. Both are
//! taken under one mutex, so of an update and an exam that start together
//! exactly one goes on.
use super::status::Reason;
use crate::lockdown_lifecycle::Lifecycle;
use std::sync::{Mutex, MutexGuard, PoisonError};

/// What a refused exam step answers. The page shows it as it is.
pub(crate) const UPDATE_IN_PROGRESS: &str =
    "An update of AMS Access is in progress. Finish or cancel it first.";

/// Names one update from its start to its end, so that work left over from a
/// cancelled one can never act for the next.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Run(u64);

impl Run {
    pub fn next(self) -> Self {
        Self(self.0.wrapping_add(1))
    }
}

struct Holders {
    /// The setup page is on screen. Set by the page, cleared by the page or by
    /// any page load of the main window.
    setup_open: bool,
    exam_steps: usize,
    update: Option<Run>,
}

pub(crate) struct Exclusion(Mutex<Holders>);

/// Held while a step runs that sets up or starts an exam.
pub(crate) struct ExamStep<'a>(&'a Exclusion);

impl Drop for ExamStep<'_> {
    fn drop(&mut self) {
        self.0.holders().exam_steps -= 1;
    }
}

impl Exclusion {
    pub const fn new() -> Self {
        Self(Mutex::new(Holders {
            setup_open: false,
            exam_steps: 0,
            update: None,
        }))
    }

    fn holders(&self) -> MutexGuard<'_, Holders> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Refuses while an update is in progress. Keep the result until the step
    /// is over: an update cannot start before that.
    pub fn exam_step(&self) -> Result<ExamStep<'_>, String> {
        let mut holders = self.holders();
        if holders.update.is_some() {
            return Err(UPDATE_IN_PROGRESS.into());
        }
        holders.exam_steps += 1;
        Ok(ExamStep(self))
    }

    pub fn set_setup_open(&self, open: bool) {
        self.holders().setup_open = open;
    }

    /// Gives the claim of `run` back. Does nothing for a run that holds none.
    pub fn release(&self, run: Run) {
        let mut holders = self.holders();
        if holders.update == Some(run) {
            holders.update = None;
        }
    }
}

/// What is going on in the app, read while the lifecycle lock is held.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Facts {
    /// A lockdown is active or engaged.
    pub lockdown: bool,
    /// A contest session is armed or still being recorded.
    pub session_armed: bool,
    /// A contest has just ended and its incidents are still being sent.
    pub sending_incidents: bool,
    /// This process still holds a protection (keyboard, windows, clipboard,
    /// network). Setup leaves the keyboard one on.
    pub protections_active: bool,
    /// Settings a lockdown changed are not all restored.
    pub restore_pending: bool,
    /// A reference pack is being installed.
    pub installing_other: bool,
}

impl Facts {
    fn allow_update(&self) -> Result<(), Reason> {
        if self.lockdown || self.session_armed || self.sending_incidents {
            Err(Reason::BusyContest)
        } else if self.protections_active {
            Err(Reason::BusySetup)
        } else if self.restore_pending {
            Err(Reason::BusyRestoring)
        } else if self.installing_other {
            Err(Reason::BusyOther)
        } else {
            Ok(())
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Purpose {
    /// Look for an update. Claims nothing.
    Look,
    /// Begin an update: from here on every exam step refuses.
    Start(Run),
    /// The last check of the same update before it changes the installed app.
    Install(Run),
}

/// The one way past the gate. Everything is read and claimed under the
/// lifecycle lock and the exclusion together, so nothing can begin in between.
///
/// `invalidate` runs for a claim only, still under the lock: it drops keyboard
/// probes that were queued before. Raising the generation does the same for a
/// queued lockdown entry.
pub(crate) fn pass(
    purpose: Purpose,
    exclusion: &Exclusion,
    lifecycle: &Mutex<Lifecycle>,
    facts: impl FnOnce() -> Facts,
    invalidate: impl FnOnce(),
) -> Result<(), Reason> {
    // Never wait: whoever holds the lock is changing the desktop. A poisoned
    // lock means a change that broke off, so it refuses too.
    let mut lifecycle = lifecycle.try_lock().map_err(|_| Reason::BusyOther)?;
    let mut holders = exclusion.holders();
    if holders.setup_open || holders.exam_steps > 0 {
        return Err(Reason::BusySetup);
    }
    let claim = match purpose {
        Purpose::Look | Purpose::Start(_) if holders.update.is_some() => {
            return Err(Reason::BusyOther)
        }
        Purpose::Install(run) if holders.update != Some(run) => return Err(Reason::BusyOther),
        Purpose::Look => None,
        Purpose::Start(run) | Purpose::Install(run) => Some(run),
    };
    if lifecycle.active {
        return Err(Reason::BusyContest);
    }
    facts().allow_update()?;
    if claim.is_some() {
        holders.update = claim;
        lifecycle.generation = lifecycle.generation.wrapping_add(1);
        invalidate();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lockdown_lifecycle::Operations;
    use std::sync::Barrier;

    const RUN: Run = Run(7);
    const OTHER_RUN: Run = Run(8);

    struct Fake;
    impl Operations for Fake {
        fn engage(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn rollback(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn release(&mut self) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn every_fact_refuses_each_purpose_with_its_reason() {
        let off = Facts::default();
        #[rustfmt::skip]
        let rows = [
            (Facts { lockdown: true, ..off }, Reason::BusyContest),
            (Facts { session_armed: true, ..off }, Reason::BusyContest),
            (Facts { sending_incidents: true, ..off }, Reason::BusyContest),
            (Facts { protections_active: true, ..off }, Reason::BusySetup),
            (Facts { restore_pending: true, ..off }, Reason::BusyRestoring),
            (Facts { installing_other: true, ..off }, Reason::BusyOther),
        ];
        for purpose in [Purpose::Look, Purpose::Start(RUN), Purpose::Install(RUN)] {
            let gate = |facts| {
                let exclusion = Exclusion::new();
                if purpose == Purpose::Install(RUN) {
                    exclusion.holders().update = Some(RUN);
                }
                let before = exclusion.holders().update;
                let result = pass(
                    purpose,
                    &exclusion,
                    &Mutex::default(),
                    || facts,
                    || assert_ne!(purpose, Purpose::Look, "looking must claim nothing"),
                );
                if result.is_err() {
                    assert_eq!(exclusion.holders().update, before);
                }
                result
            };
            assert_eq!(gate(off), Ok(()), "{purpose:?}");
            for (facts, reason) in rows {
                assert_eq!(gate(facts), Err(reason), "{purpose:?} {facts:?}");
            }
        }
    }

    #[test]
    fn a_held_lifecycle_lock_or_an_active_lockdown_refuses() {
        let exclusion = Exclusion::new();
        let lifecycle = Mutex::<Lifecycle>::default();
        let start = || {
            pass(
                Purpose::Start(RUN),
                &exclusion,
                &lifecycle,
                Facts::default,
                || panic!("a refusal must not touch keyboard probes"),
            )
        };
        let held = lifecycle.lock().unwrap();
        assert_eq!(start(), Err(Reason::BusyOther));
        drop(held);
        lifecycle.lock().unwrap().start(&mut Fake).unwrap();
        assert_eq!(start(), Err(Reason::BusyContest));
        assert!(exclusion.exam_step().is_ok());
    }

    #[test]
    fn open_setup_or_a_running_exam_step_refuses_and_both_can_end() {
        let exclusion = Exclusion::new();
        let lifecycle = Mutex::default();
        let try_pass = |purpose| pass(purpose, &exclusion, &lifecycle, Facts::default, || {});
        exclusion.set_setup_open(true);
        assert_eq!(try_pass(Purpose::Start(RUN)), Err(Reason::BusySetup));
        exclusion.set_setup_open(false);
        let step = exclusion.exam_step().ok().unwrap();
        assert_eq!(try_pass(Purpose::Start(RUN)), Err(Reason::BusySetup));
        drop(step);
        assert_eq!(try_pass(Purpose::Start(RUN)), Ok(()));
        // Setup that opened after the start is seen by the second check.
        exclusion.set_setup_open(true);
        assert_eq!(try_pass(Purpose::Install(RUN)), Err(Reason::BusySetup));
    }

    #[test]
    fn a_running_update_refuses_exam_steps_until_its_own_release() {
        let exclusion = Exclusion::new();
        let lifecycle = Mutex::default();
        let try_pass = |purpose| pass(purpose, &exclusion, &lifecycle, Facts::default, || {});
        try_pass(Purpose::Start(RUN)).unwrap();
        assert_eq!(
            exclusion.exam_step().err().as_deref(),
            Some(UPDATE_IN_PROGRESS)
        );
        assert_eq!(try_pass(Purpose::Start(OTHER_RUN)), Err(Reason::BusyOther));
        assert_eq!(
            try_pass(Purpose::Install(OTHER_RUN)),
            Err(Reason::BusyOther)
        );
        assert_eq!(try_pass(Purpose::Install(RUN)), Ok(()));
        exclusion.release(OTHER_RUN);
        assert!(exclusion.exam_step().is_err());
        exclusion.release(RUN);
        assert!(exclusion.exam_step().is_ok());
        assert_eq!(try_pass(Purpose::Install(RUN)), Err(Reason::BusyOther));
    }

    #[test]
    fn a_claim_drops_an_entry_that_was_queued_before_it() {
        let exclusion = Exclusion::new();
        let lifecycle = Mutex::<Lifecycle>::default();
        let ticket = lifecycle.lock().unwrap().generation;
        let mut invalidated = 0;
        for purpose in [Purpose::Start(RUN), Purpose::Install(RUN)] {
            pass(purpose, &exclusion, &lifecycle, Facts::default, || {
                invalidated += 1
            })
            .unwrap();
        }
        assert_eq!(invalidated, 2);
        assert_eq!(
            lifecycle
                .lock()
                .unwrap()
                .start_if_current(ticket, &mut Fake),
            Ok(None)
        );
    }

    /// The order of locks in `engage_desktop` against that of an update.
    #[test]
    fn of_an_update_and_a_lockdown_that_race_exactly_one_wins() {
        let (mut updates, mut lockdowns) = (0, 0);
        for round in 0..2000 {
            let exclusion = Exclusion::new();
            let lifecycle = Mutex::<Lifecycle>::default();
            let ticket = lifecycle.lock().unwrap().generation;
            let barrier = Barrier::new(2);
            let (update, lockdown) = std::thread::scope(|scope| {
                let update = scope.spawn(|| {
                    barrier.wait();
                    // Shift the start so that both orders happen.
                    (0..round % 50).for_each(|_| std::hint::spin_loop());
                    pass(
                        Purpose::Start(RUN),
                        &exclusion,
                        &lifecycle,
                        Facts::default,
                        || {},
                    )
                    .is_ok()
                });
                let lockdown = scope.spawn(|| {
                    barrier.wait();
                    let Ok(_step) = exclusion.exam_step() else {
                        return false;
                    };
                    let mut lifecycle = lifecycle.lock().unwrap();
                    lifecycle.start_if_current(ticket, &mut Fake) == Ok(Some(true))
                });
                (update.join().unwrap(), lockdown.join().unwrap())
            });
            assert!(update != lockdown, "update {update}, lockdown {lockdown}");
            updates += usize::from(update);
            lockdowns += usize::from(lockdown);
        }
        assert!(
            updates > 0 && lockdowns > 0,
            "one side always won: {updates} {lockdowns}"
        );
    }
}
