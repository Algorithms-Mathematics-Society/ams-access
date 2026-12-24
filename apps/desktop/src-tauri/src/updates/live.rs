//! The real computer behind [`Host`].
use super::engine::EXCLUSION;
use super::flow::Host;
use super::gate::{self, Exclusion, Facts, Purpose, Run};
use super::manifest::Offer;
use super::package::{self, Installed};
use super::plugin;
use super::status::{Kind, Reason, UpdateStatus};
use crate::lockdown_lifecycle::Lifecycle;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, PoisonError, TryLockError};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime, Wry};

/// How long unsent incidents may hold up an installation, for each step.
const SETTLE_LIMIT: Duration = Duration::from_secs(5);

/// Held while this process replaces the installed app. On Windows an installer
/// does that after we have closed.
static REPLACING: Mutex<()> = Mutex::new(());

/// The rest of the app, as far as an update has to do with it.
struct App {
    exclusion: &'static Exclusion,
    lifecycle: &'static Mutex<Lifecycle>,
    /// What the gate has to know. Called under the lifecycle lock.
    facts: fn() -> Facts,
}

pub(crate) struct Live<R: Runtime> {
    handle: AppHandle<R>,
    app: App,
    /// `None` for a copy that never replaces itself.
    copy: Option<Installed>,
    restart: fn(AppHandle<R>),
}

impl Live<Wry> {
    pub fn new(handle: AppHandle) -> Self {
        let copy = package::this_copy();
        if let Some(copy) = &copy {
            remove_leftovers(&handle, copy);
        }
        Self {
            handle,
            app: App {
                exclusion: &EXCLUSION,
                lifecycle: crate::lockdown_lifecycle(),
                facts,
            },
            copy,
            restart: |app| {
                // The new version is in place, so this one ends either way. At
                // worst the person opens AMS Access again.
                if let Err(error) = crate::relaunch_app(app.clone()) {
                    eprintln!("AMS Access update: {error}");
                    app.exit(0);
                }
            },
        }
    }
}

impl<R: Runtime> Live<R> {
    fn copy(&self) -> Result<&Installed, Reason> {
        self.copy.as_ref().ok_or(Reason::UnsupportedPackage)
    }
}

impl<R: Runtime> Host for Live<R> {
    fn kind(&self) -> Result<Kind, Reason> {
        if !plugin::is_configured(self.handle.config()) {
            return Err(Reason::NotConfigured);
        }
        self.copy().map(|copy| copy.kind)
    }

    fn pass_gate(&self, purpose: Purpose) -> Result<(), Reason> {
        gate::pass(
            purpose,
            self.app.exclusion,
            self.app.lifecycle,
            self.app.facts,
            || {
                crate::KEYBOARD_PROBE_EPOCH.fetch_add(1, Ordering::SeqCst);
            },
        )
    }

    fn release(&self, run: Run) {
        self.app.exclusion.release(run);
    }

    fn publish(&self, status: &UpdateStatus) {
        let _ = self.handle.emit("update-status", status);
    }

    fn check_copy(&self) -> Result<(), Reason> {
        let copy = self.copy()?;
        #[cfg(target_os = "macos")]
        super::mac_app::team_of(&copy.place).ok_or(Reason::UnsupportedPackage)?;
        copy.check_writable()
    }

    fn check_place(&self, offer: &Offer) -> Result<(), Reason> {
        package::check_system(&offer.minimum_system)?;
        self.copy()?.check_space(offer.size)
    }

    fn verify(&self, offer: &Offer, file: &[u8]) -> Result<(), Reason> {
        plugin::verify(&self.handle, offer, file)?;
        #[cfg(target_os = "macos")]
        super::mac_app::check(file, offer.version, &self.copy()?.place)?;
        Ok(())
    }

    fn settle(&self) {
        crate::linux_voice::suspend();
        if let Some(Ok(recorder)) = crate::EVENT_RECORDER.get() {
            let deadline = Instant::now() + SETTLE_LIMIT;
            while recorder.pending() > 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        crate::flush_spool_on_exit(crate::EVENT_STORE.get(), SETTLE_LIMIT);
    }

    fn install(&self, offer: &Offer, file: &[u8]) -> Result<(), Reason> {
        #[cfg(not(windows))]
        let _replacing = REPLACING.lock().unwrap_or_else(PoisonError::into_inner);
        #[cfg(target_os = "linux")]
        {
            plugin::verify(&self.handle, offer, file)?;
            super::app_image::replace(&self.copy()?.place, file).map_err(|error| {
                eprintln!("AMS Access update not installed: {error}");
                Reason::from(&error)
            })
        }
        #[cfg(not(target_os = "linux"))]
        plugin::install(&self.handle, offer, file)
    }

    fn restart(&self) {
        (self.restart)(self.handle.clone());
    }
}

/// Called at the very end of the app. Ending while the installed app is being
/// replaced could leave it half done, so wait for that, but not for ever.
pub(crate) fn wait_for_replacement(limit: Duration) {
    let deadline = Instant::now() + limit;
    while matches!(REPLACING.try_lock(), Err(TryLockError::WouldBlock)) && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// What is going on in the real app.
fn facts() -> Facts {
    let armed = crate::event_sync_config()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .is_some();
    let recording = crate::event_record_binding()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .is_some();
    Facts {
        lockdown: crate::LOCKDOWN_ENGAGED.load(Ordering::SeqCst),
        session_armed: armed || recording,
        sending_incidents: !crate::live_drains().is_empty(),
        protections_active: crate::protections_active(),
        restore_pending: crate::lockdown_restore_status().pending,
        // The network helper is installed as a step of setup, which the
        // exclusion knows about already.
        installing_other: crate::boost_reference::installing(),
    }
}

/// What earlier updates left behind. Never a reason not to start.
#[cfg_attr(target_os = "macos", allow(unused_variables))]
fn remove_leftovers(app: &AppHandle, copy: &Installed) {
    #[cfg(windows)]
    {
        let _ = copy;
        let running = super::engine::running(app);
        super::leftovers::remove(&std::env::temp_dir(), &app.package_info().name, running);
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let _ = super::app_image::remove_leftover(&copy.place);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event_integration_tests::uploader_globals;
    use tauri::async_runtime::block_on;

    async fn arm(session: Option<&str>) -> Result<(), String> {
        crate::configure_event_stream(
            "http://127.0.0.1:9".into(),
            session.map(Into::into),
            Some("token".into()),
            None,
            None,
        )
        .await
    }

    /// The gate with everything quiet, so that only the claim matters.
    fn claim(run: Run) {
        gate::pass(
            Purpose::Start(run),
            &EXCLUSION,
            crate::lockdown_lifecycle(),
            Facts::default,
            || (),
        )
        .unwrap();
    }

    #[test]
    fn an_armed_session_and_its_unsent_incidents_are_seen() {
        let _turn = uploader_globals();
        block_on(async {
            arm(Some("updates-facts")).await.unwrap();
            assert!(facts().session_armed);
            arm(None).await.unwrap();
        });
        let after = facts();
        assert!(!after.session_armed);
        assert!(after.sending_incidents);
        crate::EVENT_DRAINS.lock().unwrap().clear();
        assert!(!facts().sending_incidents);
    }

    #[test]
    fn an_update_in_progress_stops_a_session_from_being_armed_and_never_disarmed() {
        let _turn = uploader_globals();
        let run = Run::default().next();
        claim(run);
        let refused = block_on(arm(Some("updates-refused")));
        let disarmed = block_on(arm(None));
        EXCLUSION.release(run);
        assert_eq!(refused, Err(gate::UPDATE_IN_PROGRESS.into()));
        assert_eq!(disarmed, Ok(()));
        assert!(!facts().session_armed);
    }

    /// The other steps change this computer, so they are not run here. Each
    /// must ask before it does anything else.
    #[test]
    fn every_step_of_an_exam_asks_first() {
        let source = include_str!("../lib.rs").replace("\r\n", "\n");
        for step in [
            "start_secure_session",
            "lock_desktop",
            "enable_keyboard_intercept",
            "enable_network_lockdown",
            "install_network_helper",
        ] {
            let start = source.find(&format!("\nasync fn {step}(")).unwrap();
            let body = &source[start..];
            let body = &body[body.find("{\n").unwrap() + 2..];
            let first = body.lines().next().unwrap().trim();
            assert!(
                [
                    "let _step = updates::exam_step()?;",
                    "let Ok(_step) = updates::exam_step() else {"
                ]
                .contains(&first),
                "{step} begins with: {first}"
            );
        }
        // Nothing else engages the desktop lockdown.
        assert_eq!(source.matches("engage_desktop(").count(), 3);
        // A reload cannot leave setup marked as open.
        let page_load = &source[source.find(".on_page_load(").unwrap()..];
        let handler = &page_load[..page_load.find(".build()").unwrap()];
        assert!(handler.contains("updates::page_load_started();"));
        // The app does not end in the middle of a replacement.
        let shutdown = &source[source.find("fn finish_shutdown() {").unwrap()..];
        let body = &shutdown[..shutdown.find("\n}\n").unwrap()];
        assert!(body.trim_end().ends_with("updates::finish();\n    });"));
    }

    #[test]
    fn the_end_of_the_app_waits_for_a_replacement_and_not_for_ever() {
        let replacing = REPLACING.lock().unwrap();
        let started = Instant::now();
        wait_for_replacement(Duration::from_millis(200));
        assert!(started.elapsed() >= Duration::from_millis(200));
        drop(replacing);
        let started = Instant::now();
        wait_for_replacement(Duration::from_secs(30));
        assert!(started.elapsed() < Duration::from_secs(20));
    }
}

/// Whole updates of a real file, with everything real but the window: server,
/// list, download, signature, gate and replacement.
#[cfg(all(test, target_os = "linux", not(feature = "updater-test-server")))]
mod whole_updates {
    use super::super::flow::Flow;
    use super::super::status::State;
    use super::super::testing::{Reply, Server, Signer, PACKAGE_NAME};
    use super::super::version::Release;
    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use tauri::async_runtime::block_on;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const NEW: &str = "6.1.0";
    const LIST: &str = "/releases/download/v6.1.0/latest.json";

    struct Setting {
        server: Server,
        signer: Signer,
        flow: Arc<Flow<Live<MockRuntime>>>,
        exclusion: &'static Exclusion,
        folder: tempfile::TempDir,
        _app: tauri::App<MockRuntime>,
    }

    fn package(content: &str) -> Vec<u8> {
        let mut file = b"\x7fELF\x02\x01\x01\0AI\x02".to_vec();
        file.extend(content.as_bytes());
        file.resize(100_000, b' ');
        file
    }

    static RESTARTS: AtomicUsize = AtomicUsize::new(0);

    fn setting() -> Setting {
        let (server, signer) = (Server::start(), Signer::new());
        let folder = tempfile::tempdir().unwrap();
        let place = folder.path().join("AMS Access.AppImage");
        std::fs::write(&place, package("old")).unwrap();

        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = "6.0.1".parse().unwrap();
        let block = json!({ "pubkey": signer.public_key() });
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), block);
        plugin::configure(context.config_mut());
        let app = plugin::register(mock_builder(), context.config())
            .build(context)
            .unwrap();
        let exclusion: &'static Exclusion = Box::leak(Box::new(Exclusion::new()));
        let live = Live {
            handle: app.handle().clone(),
            app: App {
                exclusion,
                lifecycle: Box::leak(Box::default()),
                facts: Facts::default,
            },
            copy: Some(Installed {
                kind: Kind::AppImage,
                place,
            }),
            restart: |_| {
                RESTARTS.fetch_add(1, Ordering::SeqCst);
            },
        };
        let flow = Flow::new(live, server.source(), Release::new(6, 0, 1));
        let setting = Setting {
            server,
            signer,
            flow,
            exclusion,
            folder,
            _app: app,
        };
        setting.publish(|_| ());
        setting
    }

    impl Setting {
        /// A good release, after `change` has been at its list.
        fn publish(&self, change: impl FnOnce(&mut Value)) {
            let file = package("new");
            let mut list = self
                .server
                .list(NEW, &file, &self.signer.sign(&file, Some(NEW)));
            change(&mut list);
            self.server.put_list(NEW, Reply::body(list.to_string()));
        }

        /// Check, download, install. The end, or `None` when it was installed.
        fn update(&self) -> Option<UpdateStatus> {
            block_on(async {
                let mut status = self.flow.check().await;
                if status.state == State::Available {
                    status = self.flow.download();
                }
                while status.state == State::Downloading {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    status = self.flow.status();
                }
                if status.state != State::Ready {
                    return Some(status);
                }
                assert!(self.exclusion.exam_step().is_err());
                tokio::time::timeout(Duration::from_secs(5), self.flow.install())
                    .await
                    .ok()
            })
        }

        fn installed(&self) -> Vec<u8> {
            std::fs::read(self.folder.path().join("AMS Access.AppImage")).unwrap()
        }

        #[track_caller]
        fn refuses(&self, case: &str, reason: Reason) {
            let end = self.update();
            assert_eq!(end.and_then(|end| end.reason), Some(reason), "{case}");
            assert_eq!(self.installed(), package("old"), "{case}");
            let left = std::fs::read_dir(self.folder.path()).unwrap().count();
            assert_eq!(left, 1, "{case}: something was left on the disk");
            assert!(self.exclusion.exam_step().is_ok(), "{case}: exam blocked");
        }
    }

    #[test]
    fn a_good_release_replaces_the_app_and_restarts_it() {
        let setting = setting();
        let before = RESTARTS.load(Ordering::SeqCst);
        assert_eq!(setting.update(), None);
        assert_eq!(setting.installed(), package("new"));
        assert!(RESTARTS.load(Ordering::SeqCst) > before);
        assert!(
            setting.exclusion.exam_step().is_err(),
            "no exam may begin in the old version any more"
        );
    }

    #[test]
    fn a_file_that_is_not_the_signed_new_version_never_replaces_the_app() {
        let entry = Kind::AppImage.key();
        let new = package("new");
        let sign_with = |signature: String| {
            let entry = entry.clone();
            move |list: &mut Value| list["platforms"][&entry]["signature"] = json!(signature)
        };

        let setting = setting();
        let other = Signer::new();
        setting.publish(sign_with(other.sign(&new, Some(NEW))));
        setting.refuses("another key", Reason::BadFile);
        setting.publish(sign_with(setting.signer.sign(&new, Some("6.0.0"))));
        setting.refuses("an old signed file as a new version", Reason::BadFile);
        setting.publish(sign_with(setting.signer.sign(&new, None)));
        setting.refuses("a signature without a version", Reason::BadFile);

        // The list tells the truth about the changed file, so only the
        // signature is left to notice it.
        let mut changed = new.clone();
        changed[50_000] ^= 1;
        let mut list = setting
            .server
            .list(NEW, &changed, &setting.signer.sign(&new, Some(NEW)));
        setting.server.put_list(NEW, Reply::body(list.to_string()));
        setting.refuses("a changed file", Reason::BadFile);

        // Signed by us for this version, but no AppImage.
        let installer = b"MZ".to_vec();
        list = setting
            .server
            .list(NEW, &installer, &setting.signer.sign(&installer, Some(NEW)));
        setting.server.put_list(NEW, Reply::body(list.to_string()));
        setting.refuses("another kind of file", Reason::BadFile);
    }

    #[test]
    fn a_bad_list_never_leads_to_an_update() {
        let entry = Kind::AppImage.key();
        let setting = setting();
        let address = |address: String| {
            let entry = entry.clone();
            move |list: &mut Value| list["platforms"][&entry]["url"] = json!(address)
        };
        for (case, url) in [
            ("other host", format!("https://example.com/{PACKAGE_NAME}")),
            ("other tag", setting.server.file("6.0.0", PACKAGE_NAME)),
            (
                "other scheme",
                setting
                    .server
                    .file(NEW, PACKAGE_NAME)
                    .replace("http:", "ftp:"),
            ),
        ] {
            setting.publish(address(url));
            setting.refuses(case, Reason::BadFile);
        }
        setting.publish(|list| {
            let ours = list["platforms"][&entry].take();
            list["platforms"] = json!({ "linux-x86_64": ours });
        });
        setting.refuses("a generic key only", Reason::BadFile);
        setting.publish(|list| list["version"] = json!("6.2.0"));
        setting.refuses("another version than the server's", Reason::NotPublished);
        setting.publish(|list| {
            list["platforms"][&entry]["minimum_system"]["version"] = json!("99.0");
        });
        setting.refuses("a newer system needed", Reason::SystemTooOld);
        setting.publish(|list| list["platforms"][&entry]["size"] = json!(u64::MAX));
        setting.refuses("a size above the limit", Reason::BadFile);
        setting.server.put(LIST, Reply::body("<html></html>"));
        setting.refuses("a page instead of a list", Reason::NotPublished);
        setting.server.put(LIST, Reply::status(404));
        setting.refuses("no list", Reason::NotPublished);
    }

    #[test]
    fn a_bad_line_never_leads_to_an_update() {
        let setting = setting();
        let path = format!("/releases/download/v6.1.0/{PACKAGE_NAME}");
        let new = package("new");
        for (case, reply, reason) in [
            ("cut", Reply::cut(&new, 60_000), Reason::Network),
            ("silent", Reply::stall(&new, 60_000), Reason::Timeout),
            ("slow", Reply::Crawl(new.clone()), Reason::Timeout),
            ("endless", Reply::Endless, Reason::BadFile),
            ("a page", Reply::body("<html></html>"), Reason::Network),
            ("server error", Reply::status(500), Reason::Network),
        ] {
            setting.server.put(&path, reply);
            setting.refuses(case, reason);
        }
        setting.server.put("/client/version", Reply::Silent);
        setting.refuses("silent server", Reason::Timeout);
        // And afterwards a good line works.
        setting.server.offer(NEW, &new);
        setting.publish(|_| ());
        assert_eq!(setting.update(), None);
        assert_eq!(setting.installed(), new);
    }

    #[test]
    fn an_exam_that_begins_first_stops_the_installation() {
        let setting = setting();
        block_on(async {
            assert_eq!(setting.flow.check().await.state, State::Available);
        });
        let step = setting.exclusion.exam_step().unwrap();
        assert_eq!(setting.flow.download().reason, Some(Reason::BusySetup));
        drop(step);
        // Setup opens while the update waits to be installed.
        setting.flow.download();
        while setting.flow.status().state == State::Downloading {
            std::thread::sleep(Duration::from_millis(5));
        }
        setting.exclusion.set_setup_open(true);
        let end = block_on(setting.flow.install());
        assert_eq!(end.reason, Some(Reason::BusySetup));
        assert_eq!(setting.installed(), package("old"));
        assert!(setting.exclusion.exam_step().is_ok());
    }

    #[test]
    fn a_folder_this_person_may_not_change_is_told_before_the_download() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let setting = setting();
        let mode = |mode| {
            let folder = setting.folder.path();
            std::fs::set_permissions(folder, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        mode(0o555);
        setting.refuses("a folder that cannot be changed", Reason::NotWritable);
        assert_eq!(setting.server.requests("/client/version"), 0);
        mode(0o755);
    }
}
