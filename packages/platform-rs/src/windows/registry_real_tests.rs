//! The settings of the lockdown in the real registry.

use super::registry_recovery::{
    applied, engage, pending, restore, RawValue, Registry, WindowsRegistry, SETTINGS,
};
use super::{is_elevated, RegistryLockdownStatus};
use std::process::Command;
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{ERROR_SUCCESS, HLOCAL};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegDeleteTreeW, RegOpenKeyExW, RegSetKeySecurity, HKEY, HKEY_CURRENT_USER,
    REG_SAM_FLAGS,
};

const WRITE_DAC: REG_SAM_FLAGS = REG_SAM_FLAGS(0x0004_0000);

/// Everybody reads, and nobody writes or makes anything below it. The owner may still
/// change that, so the test can remove the key.
const READ_ONLY: windows::core::PCWSTR = w!("D:P(A;;KR;;;WD)");

fn protect(key: &str, rights: windows::core::PCWSTR) {
    let mut handle = HKEY::default();
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    unsafe {
        let path = HSTRING::from(key);
        let opened = RegOpenKeyExW(HKEY_CURRENT_USER, &path, None, WRITE_DAC, &mut handle);
        assert_eq!(opened, ERROR_SUCCESS);
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            rights,
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .unwrap();
        let set = RegSetKeySecurity(handle, DACL_SECURITY_INFORMATION, descriptor);
        let _ = windows::Win32::Foundation::LocalFree(Some(HLOCAL(descriptor.0)));
        let _ = RegCloseKey(handle);
        assert_eq!(set, ERROR_SUCCESS);
    }
}

/// Windows is asked, and no setting is known to be closed.
#[test]
fn what_may_be_written_is_known_before_anything_is_written() {
    let own = format!("Software\\AMS-test-{}", std::process::id());
    let mut registry = WindowsRegistry::own();
    // Neither exists, so what counts is the folder where they would be made.
    assert!(registry.may_write(&own));
    assert!(registry.may_write(&format!("{own}\\below\\that")));
    // Not even the first part of the path is there.
    assert!(registry.may_write("AMS-no-such-key\\below"));
    assert_eq!(registry.read(&own, "value"), Ok(None));
    registry.write(&own, "value", Some(&applied(1))).unwrap();
    assert!(registry.may_write(&own));

    protect(&own, READ_ONLY);
    let refused = (
        registry.may_write(&own),
        registry.may_write(&format!("{own}\\below")),
        registry.write(&own, "value", Some(&applied(2))),
        registry.read(&own, "value"),
    );
    protect(&own, w!("D:P(A;OICI;KA;;;WD)"));
    let _ = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(&own)) };
    assert!(!refused.0 && !refused.1, "{refused:?}");
    assert!(refused.2.is_err(), "{refused:?}");
    assert_eq!(refused.3, Ok(Some(applied(1))));
}

fn values() -> Vec<Option<RawValue>> {
    let read = |&(key, name, _): &(&str, &str, u32)| WindowsRegistry::own().read(key, name);
    SETTINGS.iter().map(read).collect::<Result<_, _>>().unwrap()
}

const CRASH: &str = "AMS_TEST_SETTINGS_CRASH";

/// Runs as a user of its own: see the next test. It changes the settings of whoever
/// runs it, also after a crash, so it is not run with the others.
#[test]
#[ignore = "changes the settings of the person who runs it"]
fn an_exam_without_administrator_rights() {
    if std::env::var_os(CRASH).is_some() {
        engage(false).unwrap();
        std::process::abort();
    }
    assert!(!is_elevated(), "this user is no ordinary one");
    // A choice of the person, to be put back as it was. The others are not there yet.
    let (key, name, _) = SETTINGS[4];
    let mut registry = WindowsRegistry::own();
    registry.write(key, name, Some(&applied(2))).unwrap();
    let before = values();

    let (key, name, _) = SETTINGS[0];
    assert!(registry.write(key, name, Some(&applied(1))).is_err());
    let locked = || {
        let now = values();
        assert_eq!(now[0], before[0]);
        for (value, (_, name, wanted)) in now.iter().zip(SETTINGS).skip(1) {
            assert_eq!(*value, Some(applied(wanted)), "{name}");
        }
    };

    let crashed = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "an_exam_without_administrator_rights"])
        .env(CRASH, "1")
        .output()
        .unwrap();
    assert!(!crashed.status.success());
    locked();
    assert!(pending());

    // The next exam knows the values from before the crash, not those of the exam.
    let result = engage(false).unwrap();
    locked();
    assert_eq!(result.status, RegistryLockdownStatus::AppliedInPart);
    let missing: Vec<_> = result.not_applied.iter().map(|it| it.setting).collect();
    assert_eq!(missing, ["DisableTaskMgr"], "{result:?}");
    restore().unwrap();
    assert_eq!(values(), before);
    assert!(!pending());
    println!("without administrator rights: {result:?}");
}

/// The machines of the CI have administrator rights all the time. So this makes a user
/// who has none and runs the test above as that one.
#[test]
fn a_normal_user_gets_every_setting_that_is_the_users_own() {
    if std::env::var_os("AMS_TEST_NORMAL_USER").is_none() {
        eprintln!("not run: AMS_TEST_NORMAL_USER is not set");
        return;
    }
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../scripts/system-tests/windows/as-normal-user.ps1"
    );
    let output = Command::new("pwsh")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
        ])
        .args(["-File", script, "-Program"])
        .arg(std::env::current_exe().unwrap())
        .args(["-Test", "an_exam_without_administrator_rights"])
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&output.stdout);
    println!("{said}{}", String::from_utf8_lossy(&output.stderr));
    assert!(output.status.success());
    // Not only that no test has failed: that this one was run.
    assert!(said.contains("without administrator rights: "));
}
