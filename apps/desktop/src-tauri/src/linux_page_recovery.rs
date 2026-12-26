//! What happens when the page ends by itself.
//!
//! WebKit runs the page in a process of its own. When that process ends (a fault in
//! the web engine or in a library under it, or a computer without memory), the window
//! keeps the last picture, full screen and locked, and nothing in it answers any more.
//! The lockdown belongs to this process and goes on, so the page is loaded again where
//! it was: the exam then finds its session and the code that was kept on this computer.
//!
//! A page can also stand still while its process lives on, for example in an endless
//! loop of the web engine. For the student that is the same, so such a process is ended.
use std::cell::{Cell, RefCell};
use std::io::Write;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gtk::glib;
use webkit2gtk::{
    BackForwardListExt, BackForwardListItemExt, LoadEvent, WebProcessTerminationReason, WebViewExt,
};

/// Older endings no longer count.
const MEMORY: Duration = Duration::from_secs(10 * 60);
/// So often the page is loaded again by itself, and so long after its end: WebKit
/// first finishes with the old page, and one that ends each time does not use up the
/// computer. After that the student is told, and decides.
const WAITS: [Duration; 3] = [
    Duration::from_millis(200),
    Duration::from_secs(2),
    Duration::from_secs(10),
];

/// The page is asked again and again whether it still answers. The time until it is
/// taken for dead has to be much longer than anything a slow computer needs: whoever
/// ends a page that would have come back does the student harm.
const ASK_EVERY: Duration = Duration::from_secs(5);
const MOST_UNANSWERED: u32 = 12;

/// What to do now with the question whether the page answers.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Step {
    /// With the number of this question.
    Ask(u64),
    Wait,
    End,
}

/// Counted in ticks of this process and not by the clock, so that a computer that
/// slept, or stood still as a whole, does not count against the page.
#[derive(Default)]
struct Silence {
    question: u64,
    open: bool,
    unanswered: u32,
}

impl Silence {
    fn tick(&mut self) -> Step {
        if !self.open {
            self.open = true;
            self.question += 1;
            return Step::Ask(self.question);
        }
        self.unanswered += 1;
        if self.unanswered < MOST_UNANSWERED {
            return Step::Wait;
        }
        self.start_anew();
        Step::End
    }

    /// For the next question, or for a new page: it owes no answer to what the page
    /// before it was asked, also when WebKit never says that this question is over.
    fn start_anew(&mut self) {
        self.open = false;
        self.unanswered = 0;
    }

    /// Returns about how long it took, when that was long. An answer to an older
    /// question says nothing about the page that is there now.
    fn answered(&mut self, question: u64) -> Option<Duration> {
        if !self.open || question != self.question {
            return None;
        }
        let unanswered = self.unanswered;
        self.start_anew();
        (unanswered > 0).then(|| ASK_EVERY * unanswered)
    }
}

/// What follows one ending.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Next {
    wait: Duration,
    /// The notice, and not the page itself.
    notice: bool,
    /// The server hears of it. The notice can end too, again and again on a computer
    /// without memory, and says nothing new then.
    tell: bool,
}

/// What the window shows. The notice has the address of the page, so that does not
/// tell them apart.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum View {
    #[default]
    Page,
    /// Asked for, and not there yet.
    NoticeToCome,
    Notice,
}

impl View {
    /// A new document takes the place of the one before.
    fn committed(self) -> Self {
        match self {
            Self::NoticeToCome => Self::Notice,
            Self::Notice | Self::Page => Self::Page,
        }
    }
}

/// The latest endings, as many as decide what follows the next one.
#[derive(Default)]
struct Endings {
    latest: Vec<Instant>,
}

impl Endings {
    /// Counts one more, of what `view` says. Returns how many there were lately, and
    /// what follows.
    fn add(&mut self, now: Instant, view: View) -> (usize, Next) {
        self.latest
            .retain(|then| now.duration_since(*then) < MEMORY);
        self.latest.push(now);
        let count = self.latest.len();
        let notice = count > WAITS.len();
        if notice {
            self.latest.remove(0);
        }
        let again = notice && view != View::Page;
        let wait = if again {
            WAITS[WAITS.len() - 1]
        } else if notice {
            // It takes the place of a dead picture of the page, so it comes at once.
            WAITS[0]
        } else {
            WAITS[count - 1]
        };
        let tell = !again;
        (count, Next { wait, notice, tell })
    }
}

fn reason_name(reason: WebProcessTerminationReason) -> &'static str {
    match reason {
        WebProcessTerminationReason::Crashed => "crashed",
        WebProcessTerminationReason::ExceededMemoryLimit => "exceeded_memory_limit",
        _ => "other",
    }
}

/// A page without scripts, camera or graphics, so that what ended the exam page does
/// not end this one too. Its link is the address of the exam page.
fn notice(address: &str) -> String {
    let address = glib::markup_escape_text(address);
    format!(
        r#"<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>AMS Access</title>
<style>
  body {{ margin: 0; font: 16px/1.5 system-ui, sans-serif; color: #1b1b1b; background: #fff; }}
  main {{ min-height: 100vh; box-sizing: border-box; padding: 24px; display: grid;
         place-content: center; justify-items: start; gap: 16px; }}
  h1 {{ font-size: 22px; margin: 0; }}
  p {{ margin: 0; max-width: 34em; }}
  a {{ padding: 10px 18px; border-radius: 8px; color: #fff; background: #1b1b1b; text-decoration: none; }}
  a:focus-visible {{ outline: 3px solid #4a7dff; outline-offset: 2px; }}
</style>
<main>
<h1>This page has stopped working several times</h1>
<p id="what">The app no longer opens it again by itself. Code you had typed is kept on this computer.
   Once the page is open, look whether your last submission is listed. The time of a running
   contest goes on.</p>
<p id="who">Tell your invigilator now. If nobody is with you, write to team@amshq.in
   from another device and say that the exam page keeps stopping.</p>
<a href="{address}" aria-describedby="what who" autofocus>Open the page again</a>
</main>
</html>"#
    )
}

/// The view itself forgets its address with the process; its history does not.
fn address(webview: &webkit2gtk::WebView) -> Option<glib::GString> {
    webview.back_forward_list()?.current_item()?.uri()
}

/// GTK calls the functions below from C, and a panic that got there would end the app.
/// What comes after a step that failed is still done.
fn guarded(step: impl FnOnce()) {
    let _ = catch_unwind(AssertUnwindSafe(step));
}

/// Not eprintln!, which panics where nothing more can be written.
fn note(line: std::fmt::Arguments) {
    let _ = writeln!(std::io::stderr(), "AMS Access: {line}");
}

/// Ends the process of a page that has not answered for a long time. `still` is set
/// before, and WebKit then says that the process has ended.
fn end_a_page_that_stands_still(
    webview: &webkit2gtk::WebView,
    silence: Rc<RefCell<Silence>>,
    still: Rc<Cell<bool>>,
) {
    let webview = glib::object::ObjectExt::downgrade(webview);
    glib::timeout_add_local(ASK_EVERY, move || {
        let Some(webview) = webview.upgrade() else {
            return glib::ControlFlow::Break;
        };
        guarded(|| {
            let step = silence.borrow_mut().tick();
            match step {
                Step::Wait => {}
                Step::Ask(question) => {
                    let silence = silence.clone();
                    // Any answer will do, an error too: something is there that answers.
                    let given_up = gtk::gio::Cancellable::NONE;
                    webview.evaluate_javascript("0", None, None, given_up, move |_| {
                        guarded(|| {
                            if let Some(time) = silence.borrow_mut().answered(question) {
                                note(format_args!("the page answered after about {time:?}"));
                            }
                        });
                    });
                }
                Step::End => {
                    note(format_args!("the page stands still, its process is ended"));
                    still.set(true);
                    webview.terminate_web_process();
                }
            }
        });
        glib::ControlFlow::Continue
    });
}

/// `ended` hears of each ending that is news: its reason, how many there were lately,
/// and whether the page is loaded again by itself.
pub(crate) fn load_again_when_the_page_ends(
    webview: &webkit2gtk::WebView,
    ended: impl Fn(&'static str, usize, bool) + 'static,
) {
    let view = Rc::new(Cell::new(View::Page));
    let silence = Rc::new(RefCell::new(Silence::default()));
    let (shown, silent) = (view.clone(), silence.clone());
    webview.connect_load_changed(move |_, event| {
        if event == LoadEvent::Committed {
            shown.set(shown.get().committed());
            guarded(|| silent.borrow_mut().start_anew());
        }
    });
    let still = Rc::new(Cell::new(false));
    end_a_page_that_stands_still(webview, silence.clone(), still.clone());
    let endings = RefCell::new(Endings::default());
    webview.connect_web_process_terminated(move |webview, reason| {
        guarded(|| silence.borrow_mut().start_anew());
        guarded(|| {
            let (count, next) = endings.borrow_mut().add(Instant::now(), view.get());
            let reason = if still.take() {
                "stood_still"
            } else {
                reason_name(reason)
            };
            note(format_args!(
                "the process of the page ended ({reason}), {count} lately: {next:?}"
            ));
            if next.tell {
                guarded(|| ended(reason, count, !next.notice));
            }
            let webview = glib::object::ObjectExt::downgrade(webview);
            let view = view.clone();
            glib::timeout_add_local_once(next.wait, move || {
                guarded(|| {
                    if let Some(webview) = webview.upgrade() {
                        view.set(load(&webview, next.notice));
                    }
                });
            });
        });
    });
}

/// Returns what the window will show.
fn load(webview: &webkit2gtk::WebView, wants_notice: bool) -> View {
    match address(webview) {
        Some(address) if wants_notice => {
            // With the address as its base, or the app's own rule about where the
            // window may go refuses it.
            webview.load_alternate_html(&notice(&address), &address, Some(&address));
            View::NoticeToCome
        }
        _ => {
            webview.reload();
            View::Page
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What follows each ending, one every `every` seconds.
    fn after(endings: &mut Endings, start: Instant, every: u64, times: u64) -> Vec<(usize, Next)> {
        let mut view = View::Page;
        (0..times)
            .map(|n| {
                let (count, next) = endings.add(start + Duration::from_secs(n * every), view);
                view = if next.notice {
                    View::Notice
                } else {
                    View::Page
                };
                (count, next)
            })
            .collect()
    }

    #[test]
    fn a_page_that_ends_again_and_again_is_loaded_three_times_and_then_no_more() {
        let next = after(&mut Endings::default(), Instant::now(), 20, 4);
        let page = |wait| Next {
            wait,
            notice: false,
            tell: true,
        };
        let notice = Next {
            wait: WAITS[0],
            notice: true,
            tell: true,
        };
        assert_eq!(
            next,
            [
                (1, page(WAITS[0])),
                (2, page(WAITS[1])),
                (3, page(WAITS[2])),
                (4, notice)
            ]
        );
    }

    #[test]
    fn a_notice_that_ends_too_comes_back_slowly_and_is_told_once() {
        let (mut endings, start) = (Endings::default(), Instant::now());
        // Longer than MEMORY: it does not become a page again by itself.
        let next = after(&mut endings, start, 10, 200);
        for (count, next) in &next[4..] {
            let slow = Next {
                wait: Duration::from_secs(10),
                notice: true,
                tell: false,
            };
            assert_eq!((*count, *next), (4, slow));
        }
        assert!(endings.latest.len() < 4, "the list grows");
    }

    #[test]
    fn the_page_that_was_opened_from_the_notice_and_ends_is_told_and_replaced_at_once() {
        let (mut endings, start) = (Endings::default(), Instant::now());
        after(&mut endings, start, 10, 5);
        // "Open the page again", and another ending some minutes later.
        let (count, next) = endings.add(start + Duration::from_secs(300), View::Page);
        let at_once = Next {
            wait: WAITS[0],
            notice: true,
            tell: true,
        };
        assert_eq!((count, next), (4, at_once));
    }

    #[test]
    fn the_window_shows_the_notice_until_another_page_is_there() {
        // The page that is loaded at the start, and each one loaded again.
        assert_eq!(View::Page.committed(), View::Page);
        // The notice comes, and its button opens the page.
        let notice = View::NoticeToCome.committed();
        assert_eq!(notice, View::Notice);
        assert_eq!(notice.committed(), View::Page);
        // One that ends before it is there is a notice that ended.
        let (mut endings, start) = (Endings::default(), Instant::now());
        after(&mut endings, start, 1, 4);
        assert!(!endings.add(start, View::NoticeToCome).1.tell);
    }

    #[test]
    fn a_step_that_panics_does_not_stop_the_next_one() {
        let done = Cell::new(false);
        guarded(|| {
            guarded(|| panic!("a step of the test that fails on purpose"));
            done.set(true);
        });
        assert!(done.get());
    }

    #[test]
    fn after_a_quiet_time_it_begins_anew() {
        let (mut endings, start) = (Endings::default(), Instant::now());
        after(&mut endings, start, 1, 6);
        let later = start + MEMORY + Duration::from_secs(5);
        let next = after(&mut endings, later, 1, 4);
        assert_eq!(next[0].1.wait, WAITS[0]);
        assert!(!next[2].1.notice);
        assert!(next[3].1.notice && next[3].1.tell);
    }

    /// What each tick says, one every ASK_EVERY, of a page that answers after `slow` of them.
    fn ticks(silence: &mut Silence, slow: u32, times: u32) -> Vec<Step> {
        let mut since = 0;
        (0..times)
            .map(|_| {
                let step = silence.tick();
                since = if matches!(step, Step::Ask(_)) {
                    0
                } else {
                    since + 1
                };
                if since >= slow {
                    silence.answered(silence.question);
                }
                step
            })
            .collect()
    }

    fn ends(steps: &[Step]) -> Vec<usize> {
        (0..steps.len())
            .filter(|n| steps[*n] == Step::End)
            .collect()
    }

    #[test]
    fn a_page_that_answers_is_asked_again_and_never_ended() {
        let steps = ticks(&mut Silence::default(), 0, 1000);
        assert!(steps.iter().all(|step| matches!(step, Step::Ask(_))));
        // One that needs nearly all of the time for each answer, on a very slow computer.
        let steps = ticks(&mut Silence::default(), MOST_UNANSWERED - 1, 1000);
        assert!(ends(&steps).is_empty());
    }

    #[test]
    fn a_page_that_stands_still_is_ended_once_and_the_next_one_gets_the_whole_time() {
        let steps = ticks(&mut Silence::default(), u32::MAX, 2 * (MOST_UNANSWERED + 1));
        let first = MOST_UNANSWERED as usize;
        assert_eq!(ends(&steps), [first, 2 * first + 1]);
        assert_eq!(ASK_EVERY * MOST_UNANSWERED, Duration::from_secs(60));
    }

    #[test]
    fn a_new_page_gets_the_whole_time_whatever_the_one_before_was_asked() {
        // The page ends just before its time is over, and WebKit never answers for it.
        let mut silence = Silence::default();
        assert!(ends(&ticks(&mut silence, u32::MAX, MOST_UNANSWERED)).is_empty());
        let old = silence.question;
        silence.start_anew();
        // Or it does so late, and the new page stands still.
        assert_eq!(silence.tick(), Step::Ask(old + 1));
        for _ in 1..MOST_UNANSWERED {
            assert_eq!(silence.tick(), Step::Wait);
            assert_eq!(silence.answered(old), None);
        }
        assert_eq!(silence.tick(), Step::End);
    }

    #[test]
    fn a_late_answer_tells_how_long_it_took() {
        let mut silence = Silence::default();
        silence.tick();
        assert_eq!(silence.answered(1), None);
        ticks(&mut silence, u32::MAX, 4);
        assert_eq!(silence.answered(2), Some(3 * ASK_EVERY));
        assert_eq!(silence.answered(2), None, "the same answer again");
    }

    #[test]
    fn the_notice_leads_back_to_the_same_page() {
        let notice = notice("tauri://localhost/session/contest?a=1&b=\"2");
        assert!(notice.contains(r#"href="tauri://localhost/session/contest?a=1&amp;b=&quot;2""#));
    }
}
