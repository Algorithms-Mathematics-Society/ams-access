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

#[derive(Default)]
struct Endings(Vec<Instant>);

impl Endings {
    /// Counts one more, and says how long to wait before the page is loaded again.
    /// `None`: it ended too often lately.
    fn wait(&mut self, now: Instant) -> Option<Duration> {
        self.0.retain(|then| now.duration_since(*then) < MEMORY);
        self.0.push(now);
        WAITS.get(self.0.len() - 1).copied()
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

/// `ended` hears of each ending: its reason, how many there were lately, and whether
/// the page is loaded again by itself.
pub(crate) fn load_again_when_the_page_ends(
    webview: &webkit2gtk::WebView,
    ended: impl Fn(&'static str, usize, bool) + 'static,
) {
    let endings = std::cell::RefCell::new(Endings::default());
    webview.connect_web_process_terminated(move |webview, reason| {
        let (wait, count) = {
            let mut endings = endings.borrow_mut();
            (endings.wait(Instant::now()), endings.0.len())
        };
        let reason = reason_name(reason);
        eprintln!("AMS Access: the process of the page ended ({reason}), {count} lately; loading it again: {wait:?}");
        ended(reason, count, wait.is_some());
        let webview = glib::object::ObjectExt::downgrade(webview);
        glib::timeout_add_local_once(wait.unwrap_or(WAITS[0]), move || {
            let Some(webview) = webview.upgrade() else {
                return;
            };
            match address(&webview) {
                Some(address) if wait.is_none() => {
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

    #[test]
    fn a_page_that_ends_again_and_again_is_loaded_three_times_and_then_no_more() {
        let (mut endings, start) = (Endings::default(), Instant::now());
        let waits: Vec<_> = (0..5)
            .map(|n| endings.wait(start + Duration::from_secs(n * 20)))
            .collect();
        assert_eq!(waits[..3], WAITS.map(Some));
        assert_eq!(waits[3..], [None, None]);
    }

    #[test]
    fn an_ending_long_ago_does_not_count() {
        let (mut endings, start) = (Endings::default(), Instant::now());
        endings.wait(start);
        assert_eq!(endings.wait(start + MEMORY), Some(WAITS[0]));
        assert_eq!(endings.0.len(), 1);
    }

    #[test]
    fn the_notice_leads_back_to_the_same_page() {
        let notice = notice("tauri://localhost/session/contest?a=1&b=\"2");
        assert!(notice.contains(r#"href="tauri://localhost/session/contest?a=1&amp;b=&quot;2""#));
    }
}
