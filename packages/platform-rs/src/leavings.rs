//! What happened at the front since the watch for the record last looked: the exam was
//! left, and it was back. The exam comes back within moments, and one look of that watch
//! at an unknown program can last seconds. So each change is kept with its time, and two
//! short leavings do not become a long one in the record.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

/// So many changes wait for the record at most. The watch takes one at each of its looks.
/// What comes on top is part of the last leaving that is kept.
const WAITING: usize = 8;

/// What the exam was left for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Left {
    /// As `observe_foreground` gave it, before anything was done.
    pub observed: (bool, bool, isize, bool, Option<String>),
    /// The window in the list of windows, and how much of the exam it covered.
    pub(crate) window: isize,
    pub(crate) covers: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub at: Instant,
    /// None: the exam was back.
    pub left: Option<Left>,
}

#[derive(Default)]
struct Waiting {
    changes: VecDeque<Change>,
    /// The last change that was kept is a leaving.
    away: bool,
}

#[derive(Clone, Default)]
pub struct Leavings(Arc<Mutex<Waiting>>);

impl Leavings {
    /// The oldest one that is not recorded yet.
    pub fn take(&self) -> Option<Change> {
        self.lock().changes.pop_front()
    }

    pub(crate) fn left(&self, at: Instant, left: Left) {
        let mut waiting = self.lock();
        if waiting.changes.len() < WAITING {
            waiting.away = true;
            let left = Some(left);
            waiting.changes.push_back(Change { at, left });
        }
    }

    /// Always kept after a leaving that was, or that one would never end.
    pub(crate) fn back(&self, at: Instant) {
        let mut waiting = self.lock();
        if std::mem::take(&mut waiting.away) {
            waiting.changes.push_back(Change { at, left: None });
        }
    }

    fn lock(&self) -> MutexGuard<'_, Waiting> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn window(window: isize) -> Left {
        Left {
            observed: (false, false, window, false, Some("other.exe".into())),
            window,
            covers: Some(50),
        }
    }

    fn all(leavings: &Leavings) -> Vec<(Instant, Option<isize>)> {
        std::iter::from_fn(|| leavings.take())
            .map(|change| (change.at, change.left.map(|left| left.window)))
            .collect()
    }

    #[test]
    fn two_short_leavings_for_one_window_stay_two_with_their_times() {
        let (leavings, start) = (Leavings::default(), Instant::now());
        let at = |ms| start + Duration::from_millis(ms);
        leavings.left(at(0), window(7));
        leavings.back(at(200));
        leavings.left(at(2_500), window(7));
        leavings.back(at(2_700));
        assert_eq!(
            all(&leavings),
            [
                (at(0), Some(7)),
                (at(200), None),
                (at(2_500), Some(7)),
                (at(2_700), None)
            ]
        );
        assert_eq!(leavings.take(), None);
    }

    #[test]
    fn a_return_is_told_once_and_only_after_a_leaving() {
        let (leavings, now) = (Leavings::default(), Instant::now());
        leavings.back(now);
        assert_eq!(leavings.take(), None);
        leavings.left(now, window(1));
        leavings.left(now, window(2));
        // Also when the leaving was taken long before.
        assert_eq!(all(&leavings).len(), 2);
        leavings.back(now);
        leavings.back(now);
        assert_eq!(all(&leavings), [(now, None)]);
    }

    #[test]
    fn many_leavings_wait_in_a_small_place_and_the_last_one_ends() {
        let (leavings, now) = (Leavings::default(), Instant::now());
        for _ in 0..100 {
            leavings.left(now, window(7));
            leavings.back(now);
        }
        let kept = all(&leavings);
        assert!(kept.len() <= WAITING + 1, "{}", kept.len());
        assert!(kept
            .chunks(2)
            .all(|two| two == [(now, Some(7)), (now, None)]));
        // An odd number of places: the return is kept although all are taken.
        (0..WAITING).for_each(|_| leavings.left(now, window(7)));
        leavings.back(now);
        assert_eq!(all(&leavings).last(), Some(&(now, None)));
        // And it goes on as before.
        leavings.left(now, window(8));
        assert_eq!(all(&leavings), [(now, Some(8))]);
    }
}
