//! Looks at the windows in front of the exam and behind it, and at the programs they
//! belong to.
//!
//! Only what macOS tells every app is used: owner, level, place and transparency
//! of a window, and the signature of a running program. Nothing here needs or asks
//! for the Screen Recording permission. The sharing state of a window is not read:
//! without that permission it is zero for every other program. An app is asked about
//! its windows only when macOS lists some that are not on the screen, with the
//! Accessibility permission the exam needs anyway, and never for a title. The rules
//! are in `overlay_rules` and `program_watch`.

use super::kiosk_window::{exam_window_number, guarded};
use super::overlay_rules::{
    claims_apple, has_apple_id, is_system_path, listed, Area, Elsewhere, Program, Signer, Window,
    Windows,
};
use crate::program_watch::list::System;
use crate::program_watch::{ask_to_close, Check, Look, Place, Reason, Sighting};
use core_rs::exam::OpenProgram;
use objc2::rc::autoreleasepool;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{c_void, CStr};
use std::time::{Duration, Instant};

#[repr(C)]
#[derive(Default)]
struct CGRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    static kCGWindowNumber: *const c_void;
    static kCGWindowLayer: *const c_void;
    static kCGWindowAlpha: *const c_void;
    static kCGWindowBounds: *const c_void;
    static kCGWindowIsOnscreen: *const c_void;
    fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, rect: *mut CGRect) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    fn CFNumberCreate(
        allocator: *const c_void,
        number_type: i64,
        value: *const c_void,
    ) -> *mut c_void;
    fn CFDictionaryCreate(
        allocator: *const c_void,
        keys: *const *const c_void,
        values: *const *const c_void,
        count: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> *mut c_void;
}

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecGuestAttributePid: *const c_void;
    static kSecCodeInfoTeamIdentifier: *const c_void;
    fn SecCodeCopyGuestWithAttributes(
        host: *mut c_void,
        attributes: *const c_void,
        flags: u32,
        guest: *mut *mut c_void,
    ) -> i32;
    fn SecCodeCheckValidity(code: *mut c_void, flags: u32, requirement: *mut c_void) -> i32;
    fn SecCodeCopySigningInformation(
        code: *mut c_void,
        flags: u32,
        information: *mut *mut c_void,
    ) -> i32;
    fn SecRequirementCreateWithString(
        text: *const c_void,
        flags: u32,
        requirement: *mut *mut c_void,
    ) -> i32;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *mut c_void;
    fn AXUIElementSetMessagingTimeout(element: *mut c_void, seconds: f32) -> i32;
    fn AXUIElementCopyAttributeValue(
        element: *mut c_void,
        attribute: *const c_void,
        value: *mut *mut c_void,
    ) -> i32;
}

const K_AX_ERROR_API_DISABLED: i32 = -25211;
const K_AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const K_AX_ERROR_NO_VALUE: i32 = -25212;

const K_CF_NUMBER_SINT32_TYPE: i64 = 3;
const K_CF_NUMBER_SINT64_TYPE: i64 = 4;
const K_CF_NUMBER_FLOAT64_TYPE: i64 = 6;
const ERR_SEC_CS_UNSIGNED: i32 = -67062;
const ERR_SEC_CS_SIGNATURE_FAILED: i32 = -67061;
const ERR_SEC_CS_INFO_PLIST_FAILED: i32 = -67030;
const ERR_SEC_CS_REQ_FAILED: i32 = -67050;
const K_SEC_CS_SIGNING_INFORMATION: u32 = 1 << 1;

/// Signed by Apple itself, or out of the App Store, which takes no app of somebody
/// else with an id of Apple. Xcode and Pages are signed the second way. No
/// fingerprint of a certificate: Apple changes those.
const APPLE_ITSELF: &CStr = c"anchor apple";
const FROM_THE_APP_STORE: &CStr =
    c"anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.9] exists";

/// A Core Foundation object that this code has to release.
struct Owned(*mut c_void);

impl Owned {
    fn new(object: *mut c_void) -> Option<Self> {
        (!object.is_null()).then_some(Self(object))
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: `new` takes only objects whose reference belongs to this code.
        unsafe { super::CFRelease(self.0) };
    }
}

/// The text of an NSString or CFString, which are the same object.
pub(super) unsafe fn text(string: *const c_void) -> Option<String> {
    if string.is_null() {
        return None;
    }
    let bytes: *const std::ffi::c_char = msg_send![string.cast::<AnyObject>(), UTF8String];
    (!bytes.is_null()).then(|| CStr::from_ptr(bytes).to_string_lossy().into_owned())
}

unsafe fn number<T: Default>(info: *mut c_void, key: *const c_void, kind: i64) -> Option<T> {
    let value = super::CFDictionaryGetValue(info, key);
    let mut number = T::default();
    (!value.is_null() && super::CFNumberGetValue(value, kind, (&mut number as *mut T).cast()))
        .then_some(number)
}

/// A window in the list of macOS.
struct Entry {
    number: i64,
    pid: i32,
    on_screen: bool,
    window: Window,
}

/// `None` if macOS gives no list. There is always one with something in it.
fn window_list(option: u32, relative_to: u32) -> Option<Vec<Entry>> {
    // SAFETY: the list and everything in it live until `list` is dropped, and every
    // value is read with the type Apple documents for its key.
    unsafe {
        let list = Owned::new(super::CGWindowListCopyWindowInfo(option, relative_to))?;
        let entries: Vec<Entry> = (0..super::CFArrayGetCount(list.0))
            .filter_map(|index| {
                let info = super::CFArrayGetValueAtIndex(list.0, index).cast_mut();
                let bounds = super::CFDictionaryGetValue(info, kCGWindowBounds);
                let mut place = CGRect::default();
                if bounds.is_null() || !CGRectMakeWithDictionaryRepresentation(bounds, &mut place) {
                    return None;
                }
                let on_screen = super::CFDictionaryGetValue(info, kCGWindowIsOnscreen);
                Some(Entry {
                    number: number(info, kCGWindowNumber, K_CF_NUMBER_SINT64_TYPE)?,
                    pid: number(info, super::kCGWindowOwnerPID, K_CF_NUMBER_SINT32_TYPE)?,
                    on_screen: !on_screen.is_null() && super::CFBooleanGetValue(on_screen),
                    window: Window {
                        layer: number(info, kCGWindowLayer, K_CF_NUMBER_SINT64_TYPE)?,
                        alpha: number(info, kCGWindowAlpha, K_CF_NUMBER_FLOAT64_TYPE)?,
                        area: Area {
                            x: place.x,
                            y: place.y,
                            width: place.width,
                            height: place.height,
                        },
                    },
                })
            })
            .collect();
        (!entries.is_empty()).then_some(entries)
    }
}

/// How much of the exam each program covers. `None` while the exam window is not on
/// the screen.
fn over_the_exam(exam: u32) -> Option<BTreeMap<i32, u8>> {
    // kCGWindowListOptionOnScreenAboveWindow | kCGWindowListOptionIncludingWindow
    const ABOVE_AND_ITSELF: u32 = (1 << 1) | (1 << 3);
    let list = window_list(ABOVE_AND_ITSELF, exam)?;
    let own = list.iter().find(|entry| entry.number == i64::from(exam))?;
    let mut over = BTreeMap::new();
    for entry in &list {
        if entry.pid != own.pid {
            if let Some(covers) = entry.window.covers(own.window.area) {
                let largest = over.entry(entry.pid).or_insert(covers);
                *largest = covers.max(*largest);
            }
        }
    }
    Some(over)
}

/// Why there is no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NoAnswer {
    /// macOS does not let this app ask anybody.
    NotAllowed,
    /// This one app hangs, or has just gone.
    Silent,
}

/// An app that hangs must not hold up the look. The limit belongs to one object only,
/// so it has to be set for the app and for each of its windows; without it macOS waits
/// for several seconds.
const ANSWER_WITHIN_SECONDS: f32 = 0.25;

/// An attribute of an app or a window.
unsafe fn attribute(element: &Owned, name: &CStr) -> Result<Option<Owned>, NoAnswer> {
    AXUIElementSetMessagingTimeout(element.0, ANSWER_WITHIN_SECONDS);
    let name = Owned::new(super::CFStringCreateWithCString(
        std::ptr::null(),
        name.as_ptr(),
        super::K_CF_STRING_ENCODING_UTF8,
    ))
    .ok_or(NoAnswer::Silent)?;
    let mut value = std::ptr::null_mut();
    match AXUIElementCopyAttributeValue(element.0, name.0, &mut value) {
        0 => Ok(Owned::new(value)),
        K_AX_ERROR_NO_VALUE | K_AX_ERROR_ATTRIBUTE_UNSUPPORTED => Ok(None),
        K_AX_ERROR_API_DISABLED => Err(NoAnswer::NotAllowed),
        _ => Err(NoAnswer::Silent),
    }
}

/// Asks an app about windows that are not on the screen: minimised, hidden or on
/// another desktop. Only whether there are any. No further question after `until`.
fn windows_elsewhere(pid: i32, until: Instant) -> Result<Elsewhere, NoAnswer> {
    // SAFETY: every object is checked for null and released once; a window in the
    // array is used only while the array lives.
    unsafe {
        let Some(app) = Owned::new(AXUIElementCreateApplication(pid)) else {
            return Err(NoAnswer::Silent);
        };
        let windows = attribute(&app, c"AXWindows")?;
        let count = windows
            .as_ref()
            .map_or(0, |list| super::CFArrayGetCount(list.0));
        if let (Some(list), true) = (&windows, count > 0) {
            // There are windows. Without an answer only where is not known.
            let minimised = (0..count).all(|index| {
                if Instant::now() >= until {
                    return false;
                }
                let window = super::CFArrayGetValueAtIndex(list.0, index).cast_mut();
                let window = std::mem::ManuallyDrop::new(Owned(window));
                attribute(&window, c"AXMinimized")
                    .is_ok_and(|value| value.is_some_and(|value| super::CFBooleanGetValue(value.0)))
            });
            return Ok(match minimised {
                true => Elsewhere::Minimised,
                false => Elsewhere::Somewhere,
            });
        }
        // The list has only the windows of this desktop; the main one can be on
        // another.
        Ok(match attribute(&app, c"AXMainWindow")? {
            Some(_) => Elsewhere::OtherDesktop,
            None => Elsewhere::Nothing,
        })
    }
}

unsafe fn meets(code: &Owned, rule: &CStr) -> Option<bool> {
    let rule = Owned::new(super::CFStringCreateWithCString(
        std::ptr::null(),
        rule.as_ptr(),
        super::K_CF_STRING_ENCODING_UTF8,
    ))?;
    let mut requirement = std::ptr::null_mut();
    if SecRequirementCreateWithString(rule.0, 0, &mut requirement) != 0 {
        return None;
    }
    let requirement = Owned::new(requirement)?;
    match SecCodeCheckValidity(code.0, 0, requirement.0) {
        0 => Some(true),
        ERR_SEC_CS_REQ_FAILED => Some(false),
        _ => None,
    }
}

/// Who signed the program that runs as `pid`, asked of the running program and not
/// of the file, which can be another one by now.
fn signer(pid: i32, bundle_id: Option<&str>) -> Signer {
    // SAFETY: every object is checked for null and released once.
    let answer = unsafe {
        (|| {
            let pid = Owned::new(CFNumberCreate(
                std::ptr::null(),
                K_CF_NUMBER_SINT32_TYPE,
                (&pid as *const i32).cast(),
            ))?;
            let attributes = Owned::new(CFDictionaryCreate(
                std::ptr::null(),
                &kSecGuestAttributePid,
                &pid.0.cast_const(),
                1,
                std::ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
                std::ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
            ))?;
            let mut code = std::ptr::null_mut();
            if SecCodeCopyGuestWithAttributes(std::ptr::null_mut(), attributes.0, 0, &mut code) != 0
            {
                return None;
            }
            let code = Owned::new(code)?;
            match SecCodeCheckValidity(code.0, 0, std::ptr::null_mut()) {
                0 => {}
                ERR_SEC_CS_UNSIGNED => return Some(Signer::Nobody),
                ERR_SEC_CS_SIGNATURE_FAILED | ERR_SEC_CS_INFO_PLIST_FAILED => {
                    return Some(Signer::Broken)
                }
                _ => return None,
            }
            if meets(&code, APPLE_ITSELF)? {
                return Some(Signer::Apple);
            }
            let from_store = meets(&code, FROM_THE_APP_STORE)?;
            let mut information = std::ptr::null_mut();
            if SecCodeCopySigningInformation(code.0, K_SEC_CS_SIGNING_INFORMATION, &mut information)
                != 0
            {
                return None;
            }
            let information = Owned::new(information)?;
            let team = text(super::CFDictionaryGetValue(
                information.0,
                kSecCodeInfoTeamIdentifier,
            ));
            Some(match team {
                _ if from_store && has_apple_id(bundle_id) => Signer::Apple,
                Some(team) if !team.is_empty() => Signer::Team(team),
                _ => Signer::Nobody,
            })
        })()
    };
    answer.unwrap_or(Signer::Unclear)
}

/// What macOS shows for a running app: its bundle id and its name. A program
/// without a bundle has neither.
fn shown_as(app: *mut AnyObject) -> (Option<String>, Option<String>) {
    guarded(|| unsafe {
        if app.is_null() {
            return (None, None);
        }
        let id: *mut AnyObject = msg_send![app, bundleIdentifier];
        let name: *mut AnyObject = msg_send![app, localizedName];
        (text(id.cast()), text(name.cast()))
    })
    .unwrap_or_default()
}

/// Where a running app was started from.
fn path_shown(app: *mut AnyObject) -> Option<String> {
    guarded(|| unsafe {
        if app.is_null() {
            return None;
        }
        let place: *mut AnyObject = msg_send![app, executableURL];
        if place.is_null() {
            return None;
        }
        let path: *mut AnyObject = msg_send![place, path];
        text(path.cast())
    })
    .flatten()
}

pub(super) fn app_of(pid: i32) -> *mut AnyObject {
    guarded(|| unsafe {
        let app: *mut AnyObject = msg_send![
            class!(NSRunningApplication),
            runningApplicationWithProcessIdentifier: pid
        ];
        app as usize
    })
    .unwrap_or_default() as *mut AnyObject
}

/// The app that gets the keys.
pub(super) fn active_app() -> Option<i32> {
    guarded(|| unsafe {
        let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let app: *mut AnyObject = msg_send![workspace, frontmostApplication];
        (!app.is_null()).then(|| msg_send![app, processIdentifier])
    })
    .flatten()
}

/// An app with a bundle that runs in this session, also without a Dock icon.
struct RunningApp {
    pid: i32,
    path: String,
    bundle_id: Option<String>,
    shown_name: Option<String>,
}

fn running_apps() -> Vec<RunningApp> {
    autoreleasepool(|_| {
        guarded(|| unsafe {
            let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
            let apps: *mut AnyObject = msg_send![workspace, runningApplications];
            let count: usize = msg_send![apps, count];
            (0..count)
                .filter_map(|index| {
                    let app: *mut AnyObject = msg_send![apps, objectAtIndex: index];
                    let pid: i32 = msg_send![app, processIdentifier];
                    let (bundle_id, shown_name) = shown_as(app);
                    Some(RunningApp {
                        pid,
                        path: path_of(pid).or_else(|| path_shown(app))?,
                        bundle_id,
                        shown_name,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
    })
}

pub(super) fn path_of(pid: i32) -> Option<String> {
    let path = super::program_of(pid.try_into().ok()?)?;
    Some(path.to_string_lossy().into_owned())
}

impl RunningApp {
    fn file(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or_default()
    }

    fn claims_apple(&self) -> bool {
        !is_system_path(&self.path)
            && claims_apple(self.bundle_id.as_deref(), self.shown_name.as_deref())
    }
}

/// The running tools that have to be closed before an exam, as the candidate is told.
/// A renamed file does not hide them.
pub(super) fn tools_to_close() -> Vec<String> {
    let mut names: Vec<String> = running_apps()
        .iter()
        .filter_map(|app| {
            let tool = listed(app.file(), app.bundle_id.as_deref(), app.claims_apple())?;
            tool.has_to_be_closed()
                .then(|| tool.name_to_close(System::Mac, app.file()))
        })
        .collect();
    names.sort_unstable();
    names.dedup();
    names
}

/// The programs with a window that the candidate is asked to save and close, without
/// those that `is_blocked` by the name of their file and are asked for already.
/// `None` if macOS gave no answer.
pub(super) fn open_before_the_exam(is_blocked: fn(&str) -> bool) -> Option<Vec<OpenProgram>> {
    autoreleasepool(|_| {
        let windows = window_list(ALL_WINDOWS, 0)?;
        let mut apps = running_apps();
        if apps.is_empty() {
            return None;
        }
        apps.retain(|app| !is_blocked(app.file()));
        // The signature changes nothing here and takes time.
        let mut scanner = Scanner {
            unsigned: true,
            ..Scanner::default()
        };
        let (found, _) = scanner.sightings(&windows, &BTreeMap::new(), apps);
        Some(ask_to_close(found))
    })
}

/// Asks a program to quit, as its own menu does: it can still ask about unsaved work,
/// and it may refuse. Whether it was asked.
pub(super) fn ask_to_quit(key: &str) -> bool {
    autoreleasepool(|_| {
        running_apps()
            .iter()
            .filter(|app| {
                listed(app.file(), app.bundle_id.as_deref(), false)
                    .is_some_and(|program| program.confirmed && program.key == key)
            })
            .filter(|app| {
                let app = app_of(app.pid);
                guarded(|| unsafe { !app.is_null() && msg_send![app, terminate] })
                    .unwrap_or_default()
            })
            .count()
            > 0
    })
}

/// kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements
const ALL_WINDOWS: u32 = 1 << 4;
/// Apps that do not answer may not take more of one look than this.
const ASKING_ENDS_AFTER: Duration = Duration::from_millis(1_000);

#[derive(Default)]
pub(super) struct Scanner {
    /// Signatures already checked, by process and program file: a process id can be
    /// used again, and then belongs to another file.
    signers: HashMap<(i32, String), Signer>,
    unsigned: bool,
    /// Those that did not answer the last time. They are asked after the others, so
    /// that the time for one look does not end with them.
    silent: HashSet<i32>,
}

impl Scanner {
    /// Look once during the exam.
    pub fn look(&mut self) -> Look {
        autoreleasepool(|_| {
            let mut look = Look::default();
            let over = exam_window_number().and_then(over_the_exam);
            if over.is_none() {
                look.failed.push((Check::WindowsAbove, Reason::Unknown));
            }
            let (windows, apps) = (window_list(ALL_WINDOWS, 0), running_apps());
            let Some(windows) = windows.filter(|_| !apps.is_empty()) else {
                look.failed
                    .push((Check::Programs, Reason::StoppedAnswering));
                return look;
            };
            let (found, allowed) = self.sightings(&windows, &over.unwrap_or_default(), apps);
            look.found = found;
            if !allowed {
                look.failed
                    .push((Check::Programs, Reason::PermissionMissing));
            }
            look
        })
    }

    /// The programs of interest, and whether macOS let this app ask them about their
    /// windows. One that does not answer says so in its own sighting.
    fn sightings(
        &mut self,
        windows: &[Entry],
        over_exam: &BTreeMap<i32, u8>,
        apps: Vec<RunningApp>,
    ) -> (Vec<Sighting>, bool) {
        let own = std::process::id() as i32;
        // The exam may have the keys back by now, but staff want to know who took them.
        let active = active_app()
            .filter(|pid| *pid != own)
            .or_else(super::front::just_taken_by);
        let until = Instant::now() + ASKING_ENDS_AFTER;
        let (mut allowed, mut unclear) = (true, false);
        let silent = std::mem::take(&mut self.silent);
        let mut found = Vec::new();
        let mut programs: BTreeMap<i32, Option<RunningApp>> =
            over_exam.keys().map(|pid| (*pid, None)).collect();
        programs.extend(apps.into_iter().map(|app| (app.pid, Some(app))));
        programs.remove(&own);
        let mut programs: Vec<_> = programs.into_iter().collect();
        programs.sort_by_key(|(pid, _)| silent.contains(pid));
        for (pid, app) in programs {
            let over_exam = over_exam.get(&pid).copied();
            let program = app.as_ref().and_then(|app| {
                let odd = over_exam.is_some() || app.claims_apple();
                listed(app.file(), app.bundle_id.as_deref(), odd)
            });
            let unseen = program.is_some_and(|program| program.category.works_unseen());
            let windows = || windows.iter().filter(|entry| entry.pid == pid);
            let on_screen = windows().any(|one| one.on_screen && one.window.is_real(unseen));
            let mut state = Windows {
                over_exam,
                active: active == Some(pid),
                on_screen,
                elsewhere: Elsewhere::Nothing,
            };
            let not_on_screen = || windows().any(|one| !one.on_screen && one.window.is_real(false));
            if program.is_some() && over_exam.is_none() && !on_screen && not_on_screen() {
                let answer = match allowed && Instant::now() < until {
                    true => windows_elsewhere(pid, until),
                    false => Err(NoAnswer::Silent),
                };
                state.elsewhere = answer.unwrap_or(Elsewhere::CannotTell);
                if answer.is_err() {
                    self.silent.insert(pid);
                    // The others are looked for without a window as well.
                    unclear |= !unseen;
                    allowed &= unseen || answer != Err(NoAnswer::NotAllowed);
                }
            }
            let of_interest = match state.place() {
                Place::Background if state.elsewhere == Elsewhere::CannotTell => true,
                Place::Background => unseen,
                Place::Front | Place::OnTop => true,
                _ => program.is_some() || app.as_ref().is_some_and(RunningApp::claims_apple),
            };
            if of_interest {
                let program = self.identify(pid, app);
                found.extend(program.and_then(|program| program.sighting(&state)));
            }
        }
        // Without the permission some macOS versions only say that nobody answered.
        allowed &= !unclear || super::check_accessibility_permission();
        (found, allowed)
    }

    fn identify(&mut self, pid: i32, app: Option<RunningApp>) -> Option<Program> {
        let (path, bundle_id, shown_name) = match app {
            Some(app) => (app.path, app.bundle_id, app.shown_name),
            None => {
                let app = app_of(pid);
                // The kernel has no path once the file of a program is deleted.
                let path = path_of(pid).or_else(|| path_shown(app))?;
                let (bundle_id, shown_name) = shown_as(app);
                (path, bundle_id, shown_name)
            }
        };
        // Most windows in front are macOS's own; its folders need no signature check.
        let signer = match is_system_path(&path) {
            true => Signer::Apple,
            false if self.unsigned => Signer::Unclear,
            false => self.signer(pid, &path, bundle_id.as_deref()),
        };
        Some(Program {
            path,
            bundle_id,
            shown_name,
            signer,
        })
    }

    fn signer(&mut self, pid: i32, path: &str, bundle_id: Option<&str>) -> Signer {
        let key = (pid, path.to_string());
        if let Some(signer) = self.signers.get(&key) {
            return signer.clone();
        }
        let signer = signer(pid, bundle_id);
        // Without a clear answer it is asked again at the next look.
        if signer != Signer::Unclear {
            self.signers.insert(key, signer.clone());
        }
        signer
    }
}
