//! What happens when the page ends by itself.
//!
//! WebKit runs the page in a process of its own. When that process ends (a fault in
//! the web engine or in a library under it, or a computer without memory), the window
//! keeps the last picture, full screen and locked, and nothing in it answers any more.
//! The lockdown belongs to this process and goes on, so the page is loaded again where
//! it was: the exam then finds its session and the code that was kept on this computer.
use std::time::{Duration, Instant};

use gtk::glib;
use webkit2gtk::{
    BackForwardListExt, BackForwardListItemExt, WebProcessTerminationReason, WebViewExt,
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

/// The latest endings, as many as decide what follows the next one.
#[derive(Default)]
struct Endings {
    latest: Vec<Instant>,
    /// The last one led to the notice.
    noticed: bool,
}

impl Endings {
    /// Counts one more. Returns how many there were lately, and what follows.
    fn add(&mut self, now: Instant) -> (usize, Next) {
        self.latest
            .retain(|then| now.duration_since(*then) < MEMORY);
        self.latest.push(now);
        let count = self.latest.len();
        let notice = count > WAITS.len();
        if notice {
            self.latest.remove(0);
        }
        let again = notice && self.noticed;
        self.noticed = notice;
        let wait = if again {
            WAITS[WAITS.len() - 1]
        } else if notice {
            // It replaces a dead picture, so the first one comes at once.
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

/// `ended` hears of each ending that is news: its reason, how many there were lately,
/// and whether the page is loaded again by itself.
pub(crate) fn load_again_when_the_page_ends(
    webview: &webkit2gtk::WebView,
    ended: impl Fn(&'static str, usize, bool) + 'static,
) {
    let endings = std::cell::RefCell::new(Endings::default());
    webview.connect_web_process_terminated(move |webview, reason| {
        let (count, next) = endings.borrow_mut().add(Instant::now());
        let reason = reason_name(reason);
        eprintln!("AMS Access: the process of the page ended ({reason}), {count} lately: {next:?}");
        if next.tell {
            ended(reason, count, !next.notice);
        }
        let webview = glib::object::ObjectExt::downgrade(webview);
        glib::timeout_add_local_once(next.wait, move || {
            let Some(webview) = webview.upgrade() else {
                return;
            };
            match address(&webview) {
                Some(address) if next.notice => {
                    // With the address as its base, or the app's own rule about where
                    // the window may go refuses it.
                    webview.load_alternate_html(&notice(&address), &address, Some(&address));
                }
                _ => webview.reload(),
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What follows each ending, one every `every` seconds.
    fn after(endings: &mut Endings, start: Instant, every: u64, times: u64) -> Vec<(usize, Next)> {
        (0..times)
            .map(|n| endings.add(start + Duration::from_secs(n * every)))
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
        // "Open the page again", and another ending some minutes later.
        let (_, next) = endings.add(start + Duration::from_secs(1990 + 300));
        assert!(next.notice);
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

    #[test]
    fn the_notice_leads_back_to_the_same_page() {
        let notice = notice("tauri://localhost/session/contest?a=1&b=\"2");
        assert!(notice.contains(r#"href="tauri://localhost/session/contest?a=1&amp;b=&quot;2""#));
    }
}
