// ── Fullscreen kiosk: pure decision core (platform-neutral, unit-tested, no Win32) ──

use crate::leaving::Why;

/// Only observed window state counts as success; a queued setter is not an acknowledgement.
pub fn retry_until_verified(
    mut engage_and_verify: impl FnMut() -> bool,
    mut pause: impl FnMut(std::time::Duration),
) -> bool {
    for attempt in 0..3 {
        if attempt > 0 {
            pause(std::time::Duration::from_millis(100 * attempt));
        }
        if engage_and_verify() {
            return true;
        }
    }
    false
}

pub const KIOSK_TICK_MS: u64 = 750;
const NULL_LOCK_TICKS: u32 = 2;
/// Attempts after which the pause between two nudges stays as it is.
const MOST_ATTEMPTS: u32 = 4;
/// Re-assert audit events are throttled to at most one per this window, per kind,
/// so a sustained fullscreen/always-on-top fight cannot flood the proctor log,
/// while a single drift (e.g. one F11 press) is always reported. The window op
/// itself is NEVER throttled, only the audit event is.
const REASSERT_REPORT_THROTTLE_MS: u64 = 5000;

/// Backoff before the next foreground nudge, by 1-based attempt number:
/// 1→750ms, 2→1500, 3→3000, 4→6000 (capped). The *schedule*, not the count,
/// is the anti-tight-loop safety property (spec §6).
fn backoff_ms(attempt: u32) -> u64 {
    let shift = attempt.saturating_sub(1).min(13);
    KIOSK_TICK_MS.saturating_mul(1u64 << shift).min(6000)
}

/// True if a re-assert audit event for this kind may be emitted now (first ever,
/// or the throttle window has elapsed since the last emit). The caller updates
/// the last-emit timestamp only when it actually emits.
fn reassert_report_due(last_ms: Option<u64>, now_ms: u64) -> bool {
    match last_ms {
        None => true,
        Some(last) => now_ms.saturating_sub(last) >= REASSERT_REPORT_THROTTLE_MS,
    }
}

#[derive(Clone, Debug)]
struct Episode {
    phase: Why,
    sticky_hwnd: isize,
    attempts: u32,
    next_attempt_ms: u64,
}

impl Episode {
    const fn new(phase: Why, sticky_hwnd: isize, now_ms: u64) -> Self {
        Self {
            phase,
            sticky_hwnd,
            attempts: 0,
            next_attempt_ms: now_ms,
        }
    }
}

#[derive(Default)]
pub struct KioskState {
    episode: Option<Episode>,
    null_streak: u32,
    last_fs_reassert_ms: Option<u64>,
    last_aot_reassert_ms: Option<u64>,
}

pub struct TickInput {
    pub now_ms: u64,
    pub exam_is_foreground: bool,
    /// The keyboard is in the exam window or in another one of the exam itself.
    pub exam_has_keyboard: bool,
    pub foreground_is_null: bool,
    pub foreground_hwnd: isize,
    pub foreground_is_secure_system: bool,
    pub foreground_process: Option<String>,
    pub is_fullscreen: bool,
    pub is_always_on_top: bool,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Action {
    ReassertFullscreen,
    ReassertAlwaysOnTop,
    NudgeForeground,
    /// Only for the record: the exam window was put right.
    Report {
        event: &'static str,
        detail: &'static str,
    },
    /// What `leaving` has to hear: who has the keyboard.
    Left {
        why: Why,
        name: Option<String>,
    },
    Back,
}

fn reassert_window_state(state: &mut KioskState, input: &TickInput, actions: &mut Vec<Action>) {
    if !input.is_fullscreen {
        actions.push(Action::ReassertFullscreen); // enforcement: every drift tick
        if reassert_report_due(state.last_fs_reassert_ms, input.now_ms) {
            state.last_fs_reassert_ms = Some(input.now_ms);
            actions.push(Action::Report {
                event: "fullscreen_reasserted",
                detail: "exam lost fullscreen, re-asserted",
            });
        }
    }
    if !input.is_always_on_top {
        actions.push(Action::ReassertAlwaysOnTop); // enforcement: every drift tick
        if reassert_report_due(state.last_aot_reassert_ms, input.now_ms) {
            state.last_aot_reassert_ms = Some(input.now_ms);
            actions.push(Action::Report {
                event: "always_on_top_reasserted",
                detail: "exam lost always-on-top, re-asserted",
            });
        }
    }
}

/// Decide what the watchdog must do this tick. Pure: mutates `state`, returns actions.
/// Who has the keyboard is said at every tick; `leaving` knows what is new in it.
pub fn decide(state: &mut KioskState, input: TickInput) -> Vec<Action> {
    let mut actions = Vec::new();
    if input.exam_has_keyboard {
        actions.push(Action::Back);
    }

    // CASE A, exam is foreground: close any episode and restore window state.
    if input.exam_is_foreground {
        state.null_streak = 0;
        state.episode = None;
        reassert_window_state(state, &input, &mut actions);
        return actions;
    }

    // CASE B, NULL foreground: transient stays fail-safe; sustained = workstation locked.
    if input.foreground_is_null {
        state.null_streak = state.null_streak.saturating_add(1);
        if state.null_streak >= NULL_LOCK_TICKS {
            let locked = || Episode::new(Why::Locked, 0, input.now_ms);
            state.episode.get_or_insert_with(locked).phase = Why::Locked;
            actions.push(Action::Left {
                why: Why::Locked,
                name: None,
            });
        }
        return actions;
    }

    // CASE C, a foreign window holds foreground.
    state.null_streak = 0;
    if input.foreground_is_secure_system {
        let question = || Episode::new(Why::SystemDialog, 0, input.now_ms);
        state.episode.get_or_insert_with(question);
        actions.push(Action::Left {
            why: Why::SystemDialog,
            name: input.foreground_process,
        });
        return actions; // legit OS dialog, never fight
    }

    // normal foreign app: open/transition episode, then gentle nudge with backoff.
    if !input.exam_has_keyboard {
        actions.push(Action::Left {
            why: Why::Program,
            name: input.foreground_process.clone(),
        });
    }
    let (now, window) = (input.now_ms, input.foreground_hwnd);
    let same = |ep: &Episode| ep.phase == Why::Program && ep.sticky_hwnd == window;
    let mut episode = state
        .episode
        .take()
        .filter(same)
        .unwrap_or_else(|| Episode::new(Why::Program, window, now));
    if now >= episode.next_attempt_ms {
        episode.attempts = (episode.attempts + 1).min(MOST_ATTEMPTS);
        episode.next_attempt_ms = now.saturating_add(backoff_ms(episode.attempts));
        actions.push(Action::NudgeForeground);
    }
    state.episode = Some(episode);
    // Window-state drift must not wait for foreground recovery. A virtual
    // desktop move can leave another ordinary app focused for several ticks.
    reassert_window_state(state, &input, &mut actions);
    actions
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engagement_retries_unverified_state_and_stops_on_confirmation() {
        let mut observations = [false, false, true].into_iter();
        let mut delays = Vec::new();
        assert!(retry_until_verified(
            || observations.next().expect("no attempt after success"),
            |delay| delays.push(delay.as_millis()),
        ));
        assert_eq!(delays, [100, 200]);
        assert!(retry_until_verified(
            || true,
            |_| panic!("no pause after success")
        ));
    }

    #[test]
    fn engagement_refuses_entry_after_three_unverified_attempts() {
        let mut calls = 0;
        let mut delays = Vec::new();
        assert!(!retry_until_verified(
            || {
                calls += 1;
                false
            },
            |delay| delays.push(delay.as_millis()),
        ));
        assert_eq!(calls, 3);
        assert_eq!(delays, [100, 200]);
    }

    fn base() -> TickInput {
        TickInput {
            now_ms: 0,
            exam_is_foreground: false,
            exam_has_keyboard: false,
            foreground_is_null: false,
            foreground_hwnd: 0,
            foreground_is_secure_system: false,
            foreground_process: None,
            is_fullscreen: true,
            is_always_on_top: true,
        }
    }
    fn exam_fg(now: u64, fs: bool, aot: bool) -> TickInput {
        TickInput {
            now_ms: now,
            exam_is_foreground: true,
            exam_has_keyboard: true,
            is_fullscreen: fs,
            is_always_on_top: aot,
            ..base()
        }
    }
    fn null_fg(now: u64) -> TickInput {
        TickInput {
            now_ms: now,
            foreground_is_null: true,
            ..base()
        }
    }
    fn foreign(now: u64, hwnd: isize, name: &str) -> TickInput {
        TickInput {
            now_ms: now,
            foreground_hwnd: hwnd,
            foreground_process: Some(name.into()),
            ..base()
        }
    }
    fn secure(now: u64, hwnd: isize, name: &str) -> TickInput {
        TickInput {
            now_ms: now,
            foreground_hwnd: hwnd,
            foreground_is_secure_system: true,
            foreground_process: Some(name.into()),
            ..base()
        }
    }
    fn has(a: &[Action], e: &str) -> bool {
        a.iter()
            .any(|x| matches!(x, Action::Report { event, .. } if *event == e))
    }
    fn left(a: &[Action], reason: Why) -> bool {
        a.iter()
            .any(|x| matches!(x, Action::Left { why, .. } if *why == reason))
    }
    fn nudges(a: &[Action]) -> usize {
        a.iter()
            .filter(|x| matches!(x, Action::NudgeForeground))
            .count()
    }

    #[test]
    fn case_a_reasserts_only_on_drift() {
        let mut s = KioskState::default();
        // no drift → nothing
        assert_eq!(decide(&mut s, exam_fg(0, true, true)), [Action::Back]);
        // fullscreen drift (first) → window op + throttled Info report, no aot op
        let a = decide(&mut s, exam_fg(0, false, true));
        assert!(a.contains(&Action::ReassertFullscreen));
        assert!(has(&a, "fullscreen_reasserted"));
        assert!(!a.iter().any(|x| matches!(x, Action::ReassertAlwaysOnTop)));
        // always-on-top drift (first) → window op + throttled Info report
        let b = decide(&mut s, exam_fg(0, true, false));
        assert!(b.contains(&Action::ReassertAlwaysOnTop));
        assert!(has(&b, "always_on_top_reasserted"));
    }

    #[test]
    fn transient_null_is_silent_and_a_sustained_one_is_a_lock() {
        let mut s = KioskState::default();
        assert!(decide(&mut s, null_fg(0)).is_empty());
        assert!(left(&decide(&mut s, null_fg(750)), Why::Locked));
    }

    #[test]
    fn a_foreign_window_is_said_and_nudged() {
        let mut s = KioskState::default();
        let a = decide(&mut s, foreign(0, 111, "chrome.exe"));
        assert!(left(&a, Why::Program));
        assert_eq!(nudges(&a), 1);
    }

    #[test]
    fn foreign_window_does_not_delay_fullscreen_recovery() {
        let mut s = KioskState::default();
        let a = decide(
            &mut s,
            TickInput {
                is_fullscreen: false,
                is_always_on_top: false,
                ..foreign(0, 111, "chrome.exe")
            },
        );
        assert!(a.contains(&Action::ReassertFullscreen));
        assert!(a.contains(&Action::ReassertAlwaysOnTop));
        assert!(left(&a, Why::Program));
        assert_eq!(nudges(&a), 1);

        let b = decide(
            &mut s,
            TickInput {
                is_fullscreen: false,
                is_always_on_top: false,
                ..foreign(750, 111, "chrome.exe")
            },
        );
        assert!(b.contains(&Action::ReassertFullscreen));
        assert!(b.contains(&Action::ReassertAlwaysOnTop));
        assert!(!has(&b, "fullscreen_reasserted"));
        assert!(!has(&b, "always_on_top_reasserted"));
        assert_eq!(nudges(&b), 1); // foreground backoff is unchanged
    }

    #[test]
    fn secure_or_null_foreground_never_reasserts_window_state() {
        let mut s = KioskState::default();
        for input in [
            TickInput {
                is_fullscreen: false,
                is_always_on_top: false,
                ..null_fg(0)
            },
            TickInput {
                is_fullscreen: false,
                is_always_on_top: false,
                ..secure(750, 999, "consent.exe")
            },
        ] {
            let actions = decide(&mut s, input);
            assert!(!actions.contains(&Action::ReassertFullscreen));
            assert!(!actions.contains(&Action::ReassertAlwaysOnTop));
            assert_eq!(nudges(&actions), 0);
        }
    }

    #[test]
    fn nudges_are_multi_second_spaced_not_a_tight_loop() {
        let mut s = KioskState::default();
        assert_eq!(nudges(&decide(&mut s, foreign(0, 111, "x.exe"))), 1); // #1 @ t0
        assert_eq!(nudges(&decide(&mut s, foreign(100, 111, "x.exe"))), 0); // inside gap
        assert_eq!(nudges(&decide(&mut s, foreign(749, 111, "x.exe"))), 0); // inside gap
        assert_eq!(nudges(&decide(&mut s, foreign(750, 111, "x.exe"))), 1); // #2 @ 750
        assert_eq!(nudges(&decide(&mut s, foreign(2249, 111, "x.exe"))), 0);
        assert_eq!(nudges(&decide(&mut s, foreign(2250, 111, "x.exe"))), 1); // #3 @ 2250
        assert_eq!(nudges(&decide(&mut s, foreign(5249, 111, "x.exe"))), 0);
        assert_eq!(nudges(&decide(&mut s, foreign(5250, 111, "x.exe"))), 1); // #4 @ 5250
    }

    #[test]
    fn a_window_that_stays_is_nudged_without_end_at_the_capped_pace() {
        let mut s = KioskState::default();
        for t in [0u64, 750, 2250, 5250] {
            assert_eq!(nudges(&decide(&mut s, foreign(t, 111, "x.exe"))), 1);
        }
        assert_eq!(nudges(&decide(&mut s, foreign(11249, 111, "x.exe"))), 0); // final 6s gap
        let a = decide(&mut s, foreign(11250, 111, "x.exe"));
        assert_eq!(nudges(&a), 1);
        let b = decide(&mut s, foreign(17250, 111, "x.exe"));
        assert_eq!(nudges(&b), 1);
        assert_eq!(nudges(&decide(&mut s, foreign(20000, 111, "x.exe"))), 0);
    }

    #[test]
    fn different_foreign_window_resets_backoff() {
        let mut s = KioskState::default();
        assert_eq!(nudges(&decide(&mut s, foreign(0, 111, "a.exe"))), 1);
        assert_eq!(nudges(&decide(&mut s, foreign(100, 111, "a.exe"))), 0); // inside gap
        assert_eq!(nudges(&decide(&mut s, foreign(100, 222, "b.exe"))), 1); // new hwnd → reset
    }

    #[test]
    fn secure_foreground_never_nudged() {
        let mut s = KioskState::default();
        let a = decide(&mut s, secure(0, 999, "consent.exe"));
        assert!(left(&a, Why::SystemDialog));
        assert_eq!(nudges(&a), 0);
    }

    /// A dialog of the exam has the keyboard: nobody has left.
    #[test]
    fn a_window_of_the_exam_itself_is_no_leaving() {
        let mut s = KioskState::default();
        let own = TickInput {
            exam_has_keyboard: true,
            ..foreign(0, 111, "ams-access.exe")
        };
        let a = decide(&mut s, own);
        assert!(a.contains(&Action::Back));
        assert!(!left(&a, Why::Program));
        assert_eq!(nudges(&a), 1);
    }

    #[test]
    fn recovery_clears_state() {
        let mut s = KioskState::default();
        decide(&mut s, null_fg(0));
        decide(&mut s, null_fg(750));
        decide(&mut s, exam_fg(1000, true, true));
        assert!(s.episode.is_none());
        assert_eq!(s.null_streak, 0);
    }

    fn count_event(a: &[Action], e: &str) -> usize {
        a.iter()
            .filter(|x| matches!(x, Action::Report { event, .. } if *event == e))
            .count()
    }

    #[test]
    fn reassert_throttle_is_per_kind_independent() {
        let mut s = KioskState::default();
        // fullscreen drift at t0 → fullscreen event, NO aot event
        let a = decide(&mut s, exam_fg(0, false, true));
        assert_eq!(count_event(&a, "fullscreen_reasserted"), 1);
        assert_eq!(count_event(&a, "always_on_top_reasserted"), 0);
        // t=1000 (within the fullscreen throttle window): fullscreen STILL drifts (its event is
        // suppressed) but always-on-top drifts for the FIRST time → it emits independently,
        // proving the two throttle timestamps are separate.
        let b = decide(&mut s, exam_fg(1000, false, false));
        assert_eq!(count_event(&b, "fullscreen_reasserted"), 0);
        assert_eq!(count_event(&b, "always_on_top_reasserted"), 1);
    }

    #[test]
    fn reassert_first_emits_sustained_throttled_then_reemits_after_gap() {
        let mut s = KioskState::default();
        // first drift → exactly one event, and the window op
        let t0 = decide(&mut s, exam_fg(0, false, true));
        assert_eq!(count_event(&t0, "fullscreen_reasserted"), 1);
        assert!(t0.contains(&Action::ReassertFullscreen));
        // sustained sub-window fight → event suppressed, but the window op STILL fires every tick
        let t700 = decide(&mut s, exam_fg(700, false, true));
        assert_eq!(count_event(&t700, "fullscreen_reasserted"), 0);
        assert!(t700.contains(&Action::ReassertFullscreen));
        let t1400 = decide(&mut s, exam_fg(1400, false, true));
        assert_eq!(count_event(&t1400, "fullscreen_reasserted"), 0);
        // after the throttle window elapses, a fresh drift emits again (throttle resets, no latch)
        let t5000 = decide(&mut s, exam_fg(5000, false, true));
        assert_eq!(count_event(&t5000, "fullscreen_reasserted"), 1);
    }
}
