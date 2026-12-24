//! Leaving the exam is one entry for staff: the one that names the program in front,
//! or else the leaving itself.
//!
//! Who notices the leaving asks the watch over the windows for a look at once. That
//! happens on a thread of its own, never on the main thread, which has to bring the exam
//! back. Without a yes in time the leaving is told as if nobody had been asked.

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// The page waits a second and a half for a word about the leaving. The rest is for
/// the way there.
const ANSWER: Duration = Duration::from_millis(700);

/// Whether a leaving is a new one. macOS says in two ways that the exam was left, and
/// leaves one of them out when the exam is back within a moment. So both count, and what
/// belongs to one leaving is one.
pub(super) struct Away {
    left: bool,
    back: Option<Instant>,
}

impl Away {
    /// Another program that asks for the front a second time gets it for a blink after
    /// the exam was back. Nobody leaves twice in this time.
    const SAME: Duration = Duration::from_millis(500);

    pub const fn new() -> Self {
        Self {
            left: false,
            back: None,
        }
    }

    /// True if staff have to hear of it.
    pub fn left(&mut self, now: Instant) -> bool {
        let known = std::mem::replace(&mut self.left, true);
        let same = self
            .back
            .is_some_and(|back| now.saturating_duration_since(back) < Self::SAME);
        !known && !same
    }

    /// The exam is in front.
    pub fn back(&mut self, now: Instant) {
        if std::mem::take(&mut self.left) {
            self.back = Some(now);
        }
    }
}

/// The exam does not have the keyboard any more.
struct Left {
    /// When it got it the last time.
    since: Instant,
    told: Sender<bool>,
}

/// Asks the watch for a look out of turn.
#[derive(Clone)]
pub(super) struct Asks(Sender<Left>);

impl Asks {
    /// Whether staff are told what the exam was left for. Waits for it.
    fn left(&self, since: Instant) -> bool {
        let (told, answer) = channel();
        self.0.send(Left { since, told }).is_ok() && answer.recv_timeout(ANSWER).unwrap_or(false)
    }
}

/// The exam was left. Returns at once; `tell` runs unless staff are told what it was left
/// for, and in every case in which that does not become clear.
pub(super) fn left(asks: Option<Asks>, since: Instant, tell: impl Fn() + Copy + Send + 'static) {
    let Some(asks) = asks else {
        return tell();
    };
    let wait = move || {
        if !asks.left(since) {
            tell();
        }
    };
    let name = "ams-exam-left".to_string();
    if std::thread::Builder::new().name(name).spawn(wait).is_err() {
        tell();
    }
}

/// The side of the watch.
pub(super) struct Asked {
    questions: Receiver<Left>,
    /// Without anybody who could ask, waiting would not wait.
    _open: Sender<Left>,
    waiting: Vec<Left>,
    /// The last look that told staff what the exam was left for. It counts for one
    /// leaving.
    told: Option<Instant>,
}

pub(super) fn questions() -> (Asks, Asked) {
    let (ask, questions) = channel();
    let asked = Asked {
        questions,
        _open: ask.clone(),
        waiting: Vec::new(),
        told: None,
    };
    (Asks(ask), asked)
}

impl Asked {
    /// Waits for the regular look, or for a question. Whether somebody asked.
    pub fn wait(&mut self, until: Instant) -> bool {
        let left = until.saturating_duration_since(Instant::now());
        // Also under many questions the regular work is done in time.
        if left.is_zero() {
            return false;
        }
        match self.questions.recv_timeout(left) {
            Ok(question) => self.waiting.push(question),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return false,
        }
        true
    }

    /// After every look: `told` as the app says, `began` when the look did.
    pub fn answer(&mut self, began: Instant, told: bool) {
        if told {
            self.told = Some(began);
        }
        for question in self.waiting.drain(..) {
            // A look before the question may have been the first to see the program.
            let yes = self.told.take_if(|told| *told >= question.since).is_some();
            // Nobody waits any more: the leaving has been told already.
            let _ = question.told.send(yes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn later(millis: u64) -> Instant {
        Instant::now() + Duration::from_millis(millis)
    }

    #[test]
    fn a_leaving_counts_once_whichever_way_macos_says_it() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut away = Away::new();
        // Both messages, one of them late.
        assert!(away.left(at(0)));
        assert!(!away.left(at(5)));
        away.back(at(20));
        assert!(!away.left(at(25)));
        away.back(at(30));
        // Only one of them, a second later. A return can be told twice.
        assert!(away.left(at(1_000)));
        away.back(at(1_016));
        away.back(at(1_400));
        // The time counts from the return itself.
        assert!(away.left(at(1_600)));
        // Away for long is still one leaving.
        assert!(!away.left(at(60_000)));
        away.back(at(60_100));
        assert!(away.left(at(61_000)));
    }

    /// One leaving, answered by looks that say `looks`. How often it was told itself.
    fn leaving(since: Instant, looks: &[(Instant, bool)]) -> usize {
        let (asks, mut asked) = questions();
        let (tell, told) = channel();
        let answer = std::thread::spawn(move || {
            if !asks.left(since) {
                let _ = tell.send(());
            }
        });
        assert!(asked.wait(later(10_000)));
        for (began, told) in looks {
            asked.answer(*began, *told);
        }
        drop(asked);
        answer.join().expect("an answer");
        told.try_iter().count()
    }

    #[test]
    fn a_leaving_is_told_unless_staff_hear_what_it_was_for() {
        let now = Instant::now();
        assert_eq!(leaving(now, &[(later(1), true)]), 0);
        assert_eq!(leaving(now, &[(later(1), false)]), 1);
        // The watch ends without a look.
        assert_eq!(leaving(now, &[]), 1);
    }

    #[test]
    fn an_earlier_look_counts_for_this_leaving_only() {
        let (asks, mut asked) = questions();
        let start = Instant::now();
        let mut leave = |since: Instant, look: Option<Instant>| {
            let asks = asks.clone();
            let answer = std::thread::spawn(move || asks.left(since));
            assert!(asked.wait(later(10_000)));
            asked.answer(look.unwrap_or(since), look.is_some());
            answer.join().expect("an answer")
        };
        assert!(leave(start, Some(later(0))));
        // Left again: what was told belongs to the time before.
        assert!(!leave(start, None));
        assert!(!leave(later(60_000), Some(start)));

        // The regular look saw the program just before the question came.
        asked.answer(later(0), true);
        let answer = std::thread::spawn(move || asks.left(start));
        assert!(asked.wait(later(10_000)));
        asked.answer(later(0), false);
        assert!(answer.join().expect("an answer"));
    }

    #[test]
    fn nobody_waits_for_a_watch_that_does_not_answer() {
        static TOLD: AtomicUsize = AtomicUsize::new(0);
        let tell = || {
            TOLD.fetch_add(1, Ordering::SeqCst);
        };
        // It hangs in a look.
        let (asks, asked) = questions();
        let began = Instant::now();
        left(Some(asks.clone()), began, tell);
        // The main thread goes on at once.
        assert!(began.elapsed() < ANSWER / 2);
        assert_eq!(TOLD.load(Ordering::SeqCst), 0);
        let deadline = later(10_000);
        while TOLD.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(began.elapsed() >= ANSWER);
        assert_eq!(TOLD.load(Ordering::SeqCst), 1);
        // It has ended, or never began.
        drop(asked);
        assert!(!asks.left(began));
        left(None, began, tell);
        assert_eq!(TOLD.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn questions_do_not_hold_up_the_regular_work() {
        let (asks, mut asked) = questions();
        let until = later(60);
        assert!(!asked.wait(until));
        assert!(Instant::now() >= until);
        let (told, _answer) = channel();
        let since = Instant::now();
        asks.0.send(Left { since, told }).expect("open");
        assert!(!asked.wait(until));
        assert!(asked.wait(later(10_000)));
    }
}
