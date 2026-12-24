//! What macOS should do differently for this app alone, from its start to its
//! end. Nothing here is saved, so nothing has to be put back.

use super::kiosk_window::guarded;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use std::sync::Once;

// `class!` aborts for a class that is not there.
#[link(name = "WebKit", kind = "framework")]
extern "C" {}

/// `NSActivityUserInitiatedAllowingIdleSystemSleep`: no App Nap, while the Mac
/// may still go to sleep. During an exam `caffeinate` holds that off as well,
/// but it says nothing about App Nap.
const USER_INITIATED: u64 = 0x00EF_FFFF;

/// Call early, on the main thread, before any window exists.
pub fn prepare_app() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        guarded(repeat_held_keys);
        guarded(keep_awake);
        if guarded(web_engine).flatten().is_some_and(engine_too_old) {
            // Only told: the window opens as before.
            std::thread::spawn(|| {
                super::show_startup_message(
                    "This Mac needs an update",
                    "AMS Access needs macOS 12.3 or later. On this version its window can stay empty or look broken.\n\nOpen Software Update in the settings of your Mac, install the newest version it offers, then open AMS Access again.",
                );
            });
        }
    });
}

/// The version of the WebKit this app has loaded, such as "17613.1.17.1.6". Asked
/// of the engine itself, not derived from the macOS version: whether a newer
/// Safari brings its engine to other apps is written down nowhere.
fn web_engine() -> Option<String> {
    unsafe {
        let key: Retained<AnyObject> =
            msg_send![class!(NSString), stringWithUTF8String: c"CFBundleVersion".as_ptr()];
        let bundle: Option<Retained<AnyObject>> =
            msg_send![class!(NSBundle), bundleForClass: class!(WKWebView)];
        let version: Option<Retained<AnyObject>> =
            msg_send![&*bundle?, objectForInfoDictionaryKey: &*key];
        let version = version?;
        let is_text: bool = msg_send![&*version, isKindOfClass: class!(NSString)];
        if !is_text {
            return None;
        }
        let text: *const std::ffi::c_char = msg_send![&*version, UTF8String];
        (!text.is_null()).then(|| {
            std::ffi::CStr::from_ptr(text)
                .to_string_lossy()
                .into_owned()
        })
    }
}

/// The digits before the last three name the macOS it was built for. 613 is Safari
/// 15.4, the first with everything the pages need. Unknown is not too old.
fn engine_too_old(version: String) -> bool {
    version
        .split('.')
        .next()
        .and_then(|build| build.parse::<u32>().ok())
        .is_some_and(|build| build >= 1000 && build % 1000 < 613)
}

/// A key held down repeats, as an editor needs it. Otherwise macOS offers
/// accents for a letter and types it once. This is the app's own fallback value:
/// it is not written to disk, and a choice the candidate has saved wins.
fn repeat_held_keys() {
    unsafe {
        let key: Retained<AnyObject> =
            msg_send![class!(NSString), stringWithUTF8String: c"ApplePressAndHoldEnabled".as_ptr()];
        let no: Retained<AnyObject> = msg_send![class!(NSNumber), numberWithBool: false];
        let values: Retained<AnyObject> =
            msg_send![class!(NSDictionary), dictionaryWithObject: &*no, forKey: &*key];
        let defaults: Retained<AnyObject> = msg_send![class!(NSUserDefaults), standardUserDefaults];
        let _: () = msg_send![&*defaults, registerDefaults: &*values];
    }
}

/// macOS slows an app nobody can see, and the timers of the setup and of the
/// exam with it. The activity ends with the process.
fn keep_awake() {
    unsafe {
        let reason: Retained<AnyObject> =
            msg_send![class!(NSString), stringWithUTF8String: c"Exam setup and exam".as_ptr()];
        let info: Retained<AnyObject> = msg_send![class!(NSProcessInfo), processInfo];
        let activity: Retained<AnyObject> =
            msg_send![&*info, beginActivityWithOptions: USER_INITIATED, reason: &*reason];
        // It ends when it is freed.
        std::mem::forget(activity);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_engine_without_what_the_pages_need_is_too_old() {
        for old in ["17612.1.29.41.4", "17612.4.9.1.8", "16611.3.10.1.6"] {
            assert!(engine_too_old(old.into()), "{old}");
        }
        for fine in [
            "17613.1.17.1.6",
            "17616.1.27.211.1",
            "18614.1.25",
            "21622.1.22",
            "",
            "x",
        ] {
            assert!(!engine_too_old(fine.into()), "{fine}");
        }
    }

    #[test]
    fn this_mac_names_its_engine_and_takes_the_settings() {
        assert!(web_engine().is_some_and(|version| version.contains('.')));
        repeat_held_keys();
        let repeats = unsafe {
            let key: Retained<AnyObject> = msg_send![class!(NSString), stringWithUTF8String: c"ApplePressAndHoldEnabled".as_ptr()];
            let defaults: Retained<AnyObject> =
                msg_send![class!(NSUserDefaults), standardUserDefaults];
            let held: bool = msg_send![&*defaults, boolForKey: &*key];
            !held
        };
        assert!(repeats);
        keep_awake();
    }
}
