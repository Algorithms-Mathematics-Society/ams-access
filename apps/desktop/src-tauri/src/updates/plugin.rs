//! The only file that calls the updater plugin.
//!
//! The plugin checks signatures, starts the installers of Windows and swaps the
//! app folder of the Mac. It never makes a request: `source` does, with limits
//! the plugin does not have. It never installs on Linux, where it could ask for
//! the administrator password.
use super::manifest::Offer;
use super::status::Reason;
use base64::Engine;
use serde_json::json;
use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

const NAME: &str = "updater";
/// How long an antivirus program may look at the installer before it starts.
#[cfg(windows)]
const SCAN_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// Prepares the configuration for [`register`].
///
/// The one place of the public key is `plugins.updater.pubkey` in
/// `tauri.conf.json`, in the form `tauri signer generate` writes. Everything
/// else is fixed here, so no configuration file can weaken it. Without a usable
/// key nothing stays of the block, and the app has no updater.
pub(crate) fn configure(config: &mut tauri::Config) {
    let block = config.plugins.0.remove(NAME);
    let key = match super::test_build::TEST_BUILD {
        Some(test) => Some(test.public_key.to_owned()),
        None => block.and_then(|block| Some(block.get("pubkey")?.as_str()?.trim().to_owned())),
    };
    if let Some(key) = key.filter(|key| is_public_key(key)) {
        config.plugins.0.insert(NAME.into(), settings(&key));
    }
}

fn settings(public_key: &str) -> serde_json::Value {
    json!({
        "pubkey": public_key,
        // Required by the plugin and never asked.
        "endpoints": ["https://api.amsaccess.com/client/version"],
        "requireSignedVersion": true,
        "allowDowngrades": false,
        "dangerousInsecureTransportProtocol": false,
        "dangerousAcceptInvalidCerts": false,
        "dangerousAcceptInvalidHostnames": false,
        "windows": { "installMode": "passive", "installerArgs": [] },
    })
}

/// Two lines in base64: a comment, and the key itself in base64 again.
fn is_public_key(text: &str) -> bool {
    let decode = |text: &str| base64::engine::general_purpose::STANDARD.decode(text).ok();
    let key = decode(text)
        .and_then(|text| String::from_utf8(text).ok())
        .and_then(|text| decode(text.lines().nth(1)?.trim()));
    key.is_some_and(|key| key.len() == 42 && key.starts_with(b"Ed"))
}

/// Adds the plugin when [`configure`] found a key.
pub(crate) fn register<R: Runtime>(
    builder: tauri::Builder<R>,
    config: &tauri::Config,
) -> tauri::Builder<R> {
    if is_configured(config) {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    }
}

pub(crate) fn is_configured(config: &tauri::Config) -> bool {
    config.plugins.0.contains_key(NAME)
}

/// Whether `file` was signed with our key as version `offer.version`.
pub(crate) fn verify<R: Runtime>(
    app: &AppHandle<R>,
    offer: &Offer,
    file: &[u8],
) -> Result<(), Reason> {
    update(app, offer, || {})?
        .verify(file)
        .map_err(|_| Reason::BadFile)
}

/// Starts the installer, which closes this app, or swaps the app folder. The
/// plugin checks the signature once more first.
///
/// The Mac needs no swap of our own. This version of the plugin unpacks on the
/// volume of the app and exchanges both folders in one step (`RENAME_SWAP`).
/// Where a volume cannot do that it renames twice and puts the old app back on
/// failure. It asks for the administrator password only if macOS refuses the
/// exchange although `Installed::check_writable` found the place writable;
/// "Cancel" then leaves the old app and leads to the download page. Read this
/// part of the plugin again before changing its pinned version.
#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn install<R: Runtime>(
    app: &AppHandle<R>,
    offer: &Offer,
    file: &[u8],
) -> Result<(), Reason> {
    use tauri_plugin_updater::Error;
    #[cfg(windows)]
    let result = install_held(app, offer, file)?;
    #[cfg(target_os = "macos")]
    let result = update(app, offer, || {})?.install(file);
    result.map_err(|error| {
        eprintln!("AMS Access update not installed: {error}");
        match &error {
            // What Windows answers when the person says no.
            Error::Io(error) if cfg!(windows) && error.raw_os_error() == Some(5) => Reason::Refused,
            Error::Io(error) => Reason::from(error),
            _ => Reason::InstallFailed,
        }
    })
}

/// Starts the installer only if its file is still the one that was checked, and
/// keeps it that way until Windows has started it. The plugin writes `file` to the
/// temporary folder, where other programs of this person can reach it.
#[cfg(windows)]
fn install_held<R: Runtime>(
    app: &AppHandle<R>,
    offer: &Offer,
    file: &[u8],
) -> Result<tauri_plugin_updater::Result<()>, Reason> {
    use super::leftovers::{hold, Installers};
    use sha2::{Digest, Sha256};
    use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
    use std::sync::{Arc, Mutex, PoisonError};

    let name = &app.package_info().name;
    let installers = Arc::new(Installers::new(std::env::temp_dir(), name, offer.version));
    let checked = Sha256::digest(file).into();
    let held = Arc::new(Mutex::new(Vec::new()));
    let before_start = {
        let (installers, held) = (installers.clone(), held.clone());
        move || match hold(&installers, &checked, SCAN_LIMIT) {
            Ok(files) => *held.lock().unwrap_or_else(PoisonError::into_inner) = files,
            // The plugin has no other way to be told not to go on.
            Err(error) => resume_unwind(Box::new(error)),
        }
    };
    let update = update(app, offer, before_start)?;
    // Ends the app when the installer starts, and only then.
    let result = catch_unwind(AssertUnwindSafe(|| update.install(file)));
    held.lock().unwrap_or_else(PoisonError::into_inner).clear();
    installers.remove();
    result.map_err(|payload| {
        let Ok(error) = payload.downcast::<std::io::Error>() else {
            return Reason::InstallFailed;
        };
        eprintln!("AMS Access update not started: {error}");
        match error.kind() {
            std::io::ErrorKind::InvalidData => Reason::BadFile,
            _ => Reason::from(&*error),
        }
    })
}

/// `before_start` runs between writing the installer and starting it.
fn update<R: Runtime>(
    app: &AppHandle<R>,
    offer: &Offer,
    before_start: impl Fn() + Send + Sync + 'static,
) -> Result<Update, Reason> {
    let updater = app
        .updater_builder()
        // The plugin's own hook hides the windows, and it runs before Windows
        // asks for permission: after "No" the app would be gone from the screen.
        .on_before_exit(before_start)
        .build()
        .map_err(|_| Reason::InstallFailed)?;
    updater
        .restore_update(json!({
            "version": offer.version.to_string(),
            "url": offer.url,
            "signature": offer.signature,
        }))
        .map_err(|_| Reason::BadFile)?
        // Not newer than the running version.
        .ok_or(Reason::UpToDate)
}

// A test build has its key from elsewhere, so nothing here would hold for it.
#[cfg(all(test, not(feature = "updater-test-server")))]
mod tests {
    use super::super::testing::{Server, Signer};
    use super::*;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const NEW: &str = "6.1.0";

    /// Version 6.0.1 of the app, with `plugins.updater` as `block`.
    fn app(block: Option<serde_json::Value>) -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = "6.0.1".parse().unwrap();
        if let Some(block) = block {
            context.config_mut().plugins.0.insert(NAME.into(), block);
        }
        configure(context.config_mut());
        register(mock_builder(), context.config())
            .build(context)
            .expect("the app starts with any configuration")
    }

    fn app_with_key(key: &str) -> tauri::App<MockRuntime> {
        app(Some(json!({ "pubkey": key })))
    }

    fn offer(version: &str, signature: String) -> Offer {
        let mut offer = Server::start().put_package(version, b"");
        offer.signature = signature;
        offer
    }

    #[test]
    fn without_a_usable_key_the_app_starts_and_has_no_updater() {
        let private_looking = base64::engine::general_purpose::STANDARD.encode("one line");
        for block in [
            None,
            Some(json!(null)),
            Some(json!({})),
            Some(json!({ "pubkey": null })),
            Some(json!({ "pubkey": "" })),
            Some(json!({ "pubkey": "  " })),
            Some(json!({ "pubkey": "TODO" })),
            Some(json!({ "pubkey": private_looking })),
        ] {
            let app = app(block.clone());
            assert!(!is_configured(app.config()), "{block:?}");
        }
    }

    #[test]
    fn a_configuration_file_can_set_the_key_and_nothing_else() {
        let key = Signer::new().public_key();
        let app = app(Some(json!({
            "pubkey": key,
            "endpoints": ["http://example.com"],
            "requireSignedVersion": false,
            "allowDowngrades": true,
            "dangerousInsecureTransportProtocol": true,
            "dangerousAcceptInvalidCerts": true,
            "windows": { "installMode": "quiet", "installerArgs": ["/x"] },
        })));
        assert_eq!(app.config().plugins.0[NAME], settings(&key));
        assert!(is_configured(app.config()));
    }

    #[test]
    fn only_our_signature_for_this_file_and_this_version_is_accepted() {
        let signer = Signer::new();
        let app = app_with_key(&signer.public_key());
        let file = b"the new version";
        let check = |version: &str, signature: String, file: &[u8]| {
            verify(app.handle(), &offer(version, signature), file)
        };
        assert_eq!(check(NEW, signer.sign(file, Some(NEW)), file), Ok(()));

        let refused = Err(Reason::BadFile);
        assert_eq!(
            check(NEW, Signer::new().sign(file, Some(NEW)), file),
            refused,
            "another key"
        );
        assert_eq!(
            check(NEW, signer.sign(file, Some(NEW)), b"the new versioN"),
            refused,
            "a changed file"
        );
        assert_eq!(
            check(NEW, signer.sign(file, Some("6.0.0")), file),
            refused,
            "an old signed file offered as a new version"
        );
        assert_eq!(
            check(NEW, signer.sign(file, None), file),
            refused,
            "a signature that names no version"
        );
        for broken in ["", "x", "c2ln"] {
            assert_eq!(check(NEW, broken.into(), file), refused, "{broken}");
        }
        for old in ["6.0.1", "6.0.0"] {
            assert_eq!(
                check(old, signer.sign(file, Some(old)), file),
                Err(Reason::UpToDate),
                "{old} is not newer than the running version"
            );
        }
    }

    /// Made with `tauri signer generate` and `tauri signer sign --app-version
    /// 6.1.0` of the release tools. The private half was thrown away.
    #[test]
    fn a_file_signed_by_the_release_tools_is_accepted() {
        const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEY4NUNDNEE2RkI4MjgzRjkKUldUNWc0TDdwc1JjK05OdW1MaVpNRTNFSHVPVEFNLy96K1V0bW9kTTRISnZDRytPYWlQbmVuNWQK";
        const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUNWc0TDdwc1JjK09SNStBNE8yNGxGKzQ1OVlLOTNscEVkTSs5QzV2MkhTTTh5ajJMekJYUXZSWDY3aVlaTy8vNmJNUUR5ZEFQMmdrQTZtVzBiMWlVRGRIL3VMTm85endrPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MDI1NjE0CWZpbGU6Zml4dHVyZS5BcHBJbWFnZQl2ZXJzaW9uOjYuMS4wCjVKblVDSHZEMkplcDZaMUN1N2ltZW16MnJ3QlRndXNZQ1hlRThDSGplQTVuTXJLa001SlpOczhoVzNBSEVHb1BRd05ncDhaSkxsbDQwOXhqMHJha0JRPT0K";
        let app = app_with_key(KEY);
        let file = b"signed by the Tauri tool";
        assert_eq!(
            verify(app.handle(), &offer(NEW, SIGNATURE.into()), file),
            Ok(())
        );
        assert_eq!(
            verify(app.handle(), &offer("6.1.1", SIGNATURE.into()), file),
            Err(Reason::BadFile)
        );
    }

    fn read(path: &str) -> String {
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/").to_owned() + path).unwrap()
    }

    #[test]
    fn the_page_may_never_call_the_plugin_itself() {
        let capabilities = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
        for file in std::fs::read_dir(capabilities).unwrap() {
            let text = std::fs::read_to_string(file.unwrap().path()).unwrap();
            assert!(!text.contains(NAME), "no updater permission");
        }
    }

    #[test]
    fn the_page_stays_locked_down_and_the_plugin_stays_pinned() {
        let config: serde_json::Value = serde_json::from_str(&read("tauri.conf.json")).unwrap();
        assert!(config["app"]["security"]["csp"].is_string());
        let manifest = read("Cargo.toml");
        assert!(manifest
            .contains("tauri-plugin-updater = { version = \"=2.14.1\", default-features = false"));
        assert!(!manifest.contains("features = [\"devtools\"]"));
    }
}
