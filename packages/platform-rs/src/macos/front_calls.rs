//! One short thread brings the exam back, however many times it is called: it does one
//! step on the main thread, waits, and looks whether that helped. Free of AppKit, so that
//! the turns between the threads are tested on every host.

use super::front_rules::{Next, Pace, Return};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// macOS puts the Dock and the menu bar away a moment after the exam is back.
const SETTLES: Duration = Duration::from_millis(150);
/// How often in a row the main thread may be too busy for a step.
const BUSY: usize = 4;

/// The exam on this Mac. `generation` says which lockdown wants it in front.
pub(super) trait Exam: Sync {
    fn is_on(&self, generation: u64) -> bool;
    /// Look who is in front and do what comes next. `None`: the main thread is busy.
    fn step(&self, generation: u64, so_far: Return) -> Option<(Return, Next)>;
    /// The exam has been in front for a moment.
    fn settle(&self, generation: u64);
}

struct State {
    generation: u64,
    /// A thread brings the exam back.
    running: bool,
    /// Something happened since its last look.
    again: bool,
}

pub(super) struct Calls {
    state: Mutex<State>,
    called: Condvar,
    pace: Mutex<Pace>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Calls {
    pub const fn new() -> Self {
        Self {
            state: Mutex::new(State {
                generation: 0,
                running: false,
                again: false,
            }),
            called: Condvar::new(),
            pace: Mutex::new(Pace::new()),
        }
    }

    /// The front changed, or may have. Returns at once; false if no thread was to be had.
    pub fn call(&'static self, exam: &'static impl Exam, generation: u64) -> bool {
        if !exam.is_on(generation) {
            return true;
        }
        let mut state = lock(&self.state);
        state.generation = generation;
        state.again = true;
        self.called.notify_all();
        if std::mem::replace(&mut state.running, true) {
            return true;
        }
        drop(state);
        let run = move || {
            if catch_unwind(AssertUnwindSafe(|| self.bring_back(exam))).is_err() {
                lock(&self.state).running = false;
            }
        };
        let name = "ams-exam-front".to_string();
        let started = std::thread::Builder::new().name(name).spawn(run).is_ok();
        if !started {
            lock(&self.state).running = false;
        }
        started
    }

    /// Until nobody calls any more.
    fn bring_back(&self, exam: &impl Exam) {
        loop {
            self.one_return(exam);
            let mut state = lock(&self.state);
            if !state.again || !exam.is_on(state.generation) {
                state.running = false;
                return;
            }
        }
    }

    fn one_return(&self, exam: &impl Exam) {
        let (first, rival) = {
            let (pace, now) = (lock(&self.pace), Instant::now());
            (pace.wait(now), pace.has_a_rival(now))
        };
        std::thread::sleep(first);
        let mut going_back = match rival {
            true => Return::from_a_rival(),
            false => Return::default(),
        };
        let mut busy = 0;
        let mut left_again = false;
        loop {
            let (generation, called) = {
                let mut state = lock(&self.state);
                // Whoever calls from here on wants another look.
                (state.generation, std::mem::take(&mut state.again))
            };
            if !exam.is_on(generation) {
                return;
            }
            left_again |= called && going_back.has_tried();
            let Some((so_far, next)) = exam.step(generation, going_back) else {
                busy += 1;
                match busy < BUSY {
                    true => continue,
                    // The slow watch takes over.
                    false => return,
                }
            };
            if so_far.has_tried() && !going_back.has_tried() {
                lock(&self.pace).returned(Instant::now());
            }
            going_back = so_far;
            match next {
                Next::Do(_, pause) => std::thread::sleep(pause),
                Next::GiveUp => {
                    // The exam may have been back and left again between two looks. That
                    // leaving had only the ways that were still open, so it gets all of
                    // them now. The pace keeps this slow.
                    if left_again {
                        lock(&self.state).again = true;
                    }
                    return;
                }
                Next::Rest => {
                    if !self.called_within(SETTLES) {
                        exam.settle(generation);
                    }
                    return;
                }
            }
        }
    }

    /// Waits, but not longer than until the next call.
    fn called_within(&self, pause: Duration) -> bool {
        let state = lock(&self.state);
        let (state, _) = self
            .called
            .wait_timeout_while(state, pause, |state| !state.again)
            .unwrap_or_else(PoisonError::into_inner);
        state.again
    }
}

#[cfg(test)]
mod tests {
    use super::super::front_rules::{Act, InFront};
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    /// A Mac with an exam and another program. `works` is the only way that helps.
    struct Mac {
        generation: AtomicU64,
        exam_in_front: Mutex<bool>,
        works: Act,
        steps: AtomicUsize,
        settled: AtomicUsize,
        busy: AtomicUsize,
        breaks: AtomicUsize,
        /// So many ways are refused first.
        refuses: AtomicUsize,
    }

    impl Exam for Mac {
        fn is_on(&self, generation: u64) -> bool {
            self.generation.load(Ordering::SeqCst) == generation
        }
        fn step(&self, _: u64, mut so_far: Return) -> Option<(Return, Next)> {
            // Only the one thread that takes the steps counts down.
            let take = |left: &AtomicUsize| {
                let some = left.load(Ordering::SeqCst) > 0;
                if some {
                    left.fetch_sub(1, Ordering::SeqCst);
                }
                some
            };
            if take(&self.busy) {
                return None;
            }
            assert!(!take(&self.breaks), "as a fault in a step");
            self.steps.fetch_add(1, Ordering::SeqCst);
            let mut exam_in_front = lock(&self.exam_in_front);
            let next = so_far.next(match *exam_in_front {
                true => InFront::Exam,
                false => InFront::Program {
                    may_be_hidden: true,
                },
            });
            if matches!(next, Next::Do(..)) && !take(&self.refuses) {
                *exam_in_front |= matches!(next, Next::Do(act, _) if act == self.works);
            }
            Some((so_far, next))
        }
        fn settle(&self, _: u64) {
            self.settled.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn mac(works: Act) -> (&'static Mac, &'static Calls) {
        let mac = Mac {
            generation: AtomicU64::new(1),
            exam_in_front: Mutex::new(true),
            works,
            steps: AtomicUsize::new(0),
            settled: AtomicUsize::new(0),
            busy: AtomicUsize::new(0),
            breaks: AtomicUsize::new(0),
            refuses: AtomicUsize::new(0),
        };
        (Box::leak(Box::new(mac)), Box::leak(Box::new(Calls::new())))
    }

    impl Mac {
        /// Somebody clicks the other program, and macOS tells it twice.
        fn left(&'static self, calls: &'static Calls) {
            *lock(&self.exam_in_front) = false;
            assert!(calls.call(self, 1));
            assert!(calls.call(self, 1));
        }
    }

    fn wait_for(what: &str, done: impl Fn() -> bool) -> Duration {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(20), "never: {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
        began.elapsed()
    }

    #[test]
    fn the_exam_comes_back_each_time_and_the_thread_ends() {
        for works in [Act::Ask, Act::Open, Act::Hide] {
            let (mac, calls) = mac(works);
            for time in 0..4 {
                mac.left(calls);
                wait_for("the exam in front", || *lock(&mac.exam_in_front));
                // The next leaving comes in the middle of the rest, or after it.
                std::thread::sleep(Duration::from_millis(time * 90));
            }
            wait_for("the end of the thread", || !lock(&calls.state).running);
            assert!(*lock(&mac.exam_in_front), "{works:?}");
            assert!(mac.settled.load(Ordering::SeqCst) >= 1, "{works:?}");
        }
    }

    #[test]
    fn a_leaving_right_after_the_last_way_is_not_missed() {
        const ALL_WAYS: usize = 7;
        let (mac, calls) = mac(Act::Ask);
        mac.refuses.store(ALL_WAYS, Ordering::SeqCst);
        mac.left(calls);
        wait_for("the last way", || {
            mac.steps.load(Ordering::SeqCst) == ALL_WAYS
        });
        mac.left(calls);
        wait_for("the exam in front", || *lock(&mac.exam_in_front));
    }

    #[test]
    fn many_calls_at_once_are_one_thread_and_few_steps() {
        let (mac, calls) = mac(Act::Ask);
        // The first look takes as long as all the other calls.
        let look = lock(&mac.exam_in_front);
        assert!(calls.call(mac, 1));
        wait_for("the first look", || mac.steps.load(Ordering::SeqCst) == 1);
        for _ in 0..200 {
            assert!(calls.call(mac, 1));
        }
        drop(look);
        wait_for("the end of the thread", || !lock(&calls.state).running);
        // One more look for all of them.
        assert_eq!(mac.steps.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_busy_main_thread_and_a_fault_do_not_end_it_for_good() {
        let (mac, calls) = mac(Act::Ask);
        mac.busy.store(BUSY - 1, Ordering::SeqCst);
        mac.left(calls);
        wait_for("the exam after a busy time", || *lock(&mac.exam_in_front));
        wait_for("the end of the thread", || !lock(&calls.state).running);

        mac.breaks.store(1, Ordering::SeqCst);
        mac.left(calls);
        wait_for("the end after a fault", || {
            mac.breaks.load(Ordering::SeqCst) == 0 && !lock(&calls.state).running
        });
        mac.left(calls);
        wait_for("the exam after a fault", || *lock(&mac.exam_in_front));
    }

    #[test]
    fn nothing_is_done_once_the_lockdown_is_over() {
        let (mac, calls) = mac(Act::Hide);
        mac.left(calls);
        mac.generation.store(2, Ordering::SeqCst);
        wait_for("the end of the thread", || !lock(&calls.state).running);
        let steps = mac.steps.load(Ordering::SeqCst);
        assert!(calls.call(mac, 1));
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(mac.steps.load(Ordering::SeqCst), steps);
        // The next lockdown is brought back again.
        assert!(calls.call(mac, 2));
        wait_for("the exam in front", || *lock(&mac.exam_in_front));
    }
}
