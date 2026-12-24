//! Registry policies that make WebView2 open a debugging port.
//!
//! WebView2 appends the `AdditionalBrowserArguments` policy to the arguments
//! the app passes, and the last copy of a switch wins, so the app cannot
//! override it. A debugging port gives any program full control of the exam
//! page, so the app must find the policy before it creates the window.

/// Whether browser arguments ask for remote debugging. Chromium on Windows
/// accepts `--`, `-` and `/` before a switch and ignores its case.
fn opens_debugging(arguments: &str) -> bool {
    arguments.split_whitespace().any(|argument| {
        argument
            .trim_start_matches(['"', '-', '/'])
            .to_ascii_lowercase()
            .starts_with("remote-debugging-")
    })
}

#[cfg(target_os = "windows")]
pub use registry::{debugging_policy, other_policies};

#[cfg(target_os = "windows")]
mod registry {
    use super::opens_debugging;
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Storage::Packaging::Appx::GetCurrentApplicationUserModelId;
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_ANY, RRF_RT_REG_SZ,
    };

    const POLICY_KEY: &str =
        r"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments";
    const POLICIES: &str = r"Software\Policies\Microsoft\Edge\WebView2";
    /// The policies that decide which WebView2 this app gets and how it runs.
    const NAMES: [&str; 6] = [
        "AdditionalBrowserArguments",
        "BrowserExecutableFolder",
        "ChannelSearchKind",
        "ReleaseChannelPreference",
        "ReleaseChannels",
        "UserDataFolder",
    ];
    const ROOTS: [(HKEY, &str); 2] = [
        (HKEY_LOCAL_MACHINE, "HKEY_LOCAL_MACHINE"),
        (HKEY_CURRENT_USER, "HKEY_CURRENT_USER"),
    ];

    /// Where a policy opens this app's webview to debuggers, or `None`. The
    /// result names the registry value, so a person can find and remove it.
    pub fn debugging_policy() -> Option<String> {
        find(POLICY_KEY, &application_names())
    }

    /// Every policy that changes the webview of this app, as places in the
    /// registry. Organisations use them for good reasons, so they keep nobody
    /// out. The values can hold a user name and stay out.
    pub fn other_policies() -> Vec<String> {
        present(POLICIES, &application_names())
    }

    pub(super) fn present(key: &str, names: &[String]) -> Vec<String> {
        let mut found = Vec::new();
        for (root, root_name) in ROOTS {
            for policy in NAMES {
                let key = format!("{key}\\{policy}");
                for name in names.iter().filter(|name| exists(root, &key, name)) {
                    found.push(format!("{root_name}\\{key}, value \"{name}\""));
                }
            }
        }
        found
    }

    /// Some of them are numbers.
    fn exists(root: HKEY, key: &str, name: &str) -> bool {
        let (key, name) = (HSTRING::from(key), HSTRING::from(name));
        unsafe { RegGetValueW(root, &key, &name, RRF_RT_ANY, None, None, None) }.is_ok()
    }

    pub(super) fn find(key: &str, names: &[String]) -> Option<String> {
        ROOTS.iter().find_map(|&(root, root_name)| {
            names
                .iter()
                .find(|name| read(root, key, name).is_some_and(|value| opens_debugging(&value)))
                .map(|name| format!("{root_name}\\{key}, value \"{name}\""))
        })
    }

    /// The names WebView2 looks up: the package's application id, the
    /// executable, then every application.
    fn application_names() -> Vec<String> {
        let executable = std::env::current_exe()
            .ok()
            .and_then(|path| Some(path.file_name()?.to_string_lossy().into_owned()));
        package_application_id()
            .into_iter()
            .chain(executable)
            .chain(["*".to_owned()])
            .collect()
    }

    fn package_application_id() -> Option<String> {
        let mut length = 0u32;
        // The documented size query; an unpackaged process leaves it at zero.
        let _ = unsafe { GetCurrentApplicationUserModelId(&mut length, None) };
        if length == 0 {
            return None;
        }
        let mut id = vec![0u16; length as usize];
        let status =
            unsafe { GetCurrentApplicationUserModelId(&mut length, Some(PWSTR(id.as_mut_ptr()))) };
        (status == ERROR_SUCCESS).then(|| text(&id))
    }

    /// A value this process cannot read is one WebView2, running as the same
    /// user, cannot read either, so every failure counts as absent.
    fn read(root: HKEY, key: &str, name: &str) -> Option<String> {
        let (key, name) = (HSTRING::from(key), HSTRING::from(name));
        // This also accepts REG_EXPAND_SZ and returns it expanded.
        let types = RRF_RT_REG_SZ;
        let mut bytes = 0u32;
        let status =
            unsafe { RegGetValueW(root, &key, &name, types, None, None, Some(&mut bytes)) };
        if status != ERROR_SUCCESS {
            return None;
        }
        let mut value = vec![0u16; (bytes as usize).div_ceil(2)];
        let status = unsafe {
            RegGetValueW(
                root,
                &key,
                &name,
                types,
                None,
                Some(value.as_mut_ptr().cast()),
                Some(&mut bytes),
            )
        };
        (status == ERROR_SUCCESS).then(|| text(&value))
    }

    fn text(wide: &[u16]) -> String {
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        String::from_utf16_lossy(&wide[..end])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_debugging_is_found_however_it_is_written() {
        for arguments in [
            "--remote-debugging-port=9222",
            "--disable-gpu --Remote-Debugging-Port=0",
            "-remote-debugging-pipe",
            "/remote-debugging-address=0.0.0.0",
            "\"--remote-debugging-port=9222\"",
            "--lang=en\t--remote-debugging-port 9222",
        ] {
            assert!(opens_debugging(arguments), "{arguments}");
        }
    }

    #[test]
    fn ordinary_browser_arguments_are_left_alone() {
        for arguments in [
            "",
            "--disable-gpu",
            "--proxy-server=http://proxy.example:8080",
            "--disable-features=remote-debugging-port",
        ] {
            assert!(!opens_debugging(arguments), "{arguments}");
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_policy_is_found_for_this_app_only_and_named() {
        use windows::Win32::System::Registry::{REG_EXPAND_SZ, REG_SZ};

        let key = test_key::TestKey::new("arguments");
        let names = ["ams-access.exe".to_owned(), "*".to_owned()];
        assert_eq!(registry::find(&key.0, &names), None);
        key.set("", "other.exe", REG_SZ, "--remote-debugging-port=9222");
        key.set("", "ams-access.exe", REG_SZ, "--disable-gpu");
        assert_eq!(registry::find(&key.0, &names), None);
        for kind in [REG_SZ, REG_EXPAND_SZ] {
            key.set("", "*", kind, "--disable-gpu --remote-debugging-port=9222");
            assert_eq!(
                registry::find(&key.0, &names),
                Some(format!("HKEY_CURRENT_USER\\{}, value \"*\"", key.0))
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn other_policies_for_this_app_are_named_without_their_values() {
        use windows::Win32::System::Registry::{REG_DWORD, REG_SZ};

        let key = test_key::TestKey::new("others");
        let names = ["ams-access.exe".to_owned(), "*".to_owned()];
        let present = || registry::present(&key.0, &names);
        assert!(present().is_empty());
        key.set("BrowserExecutableFolder", "other.exe", REG_SZ, "C:\\Fixed");
        assert!(present().is_empty());
        key.set("BrowserExecutableFolder", "*", REG_SZ, "C:\\Fixed");
        // Four bytes, as a number has.
        key.set("ReleaseChannelPreference", "ams-access.exe", REG_DWORD, "1");
        let place = |policy: &str, name: &str| {
            format!("HKEY_CURRENT_USER\\{}\\{policy}, value \"{name}\"", key.0)
        };
        let expected = [
            place("BrowserExecutableFolder", "*"),
            place("ReleaseChannelPreference", "ams-access.exe"),
        ];
        assert_eq!(present(), expected);
    }

    #[cfg(target_os = "windows")]
    mod test_key {
        use windows::core::HSTRING;
        use windows::Win32::System::Registry::{
            RegDeleteTreeW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_VALUE_TYPE,
        };

        /// Never the real policy key: a test must not touch the user's settings.
        pub struct TestKey(pub String);
        impl TestKey {
            pub fn new(name: &str) -> Self {
                Self(format!(
                    r"Software\AMSAccessTest\{}-{name}",
                    std::process::id()
                ))
            }
            pub fn set(&self, below: &str, name: &str, kind: REG_VALUE_TYPE, value: &str) {
                let key = [self.0.as_str(), below].join("\\");
                let key = key.trim_end_matches('\\');
                let wide: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
                let status = unsafe {
                    RegSetKeyValueW(
                        HKEY_CURRENT_USER,
                        &HSTRING::from(key),
                        &HSTRING::from(name),
                        kind.0,
                        Some(wide.as_ptr().cast()),
                        (wide.len() * 2) as u32,
                    )
                };
                assert!(status.is_ok(), "{status:?}");
            }
        }
        impl Drop for TestKey {
            fn drop(&mut self) {
                let _ = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(&self.0)) };
            }
        }
    }
}
