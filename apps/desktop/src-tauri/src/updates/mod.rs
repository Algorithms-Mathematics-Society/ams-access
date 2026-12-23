//! The in-app updater.
//!
//! The candidate starts every update, and none can run between the start of
//! setup and the end of a contest. The page only says check, download, install
//! and cancel: no command takes a version, an address or a path.
//!
//! - `gate`: keeps an update and an exam apart
//! - `status`: what the page is told
//! - `flow`: one update from the question to the restart
//! - `live`: this computer, behind the interface `flow` works with
//! - `source`, `manifest`, `version`: what is fetched, and what of it is believed
//! - `package`, `app_image`, `mac_app`, `leftovers`: the installed copy
//! - `plugin`: every call of the updater plugin
//! - `test_build`: a local server instead of the real one, never in a release
//!
//! Without the Cargo feature `updater` (the Store build) none of it is compiled
//! but the commands, which answer that this copy is not updated here.
use status::UpdateStatus;
use std::time::Duration;
use tauri::AppHandle;

#[cfg(all(feature = "updater", target_os = "linux"))]
mod app_image;
#[cfg(feature = "updater")]
mod flow;
#[cfg(feature = "updater")]
mod gate;
#[cfg(all(feature = "updater", any(windows, test)))]
mod leftovers;
#[cfg(feature = "updater")]
mod live;
#[cfg(all(feature = "updater", any(target_os = "macos", test)))]
mod mac_app;
#[cfg(feature = "updater")]
mod manifest;
#[cfg(feature = "updater")]
mod package;
#[cfg(feature = "updater")]
mod plugin;
#[cfg(feature = "updater")]
mod source;
// Without the updater most of its names have no use.
#[cfg_attr(not(feature = "updater"), allow(dead_code))]
mod status;
#[cfg(feature = "updater")]
mod test_build;
// The tests that sign files are left out of a test build, which has a fixed key.
#[cfg(all(feature = "updater", test))]
#[cfg_attr(feature = "updater-test-server", allow(dead_code))]
mod testing;
#[cfg(feature = "updater")]
mod version;

#[cfg(feature = "updater")]
pub(crate) use engine::{configure, exam_step, page_load_started, register};
#[cfg(not(feature = "updater"))]
use no_engine as engine;
#[cfg(not(feature = "updater"))]
pub(crate) use no_engine::{configure, exam_step, page_load_started, register};

/// Removes what earlier updates left behind. Does not hold up the start.
pub(crate) fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || engine::status(&app));
}

/// To be called last when the app ends: an installed app is never left half
/// replaced.
pub(crate) fn finish() {
    engine::wait_for_replacement(Duration::from_secs(60));
}

#[tauri::command]
pub(crate) async fn update_status(app: AppHandle) -> UpdateStatus {
    engine::status(&app)
}

#[tauri::command]
pub(crate) async fn update_check(app: AppHandle) -> UpdateStatus {
    engine::check(&app).await
}

#[tauri::command]
pub(crate) async fn update_download(app: AppHandle) -> UpdateStatus {
    engine::download(&app)
}

#[tauri::command]
pub(crate) async fn update_cancel(app: AppHandle) -> UpdateStatus {
    engine::cancel(&app)
}

#[tauri::command]
pub(crate) async fn update_install(app: AppHandle) -> UpdateStatus {
    engine::install(&app).await
}

#[tauri::command]
pub(crate) async fn set_setup_open(app: AppHandle, open: bool) {
    engine::set_setup_open(&app, open);
}

#[cfg(feature = "updater")]
mod engine {
    use super::flow::Flow;
    use super::gate::{ExamStep, Exclusion};
    pub(crate) use super::live::wait_for_replacement;
    use super::live::Live;
    pub(crate) use super::plugin::{configure, register};
    use super::source::Source;
    use super::version::Release;
    use super::{AppHandle, UpdateStatus};
    use std::sync::{Arc, OnceLock};
    use tauri::Wry;

    pub(crate) static EXCLUSION: Exclusion = Exclusion::new();
    static FLOW: OnceLock<Arc<Flow<Live<Wry>>>> = OnceLock::new();

    fn flow(app: &AppHandle) -> &'static Arc<Flow<Live<Wry>>> {
        FLOW.get_or_init(|| {
            Flow::new(
                Live::new(app.clone()),
                Source::of_this_build(),
                running(app),
            )
        })
    }

    pub(crate) fn running(app: &AppHandle) -> Release {
        let version = &app.package_info().version;
        let part = |number: u64| u32::try_from(number).unwrap_or(u32::MAX);
        Release::new(
            part(version.major),
            part(version.minor),
            part(version.patch),
        )
    }

    /// Every step that sets up or starts an exam begins with this and keeps the
    /// result until it is over. It refuses while an update is in progress, and
    /// no update can start before it is dropped.
    pub(crate) fn exam_step() -> Result<ExamStep<'static>, String> {
        EXCLUSION.exam_step()
    }

    /// A new page has no setup open, whatever the old one said. So a reload or
    /// a crash of the page cannot block updates for ever.
    pub(crate) fn page_load_started() {
        EXCLUSION.set_setup_open(false);
    }

    pub(super) fn set_setup_open(app: &AppHandle, open: bool) {
        EXCLUSION.set_setup_open(open);
        if open {
            // Nobody is held up by an update that only waits for a click.
            flow(app).cancel();
        }
    }

    pub(super) fn status(app: &AppHandle) -> UpdateStatus {
        flow(app).status()
    }
    pub(super) async fn check(app: &AppHandle) -> UpdateStatus {
        flow(app).check().await
    }
    pub(super) fn download(app: &AppHandle) -> UpdateStatus {
        flow(app).download()
    }
    pub(super) fn cancel(app: &AppHandle) -> UpdateStatus {
        flow(app).cancel()
    }
    pub(super) async fn install(app: &AppHandle) -> UpdateStatus {
        flow(app).install().await
    }
}

/// The same interface for a build that is updated elsewhere.
#[cfg(not(feature = "updater"))]
mod no_engine {
    use super::status::{Reason, State};
    use super::{AppHandle, Duration, UpdateStatus};

    /// No update can ever be in the way.
    pub(crate) fn exam_step() -> Result<impl Sized, String> {
        Ok(())
    }
    pub(crate) fn page_load_started() {}
    pub(crate) fn configure(_: &mut tauri::Config) {}
    pub(crate) fn register<R: tauri::Runtime>(
        builder: tauri::Builder<R>,
        _: &tauri::Config,
    ) -> tauri::Builder<R> {
        builder
    }
    pub(super) fn wait_for_replacement(_: Duration) {}
    pub(super) fn set_setup_open(_: &AppHandle, _: bool) {}

    pub(super) fn status(app: &AppHandle) -> UpdateStatus {
        UpdateStatus::bare(
            State::Unavailable,
            Some(Reason::UnsupportedPackage),
            app.package_info().version.to_string(),
        )
    }
    pub(super) async fn check(app: &AppHandle) -> UpdateStatus {
        status(app)
    }
    pub(super) fn download(app: &AppHandle) -> UpdateStatus {
        status(app)
    }
    pub(super) fn cancel(app: &AppHandle) -> UpdateStatus {
        status(app)
    }
    pub(super) async fn install(app: &AppHandle) -> UpdateStatus {
        status(app)
    }
}
