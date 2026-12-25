//! The windows on this computer as Windows lists them, from the top down. Only
//! numbers and styles are read: never a title, and nothing of what is inside.

use super::overlay_rules::{
    covered_percent, is_store_app_asleep, looks_like_input_method, place, Area, Facts, Window,
    STORE_CONTENT, STORE_FRAME,
};
use super::program_identity::path_of;
use super::program_scan::WEBVIEW;
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWINDOWATTRIBUTE, DWM_CLOAKED_SHELL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GetAncestor, GetClassNameW, GetForegroundWindow, GetWindow,
    GetWindowDisplayAffinity, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, GA_ROOT, GA_ROOTOWNER, GWL_EXSTYLE, GW_OWNER, WS_EX_APPWINDOW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
};

/// The windows of other programs. None when Windows did not list them, or not
/// the exam among them. Before the exam there is none to compare with.
pub(super) fn look(exam: Option<isize>) -> Option<Vec<Window>> {
    let all = all_windows()?;
    let place_of = |exam: isize| {
        let exam = HWND(exam as *mut _);
        let index = all.iter().position(|window| *window == exam)?;
        Some((exam, index, area_of(exam)?))
    };
    let exam = match exam {
        Some(exam) => Some(place_of(exam)?),
        None => None,
    };
    let front = unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) };
    let own = std::process::id();
    let mut found = Vec::new();
    for (index, &window) in all.iter().enumerate() {
        // Popups of the webview belong to the exam, whichever process drew them.
        if !unsafe { IsWindowVisible(window) }.as_bool()
            || exam.is_some_and(|(exam, ..)| window == exam || is_ours(window, exam))
        {
            continue;
        }
        let pid = program_of(window);
        let Some(area) = area_of(window).filter(|_| pid != 0 && pid != own) else {
            continue;
        };
        let cloaked = cloaked(window);
        let class = class_of(window);
        let inside = process_inside(window, &class);
        let covers = exam.and_then(|(_, _, exam)| covered_percent(exam, area));
        let Some(place) = place(Facts {
            has_keyboard: window == front,
            above: exam.is_some_and(|(_, exam, _)| index < exam),
            minimised: unsafe { IsIconic(window) }.as_bool(),
            kept_back_by_shell: cloaked & DWM_CLOAKED_SHELL != 0,
            kept_back_by_itself: cloaked != 0,
            asleep: is_store_app_asleep(&class, inside.is_some()),
            tiny: area.is_tiny(),
            covers,
        }) else {
            continue;
        };
        let style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
        let has = |flag: u32| style & flag != 0;
        found.push(Window {
            id: window.0 as isize,
            pid: inside.unwrap_or(pid),
            place,
            covers,
            ordinary: is_in_task_bar(window, style),
            hides: affinity(window).map(|affinity| affinity != 0),
            // Windows passes clicks through only when both are set.
            click_through: has(WS_EX_TRANSPARENT.0) && has(WS_EX_LAYERED.0),
            input_method: looks_like_input_method(&class),
            task_bar: ["Shell_TrayWnd", "Shell_SecondaryTrayWnd"].contains(&class.as_str()),
        });
    }
    Some(found)
}

/// Also when it is another window of the exam itself.
pub fn exam_has_keyboard(exam: isize) -> bool {
    let front = unsafe { GetForegroundWindow() };
    let exam = HWND(exam as *mut _);
    front == exam || is_ours(front, exam)
}

/// How much of the exam a window covers.
pub(super) fn covers(exam: isize, window: HWND) -> Option<u8> {
    covered_percent(area_of(HWND(exam as *mut _))?, area_of(window)?)
}

pub(super) fn is_ordinary(window: HWND) -> bool {
    let style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
    is_in_task_bar(window, style)
}

/// The start menu, the search and the notifications are such windows of their own.
/// An app from the Store has a frame around it.
pub(super) fn is_store_content(window: HWND) -> bool {
    class_of(window) == STORE_CONTENT
}

pub(super) fn is_topmost(window: isize) -> bool {
    let style = unsafe { GetWindowLongPtrW(HWND(window as *mut _), GWL_EXSTYLE) } as u32;
    style & WS_EX_TOPMOST.0 != 0
}

pub(super) fn all_windows() -> Option<Vec<HWND>> {
    unsafe extern "system" fn add(window: HWND, list: LPARAM) -> BOOL {
        let added = std::panic::catch_unwind(|| {
            let list = unsafe { &mut *(list.0 as *mut Vec<HWND>) };
            list.push(window);
        });
        added.is_ok().into()
    }
    let mut list: Vec<HWND> = Vec::with_capacity(512);
    unsafe { EnumWindows(Some(add), LPARAM(&raw mut list as isize)) }.ok()?;
    Some(list)
}

fn is_ours(window: HWND, exam: HWND) -> bool {
    unsafe { GetAncestor(window, GA_ROOTOWNER) == exam }
}

fn process_of(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    pid
}

/// The program a window belongs to. A webview draws the menus of its program from a
/// process of its own; their owner is the window of the program.
fn program_of(window: HWND) -> u32 {
    let pid = process_of(window);
    let owner = process_of(unsafe { GetAncestor(window, GA_ROOTOWNER) });
    let of_webview = || {
        path_of(pid).is_some_and(|path| {
            path.file_name()
                .is_some_and(|file| file.eq_ignore_ascii_case(WEBVIEW))
        })
    };
    match owner != 0 && owner != pid && of_webview() {
        true => owner,
        false => pid,
    }
}

fn is_in_task_bar(window: HWND, style: u32) -> bool {
    if style & WS_EX_APPWINDOW.0 != 0 {
        return true;
    }
    let owned = unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.0.is_null());
    style & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) == 0 && !owned
}

/// Apps from the Store live in a frame that belongs to Windows.
fn process_inside(window: HWND, class: &str) -> Option<u32> {
    if class != STORE_FRAME {
        return None;
    }
    let inside = windows::core::HSTRING::from(STORE_CONTENT);
    let app = unsafe { FindWindowExW(Some(window), None, &inside, None) }.ok()?;
    Some(process_of(app)).filter(|pid| *pid != 0)
}

fn class_of(window: HWND) -> String {
    let mut name = [0u16; 256];
    let length = unsafe { GetClassNameW(window, &mut name) } as usize;
    String::from_utf16_lossy(&name[..length.min(name.len())])
}

fn area_of(window: HWND) -> Option<Area> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(window, &mut rect) }.ok()?;
    Some(Area {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    })
}

/// 0 for a window that is drawn, also when Windows does not say.
fn cloaked(window: HWND) -> u32 {
    let mut value = 0u32;
    let attribute = DWMWINDOWATTRIBUTE(DWMWA_CLOAKED.0);
    let answer = unsafe {
        DwmGetWindowAttribute(
            window,
            attribute,
            (&raw mut value).cast(),
            size_of::<u32>() as u32,
        )
    };
    if answer.is_ok() {
        value
    } else {
        0
    }
}

/// Whether and how a window is left out of pictures of the screen. None when
/// Windows does not say.
fn affinity(window: HWND) -> Option<u32> {
    let mut value = 0;
    unsafe { GetWindowDisplayAffinity(window, &mut value) }.ok()?;
    Some(value)
}
