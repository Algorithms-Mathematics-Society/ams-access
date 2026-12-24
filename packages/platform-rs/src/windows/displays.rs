//! The screens of this computer, as Windows lists them.

use super::screen_rules::{self as rules, Link, ScreenHint, Shown};
use core_rs::exam::{DisplayScan, Screens};
use std::sync::atomic::{AtomicU64, Ordering};
use windows::Win32::Devices::Display::{
    DisplayConfigGetDeviceInfo, DISPLAYCONFIG_ADAPTER_NAME,
    DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_BASE_TYPE,
    DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_WIRED, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_MIRACAST,
    DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_TARGET_BASE_TYPE, DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY,
};
use windows::Win32::Foundation::LUID;

/// The screens as they are judged. One that shows something is always enough, also
/// when it is wireless or behind a USB dock. `count` 0 means Windows did not say,
/// which core-rs refuses on a strict Windows policy.
pub fn detect_external_displays() -> DisplayScan {
    use std::time::Duration;
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CMONITORS};

    // 3 reads at ~0/200/400 ms, early-exit on the first positive count. A
    // transient SM_CMONITORS == 0 (GPU TDR / hotplug debounce / RDP transition)
    // settles in ~100-300 ms; the 200 ms spacing samples ACROSS that window
    // rather than re-reading the same instant.
    let count = resolve_monitor_count(
        3,
        || unsafe { GetSystemMetrics(SM_CMONITORS) },
        |_| std::thread::sleep(Duration::from_millis(200)),
    );
    let paths = active_paths();
    judge(
        count,
        paths.len() as u32,
        paths
            .iter()
            .any(|path| is_indirect(path.targetInfo.outputTechnology)),
    )
}

/// A copy over a cable is not refused: Windows also counts a screen a dock or a
/// driver only claims to have. The candidate is told how to end it, see `hint`.
fn judge(count: u32, paths: u32, wireless: bool) -> DisplayScan {
    Screens {
        connected: if count == 0 { 0 } else { count.max(paths) },
        active: count,
        mirrored: false,
        wireless,
    }
    .judge()
}

/// Calls `read` up to `attempts` times, returning the first positive result;
/// `backoff(n)` runs between attempts, never after the last. Persistent failure
/// is 0.
fn resolve_monitor_count(
    attempts: u32,
    mut read: impl FnMut() -> i32,
    mut backoff: impl FnMut(u32),
) -> u32 {
    for attempt in 0..attempts {
        let raw = read();
        if raw > 0 {
            return raw as u32;
        }
        if attempt + 1 < attempts {
            backoff(attempt);
        }
    }
    0
}

/// What the candidate can do about a second screen that the count of displays does
/// not show. None also when Windows is not sure that it is there.
pub fn screen_hint() -> Option<ScreenHint> {
    rules::hint(&screens())
}

/// How many screens repeat the picture of another one, and whether Windows is sure
/// that they are there.
pub(super) fn copies() -> (u32, bool) {
    let screens: Vec<Shown> = active_paths()
        .iter()
        .map(|path| shown(path, Link::default()))
        .collect();
    let all = rules::copies(&screens, false);
    (all, rules::copies(&screens, true) == all)
}

/// When the exam page last counted more than one display, on the clock of
/// `Moment::up_ms`. 0: never.
static PAGE_SAW_EXTRA: AtomicU64 = AtomicU64::new(0);

/// The page has just counted this many displays. It records a second one itself.
pub fn page_counted_displays(count: usize) {
    if count > 1 {
        PAGE_SAW_EXTRA.store(super::up_ms().max(1), Ordering::SeqCst);
    }
}

pub(super) fn page_saw_extra_ms() -> Option<u64> {
    Some(PAGE_SAW_EXTRA.load(Ordering::SeqCst)).filter(|at| *at != 0)
}

fn screens() -> Vec<Shown> {
    active_paths()
        .iter()
        .map(|path| shown(path, link(path)))
        .collect()
}

fn shown(path: &DISPLAYCONFIG_PATH_INFO, link: Link) -> Shown {
    // DISPLAYCONFIG_TARGET_FORCED_AVAILABILITY_BOOT, _PATH and _SYSTEM.
    const FORCED: u32 = 0x04 | 0x08 | 0x10;
    let source = &path.sourceInfo;
    let target = &path.targetInfo;
    Shown {
        picture: (
            source.adapterId.HighPart,
            source.adapterId.LowPart,
            source.id,
        ),
        link,
        certain: target.targetAvailable.as_bool() && target.statusFlags & FORCED == 0,
    }
}

fn link(path: &DISPLAYCONFIG_PATH_INFO) -> Link {
    let target = &path.targetInfo;
    let real = base_type(target.adapterId, target.id).unwrap_or(target.outputTechnology);
    let device = adapter_path(target.adapterId).unwrap_or_default();
    Link {
        wireless: [target.outputTechnology, real]
            .contains(&DISPLAYCONFIG_OUTPUT_TECHNOLOGY_MIRACAST),
        made_by_program: rules::is_made_by_program(&device),
    }
}

fn is_indirect(technology: DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY) -> bool {
    [
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_MIRACAST,
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL,
        DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_WIRED,
    ]
    .contains(&technology)
}

/// How the screen is really connected, also when its driver says another thing.
fn base_type(adapter: LUID, id: u32) -> Option<DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY> {
    let mut info = DISPLAYCONFIG_TARGET_BASE_TYPE {
        header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_BASE_TYPE,
            size: size_of::<DISPLAYCONFIG_TARGET_BASE_TYPE>() as u32,
            adapterId: adapter,
            id,
        },
        ..Default::default()
    };
    let answer = unsafe { DisplayConfigGetDeviceInfo(&mut info.header) };
    (answer == 0).then_some(info.baseOutputTechnology)
}

fn adapter_path(adapter: LUID) -> Option<String> {
    let mut info = DISPLAYCONFIG_ADAPTER_NAME {
        header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME,
            size: size_of::<DISPLAYCONFIG_ADAPTER_NAME>() as u32,
            adapterId: adapter,
            id: 0,
        },
        ..Default::default()
    };
    let answer = unsafe { DisplayConfigGetDeviceInfo(&mut info.header) };
    (answer == 0).then(|| super::registry_recovery::until_zero(&info.adapterDevicePath))
}

/// One entry for every screen that shows a picture. Empty on any error.
fn active_paths() -> Vec<DISPLAYCONFIG_PATH_INFO> {
    use windows::Win32::Devices::Display::{
        GetDisplayConfigBufferSizes, QueryDisplayConfig, DISPLAYCONFIG_MODE_INFO,
        QDC_ONLY_ACTIVE_PATHS,
    };
    use windows::Win32::Foundation::ERROR_SUCCESS;

    unsafe {
        let mut path_count: u32 = 0;
        let mut mode_count: u32 = 0;
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
            != ERROR_SUCCESS
        {
            return Vec::new();
        }
        if path_count == 0 {
            return Vec::new();
        }

        let mut paths: Vec<DISPLAYCONFIG_PATH_INFO> =
            vec![DISPLAYCONFIG_PATH_INFO::default(); path_count as usize];
        let mut modes: Vec<DISPLAYCONFIG_MODE_INFO> =
            vec![DISPLAYCONFIG_MODE_INFO::default(); mode_count as usize];

        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut path_count,
            paths.as_mut_ptr(),
            &mut mode_count,
            modes.as_mut_ptr(),
            None,
        ) != ERROR_SUCCESS
        {
            return Vec::new();
        }

        // QueryDisplayConfig may report fewer paths than the buffer it sized;
        // honour the returned count so we don't read stale/zeroed entries.
        paths.truncate(path_count as usize);
        paths
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_positive_read_short_circuits() {
        let mut calls = 0;
        let count = resolve_monitor_count(
            3,
            || {
                calls += 1;
                2
            },
            |_| {},
        );
        assert_eq!(count, 2);
        assert_eq!(calls, 1); // no further reads after a good one
    }

    #[test]
    fn retries_absorb_a_transient_zero() {
        let mut reads = [0, 0, 3].into_iter();
        let count = resolve_monitor_count(3, || reads.next().unwrap(), |_| {});
        assert_eq!(count, 3);
    }

    #[test]
    fn persistent_failure_yields_zero_sentinel() {
        let count = resolve_monitor_count(3, || 0, |_| {});
        assert_eq!(count, 0);
    }

    #[test]
    fn negative_reads_are_treated_as_failure() {
        let count = resolve_monitor_count(2, || -1, |_| {});
        assert_eq!(count, 0);
    }

    #[test]
    fn a_single_screen_is_enough_and_a_second_one_is_refused_as_before() {
        for wireless in [false, true] {
            let one = judge(1, 1, wireless);
            assert!(!one.has_extra && !one.has_wireless && one.count == 1);
            assert!(judge(2, 2, wireless).has_extra);
        }
        // Over the air or through a program, beside the real one.
        assert!(judge(1, 2, true).has_wireless);
        // Over a cable: the candidate is told, and nobody is refused.
        let copy = judge(1, 2, false);
        assert!(!copy.has_extra && !copy.has_wireless);
        // Windows did not say how many, or not which.
        assert_eq!(judge(0, 2, false).count, 0);
        assert_eq!(judge(1, 0, false).count, 1);
    }

    #[test]
    fn windows_answers_about_its_screens() {
        let scan = detect_external_displays();
        let found = screens();
        println!("{scan:?} {found:?} {:?} {:?}", copies(), screen_hint());
        if found.len() == 1 {
            assert_eq!((screen_hint(), copies().0), (None, 0));
        }
    }
}
