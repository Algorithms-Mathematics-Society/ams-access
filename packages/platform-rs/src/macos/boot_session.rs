//! Which start of this Mac something was written in. The rules of the exam
//! firewall end with a restart, so what is written down about them does too.
//! Shared with the network helper.

/// This start of the Mac, for a record that `same_boot` reads later. Empty when
/// the kernel says nothing.
///
/// First `kern.boottime`, written the way sysctl(8) prints it, which is all that
/// earlier releases wrote and read. It follows the clock: set the clock, and it
/// moves. Then `kern.bootsessionuuid`, which the kernel makes up once at the
/// start and never changes (xnu, `IOPMrootDomain::initializeBootSessionUUID`).
/// Asked of the kernel itself: a program that is slow to start under load gave
/// no answer, and the live rules then counted as nobody's.
#[cfg(target_os = "macos")]
pub fn boot_session() -> String {
    let mut boot: libc::timeval = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&boot);
    let time = if read(c"kern.boottime", (&raw mut boot).cast(), size).is_some() {
        format!("{{ sec = {}, usec = {} }}", boot.tv_sec, boot.tv_usec)
    } else {
        String::new()
    };
    let mut session = [0u8; 64];
    let session = read(c"kern.bootsessionuuid", session.as_mut_ptr(), session.len())
        .and_then(|length| std::str::from_utf8(&session[..length]).ok())
        .unwrap_or_default();
    format!("{time} {}", session.trim_end_matches('\0'))
        .trim()
        .to_string()
}

/// How many bytes the kernel wrote for `name`.
#[cfg(target_os = "macos")]
fn read(name: &std::ffi::CStr, value: *mut u8, mut size: usize) -> Option<usize> {
    // SAFETY: every caller passes memory of its own with its size, and the
    // kernel writes no more than that.
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            value.cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0).then_some(size)
}

/// Whether two records are from the same start of the Mac. A record of an
/// earlier release has only the time. There a minute of difference is a clock
/// that was put right; a restart moves it by the whole time the Mac was on.
pub fn same_boot(recorded: &str, now: &str) -> bool {
    fn session(boot: &str) -> Option<&str> {
        let session = boot.rsplit([' ', '}']).next()?;
        (session.len() == 36 && session.contains('-')).then_some(session)
    }
    fn seconds(boot: &str) -> Option<i64> {
        let (seconds, _) = boot.split_once("sec = ")?.1.split_once(',')?;
        seconds.trim().parse().ok()
    }
    if let (Some(a), Some(b)) = (session(recorded), session(now)) {
        return a == b;
    }
    recorded == now
        || matches!((seconds(recorded), seconds(now)), (Some(a), Some(b)) if (a - b).abs() <= 60)
}

#[cfg(test)]
mod tests {
    use super::same_boot;

    const SESSION: &str = "7C2B4A1E-0D35-4C53-9C1B-2F0A6E1D9B44";
    const NEXT: &str = "0B6F1D52-91A7-4E0C-8D3E-5A7710C2E9F1";

    #[test]
    fn a_clock_that_is_set_does_not_look_like_a_restart() {
        let armed = format!("{{ sec = 1793933311, usec = 358001 }} {SESSION}");
        // An hour later by the clock, and a clock that was years behind.
        for seconds in [1_793_936_911_i64, 1_600_000_000] {
            let now = format!("{{ sec = {seconds}, usec = 0 }} {SESSION}");
            assert!(same_boot(&armed, &now));
        }
        // A restart within a minute, with a clock that was put right.
        let restarted = format!("{{ sec = 1793933340, usec = 0 }} {NEXT}");
        assert!(!same_boot(&armed, &restarted));
    }

    #[test]
    fn records_of_earlier_releases_still_count() {
        let now = format!("{{ sec = 1793933311, usec = 358001 }} {SESSION}");
        assert!(same_boot("{ sec = 1793933290, usec = 1 }", &now));
        assert!(!same_boot("{ sec = 1793900000, usec = 1 }", &now));
        // As sysctl(8) prints it, with the date.
        let printed = "{ sec = 1793933311, usec = 358001 } Thu Nov  5 21:28:31 2026";
        assert!(same_boot(printed, &now));
        assert!(!same_boot("", &now));
        // A kernel that says nothing cannot say that this is another start.
        assert!(same_boot("", ""));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_kernel_names_this_start() {
        let sysctl = |name: &str| {
            let output = std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", name])
                .output()
                .unwrap();
            String::from_utf8(output.stdout).unwrap()
        };
        let now = super::boot_session();
        let (time, session) = now.rsplit_once(' ').unwrap();
        assert!(sysctl("kern.boottime").starts_with(time), "{now}");
        assert_eq!(sysctl("kern.bootsessionuuid").trim(), session);
    }
}
