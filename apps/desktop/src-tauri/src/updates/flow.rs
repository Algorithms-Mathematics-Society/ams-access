//! One update from the question to the restart.
//!
//! [`Flow`] holds the single state everything is told from. All that touches
//! this computer goes through [`Host`], so every way an update can end is
//! tested without a desktop. Work belongs to one [`Run`]: whatever an ended run
//! still delivers is ignored.
use super::gate::{Purpose, Run};
use super::manifest::Offer;
use super::source::Source;
use super::status::{Kind, Reason, State, UpdateStatus};
use super::version::Release;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tauri::async_runtime::{spawn, spawn_blocking};

/// At most five reports of progress a second.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// How long a check or an installation waits for something that holds the
/// desktop for a moment, such as the check of this computer Home starts with.
const BUSY_LIMIT: Duration = if cfg!(test) {
    Duration::from_millis(400)
} else {
    Duration::from_secs(15)
};

/// This computer, as an update sees it.
pub(crate) trait Host: Send + Sync + 'static {
    /// What this copy is, or why it never replaces itself. Quick: asked once.
    fn kind(&self) -> Result<Kind, Reason>;
    fn pass_gate(&self, purpose: Purpose) -> Result<(), Reason>;
    /// Gives the claim of `run` back, if it holds one.
    fn release(&self, run: Run);
    fn publish(&self, status: &UpdateStatus);

    // The rest may block for seconds and runs on a thread for such work.

    /// Whether this copy is really ours and may be replaced by this person.
    fn check_copy(&self) -> Result<(), Reason>;
    /// Whether `offer` runs on this system and has room here.
    fn check_place(&self, offer: &Offer) -> Result<(), Reason>;
    /// The signature: ours, for this very file and this very version.
    fn verify(&self, offer: &Offer, file: &[u8]) -> Result<(), Reason>;
    /// Gets ready to close, with nothing that could not go on afterwards.
    fn settle(&self);
    /// Replaces the installed app. An error means the old one is in place.
    /// On Windows a success ends the process.
    fn install(&self, offer: &Offer, file: &[u8]) -> Result<(), Reason>;
    fn restart(&self);
}

enum Phase {
    /// Nothing is going on. The reason says how the last attempt ended.
    Resting(Option<Reason>),
    Checking,
    Downloading {
        received: u64,
    },
    /// Downloaded and verified, waiting for the person.
    Ready(Vec<u8>),
    /// Past the point where Cancel can stop it.
    Installing,
}

struct Now {
    run: Run,
    phase: Phase,
    offer: Option<Arc<Offer>>,
    /// Stops the work of the current run at its next pause.
    task: Option<tokio::task::AbortHandle>,
    progress_published: Instant,
}

pub(crate) struct Flow<H> {
    host: H,
    source: Source,
    running: Release,
    kind: Result<Kind, Reason>,
    now: Mutex<Now>,
}

/// One piece of work for a run: a check, a download or an installation. If it
/// ends without a result, because of a panic, its run ends as failed. So the
/// claim on this computer is never left behind.
struct Attempt<H: Host> {
    flow: Arc<Flow<H>>,
    run: Run,
    /// The result is in. The run may by now be in the hands of the next piece
    /// of work, which this one must not end.
    delivered: bool,
}

impl<H: Host> Attempt<H> {
    /// Delivers the result. See [`Flow::advance`].
    fn finish(mut self, next: impl FnOnce(&mut Now) -> Result<Phase, Reason>) {
        self.delivered = true;
        self.flow.advance(self.run, next);
    }

    /// The new version is installed. The claim stays until this process has
    /// ended: it must not start an exam any more.
    fn installed(mut self) {
        self.delivered = true;
    }
}

impl<H: Host> Drop for Attempt<H> {
    fn drop(&mut self) {
        if !self.delivered {
            self.flow.advance(self.run, |_| Err(Reason::InstallFailed));
        }
    }
}

impl<H: Host> Flow<H> {
    pub fn new(host: H, source: Source, running: Release) -> Arc<Self> {
        let kind = host.kind();
        Arc::new(Self {
            now: Mutex::new(Now {
                run: Run::default(),
                phase: Phase::Resting(kind.err()),
                offer: None,
                task: None,
                progress_published: Instant::now(),
            }),
            host,
            source,
            running,
            kind,
        })
    }

    pub fn status(&self) -> UpdateStatus {
        self.describe(&self.now())
    }

    /// Asks the server for a newer version this copy could install.
    pub async fn check(self: &Arc<Self>) -> UpdateStatus {
        let task = {
            let mut now = self.now();
            let (Phase::Resting(_), Ok(kind)) = (&now.phase, self.kind) else {
                return self.describe(&now);
            };
            now.run = now.run.next();
            now.phase = Phase::Checking;
            now.offer = None;
            self.host.publish(&self.describe(&now));
            let attempt = self.attempt(now.run);
            let task = spawn(async move {
                let result = attempt.flow.look(kind).await;
                attempt.finish(|now| {
                    now.offer = Some(Arc::new(result?));
                    Ok(Phase::Resting(None))
                });
            });
            now.task = Some(task.inner().abort_handle());
            task
        };
        // An error means it was cancelled. The status says so already.
        let _ = task.await;
        self.status()
    }

    /// Starts to download the update the last check found. From here on no
    /// exam can begin until this run ends.
    pub fn download(self: &Arc<Self>) -> UpdateStatus {
        let mut now = self.now();
        let (Phase::Resting(_), Some(offer)) = (&now.phase, now.offer.clone()) else {
            return self.describe(&now);
        };
        let run = now.run.next();
        if let Err(reason) = self.host.pass_gate(Purpose::Start(run)) {
            self.rest(&mut now, Some(reason));
            return self.describe(&now);
        }
        now.run = run;
        now.phase = Phase::Downloading { received: 0 };
        now.progress_published = Instant::now();
        self.host.publish(&self.describe(&now));
        let attempt = self.attempt(run);
        let task = spawn(async move {
            let result = attempt.flow.fetch(run, offer).await;
            attempt.finish(|_| result.map(Phase::Ready));
        });
        now.task = Some(task.inner().abort_handle());
        self.describe(&now)
    }

    /// Ends whatever is going on, up to the moment the installed app is touched.
    pub fn cancel(&self) -> UpdateStatus {
        let mut now = self.now();
        if !matches!(now.phase, Phase::Resting(_) | Phase::Installing) {
            if let Some(task) = now.task.take() {
                task.abort();
            }
            self.rest(&mut now, Some(Reason::Cancelled));
        }
        self.describe(&now)
    }

    /// Installs the downloaded file. Returns only when that did not work:
    /// otherwise the app is closing.
    pub async fn install(self: &Arc<Self>) -> UpdateStatus {
        let (attempt, offer, file) = {
            let mut now = self.now();
            let offer = now.offer.clone();
            let (Phase::Ready(file), Some(offer)) = (&mut now.phase, offer) else {
                return self.describe(&now);
            };
            let file = std::mem::take(file);
            now.phase = Phase::Installing;
            self.host.publish(&self.describe(&now));
            (self.attempt(now.run), offer, file)
        };
        let installed = spawn_blocking(move || {
            if let Err(reason) = attempt.flow.replace(attempt.run, &offer, &file) {
                attempt.finish(|_| Err(reason));
                return false;
            }
            attempt.flow.host.restart();
            attempt.installed();
            true
        })
        .await;
        if let Ok(true) = installed {
            std::future::pending::<()>().await;
        }
        self.status()
    }

    async fn look(self: &Arc<Self>, kind: Kind) -> Result<Offer, Reason> {
        self.blocking(|host| {
            pass_gate_when_free(host, Purpose::Look)?;
            host.check_copy()
        })
        .await?;
        let version = self
            .source
            .current_release()
            .await?
            .ok_or(Reason::UpToDate)?;
        if version <= self.running {
            return Err(Reason::UpToDate);
        }
        let offer = self.source.offer(version, kind).await?;
        let checked = offer.clone();
        self.blocking(move |host| host.check_place(&checked))
            .await?;
        Ok(offer)
    }

    async fn fetch(self: &Arc<Self>, run: Run, offer: Arc<Offer>) -> Result<Vec<u8>, Reason> {
        // The offer may be hours old. A release that was withdrawn or replaced
        // since then must not be installed.
        if self.source.current_release().await? != Some(offer.version) {
            return Err(Reason::NotPublished);
        }
        let checked = Arc::clone(&offer);
        self.blocking(move |host| host.check_place(&checked))
            .await?;
        let file = self
            .source
            .package(&offer, |received| self.progress(run, received))
            .await?;
        self.blocking(move |host| {
            if !offer.kind.fits(&file) {
                return Err(Reason::BadFile);
            }
            host.verify(&offer, &file)?;
            Ok(file)
        })
        .await
    }

    /// The last checks and the installation itself.
    fn replace(&self, run: Run, offer: &Offer, file: &[u8]) -> Result<(), Reason> {
        self.host.settle();
        self.host.check_copy()?;
        self.host.check_place(offer)?;
        pass_gate_when_free(&self.host, Purpose::Install(run))?;
        self.host.install(offer, file)
    }

    async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&H) -> Result<T, Reason> + Send + 'static,
    ) -> Result<T, Reason> {
        let flow = Arc::clone(self);
        spawn_blocking(move || work(&flow.host))
            .await
            .unwrap_or(Err(Reason::InstallFailed))
    }

    fn attempt(self: &Arc<Self>, run: Run) -> Attempt<H> {
        Attempt {
            flow: Arc::clone(self),
            run,
            delivered: false,
        }
    }

    fn now(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn progress(&self, run: Run, bytes: u64) {
        let mut now = self.now();
        if now.run != run {
            return;
        }
        if let Phase::Downloading { received } = &mut now.phase {
            *received = bytes;
            if now.progress_published.elapsed() >= PROGRESS_INTERVAL {
                now.progress_published = Instant::now();
                self.host.publish(&self.describe(&now));
            }
        }
    }

    /// Moves `run` on to what its work resulted in, unless it has ended.
    fn advance(&self, run: Run, next: impl FnOnce(&mut Now) -> Result<Phase, Reason>) {
        let mut now = self.now();
        if now.run != run || matches!(now.phase, Phase::Resting(_)) {
            return;
        }
        match next(&mut now) {
            Ok(phase) => {
                now.phase = phase;
                self.host.publish(&self.describe(&now));
            }
            Err(reason) => self.rest(&mut now, Some(reason)),
        }
    }

    /// Ends the current run and lets an exam begin again.
    fn rest(&self, now: &mut Now, reason: Option<Reason>) {
        now.phase = Phase::Resting(reason);
        now.task = None;
        self.host.release(now.run);
        self.host.publish(&self.describe(now));
    }

    fn describe(&self, now: &Now) -> UpdateStatus {
        let offer = now.offer.as_deref();
        let (state, reason) = match &now.phase {
            Phase::Resting(None) if offer.is_some() => (State::Available, None),
            Phase::Resting(None) => (State::Idle, None),
            Phase::Resting(Some(reason)) => (reason.state(), Some(*reason)),
            Phase::Checking => (State::Checking, None),
            Phase::Downloading { .. } => (State::Downloading, None),
            Phase::Ready(_) => (State::Ready, None),
            Phase::Installing => (State::Installing, None),
        };
        UpdateStatus {
            version: offer.map(|offer| offer.version.to_string()),
            kind: offer.map(|offer| offer.kind),
            size_bytes: offer.map(|offer| offer.size),
            downloaded_bytes: match now.phase {
                Phase::Downloading { received } => Some(received),
                Phase::Ready(_) | Phase::Installing => offer.map(|offer| offer.size),
                Phase::Resting(_) | Phase::Checking => None,
            },
            ..UpdateStatus::bare(state, reason, self.running.to_string())
        }
    }
}

/// Blocks for up to [`BUSY_LIMIT`]. Only a moment of other work is waited for:
/// an exam or its setup is an answer.
fn pass_gate_when_free(host: &impl Host, purpose: Purpose) -> Result<(), Reason> {
    let deadline = Instant::now() + BUSY_LIMIT;
    loop {
        match host.pass_gate(purpose) {
            Err(Reason::BusyOther) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            answer => return answer,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{Reply, Server, PACKAGE_NAME};
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Where a test can make the host fail, wait or panic.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
    enum Step {
        Look,
        Start,
        CheckCopy,
        CheckPlace,
        Verify,
        Settle,
        InstallGate,
        Install,
    }

    enum Trouble {
        Fail(Reason),
        /// Fails until this moment.
        FailUntil(Instant, Reason),
        Panic,
        /// Runs at this step, on the thread of the work.
        Then(Box<dyn Fn() + Send + Sync>),
    }

    #[derive(Default)]
    struct FakeHost {
        trouble: Mutex<HashMap<Step, Trouble>>,
        steps: Mutex<Vec<Step>>,
        claim: Mutex<Option<Run>>,
        published: Mutex<Vec<UpdateStatus>>,
        restarted: AtomicBool,
    }

    impl FakeHost {
        fn step(&self, step: Step) -> Result<(), Reason> {
            self.steps.lock().unwrap().push(step);
            match self.trouble.lock().unwrap().get(&step) {
                None => Ok(()),
                Some(Trouble::Fail(reason)) => Err(*reason),
                Some(Trouble::FailUntil(end, reason)) if Instant::now() < *end => Err(*reason),
                Some(Trouble::FailUntil(..)) => Ok(()),
                Some(Trouble::Panic) => {
                    std::panic::resume_unwind(Box::new("a fault made by the test"))
                }
                Some(Trouble::Then(act)) => {
                    act();
                    Ok(())
                }
            }
        }
        fn did(&self, step: Step) -> bool {
            self.steps.lock().unwrap().contains(&step)
        }
    }

    impl Host for FakeHost {
        fn kind(&self) -> Result<Kind, Reason> {
            Ok(Kind::AppImage)
        }
        fn pass_gate(&self, purpose: Purpose) -> Result<(), Reason> {
            match purpose {
                Purpose::Look => self.step(Step::Look),
                Purpose::Start(run) => {
                    self.step(Step::Start)?;
                    *self.claim.lock().unwrap() = Some(run);
                    Ok(())
                }
                Purpose::Install(run) => {
                    assert_eq!(*self.claim.lock().unwrap(), Some(run));
                    self.step(Step::InstallGate)
                }
            }
        }
        fn release(&self, run: Run) {
            let mut claim = self.claim.lock().unwrap();
            if *claim == Some(run) {
                *claim = None;
            }
        }
        fn publish(&self, status: &UpdateStatus) {
            self.published.lock().unwrap().push(status.clone());
        }
        fn check_copy(&self) -> Result<(), Reason> {
            self.step(Step::CheckCopy)
        }
        fn check_place(&self, _: &Offer) -> Result<(), Reason> {
            self.step(Step::CheckPlace)
        }
        fn verify(&self, _: &Offer, file: &[u8]) -> Result<(), Reason> {
            assert_eq!(file, package());
            self.step(Step::Verify)
        }
        fn settle(&self) {
            let _ = self.step(Step::Settle);
        }
        fn install(&self, _: &Offer, file: &[u8]) -> Result<(), Reason> {
            assert_eq!(file, package());
            self.step(Step::Install)
        }
        fn restart(&self) {
            self.restarted.store(true, Ordering::SeqCst);
        }
    }

    fn package() -> Vec<u8> {
        let mut file = b"\x7fELF\x02\x01\x01\0AI\x02".to_vec();
        file.resize(200_000, 1);
        file
    }

    struct Setting {
        server: Server,
        flow: Arc<Flow<FakeHost>>,
    }

    /// Version 6.0.1 is running and the server offers `latest`.
    fn setting(latest: &str) -> Setting {
        let server = Server::start();
        server.offer(latest, &package());
        let flow = Flow::new(FakeHost::default(), server.source(), Release::new(6, 0, 1));
        Setting { server, flow }
    }

    impl Setting {
        fn trouble(&self, step: Step, trouble: Trouble) -> &Self {
            self.flow.host.trouble.lock().unwrap().insert(step, trouble);
            self
        }
        fn check(&self) -> UpdateStatus {
            tauri::async_runtime::block_on(self.flow.check())
        }
        /// Runs a download to its end.
        fn download(&self) -> UpdateStatus {
            self.flow.download();
            self.wait_while(State::Downloading)
        }
        fn wait_while(&self, state: State) -> UpdateStatus {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                let status = self.flow.status();
                if status.state != state {
                    return status;
                }
                assert!(Instant::now() < deadline, "still {state:?}");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        /// `None` when the installation worked, for then it does not return.
        fn install(&self) -> Option<UpdateStatus> {
            tauri::async_runtime::block_on(async {
                tokio::time::timeout(Duration::from_secs(4), self.flow.install())
                    .await
                    .ok()
            })
        }
        fn claimed(&self) -> bool {
            self.flow.host.claim.lock().unwrap().is_some()
        }
        fn package_path(&self) -> String {
            format!("/releases/download/v6.1.0/{PACKAGE_NAME}")
        }
    }

    fn outcome(status: &UpdateStatus) -> (State, Option<Reason>) {
        (status.state, status.reason)
    }

    #[test]
    fn an_update_goes_from_the_check_to_the_restart() {
        let setting = setting("6.1.0");
        let found = setting.check();
        assert_eq!(outcome(&found), (State::Available, None));
        assert_eq!(found.current, "6.0.1");
        assert_eq!(found.version.as_deref(), Some("6.1.0"));
        assert_eq!(found.kind, Some(Kind::AppImage));
        assert_eq!(found.size_bytes, Some(200_000));
        assert!(!setting.claimed(), "a check must not hold up an exam");

        assert_eq!(setting.flow.download().state, State::Downloading);
        assert!(setting.claimed());
        let ready = setting.wait_while(State::Downloading);
        assert_eq!(outcome(&ready), (State::Ready, None));
        assert_eq!(ready.downloaded_bytes, Some(200_000));
        assert!(setting.claimed());

        assert_eq!(setting.install(), None);
        assert!(setting.flow.host.restarted.load(Ordering::SeqCst));
        assert!(setting.claimed(), "no exam may begin in a closing app");
        assert_eq!(setting.flow.status().state, State::Installing);
        let steps = setting.flow.host.steps.lock().unwrap();
        assert_eq!(
            steps[steps.len() - 5..],
            [
                Step::Settle,
                Step::CheckCopy,
                Step::CheckPlace,
                Step::InstallGate,
                Step::Install
            ],
            "the gate is the last thing asked before the app is replaced"
        );
        let published = setting.flow.host.published.lock().unwrap();
        for state in [State::Checking, State::Available, State::Installing] {
            assert!(published.iter().any(|status| status.state == state));
        }
    }

    #[test]
    fn only_a_newer_version_is_offered() {
        for latest in ["6.0.1", "6.0.0", "5.99.99"] {
            let setting = setting(latest);
            assert_eq!(
                outcome(&setting.check()),
                (State::Idle, Some(Reason::UpToDate)),
                "{latest}"
            );
            assert_eq!(setting.flow.download().state, State::Idle);
            assert!(!setting.claimed());
        }
        assert_eq!(setting("6.0.2").check().state, State::Available);
    }

    #[test]
    fn a_copy_that_never_replaces_itself_asks_nobody() {
        struct Fixed;
        impl Host for Fixed {
            fn kind(&self) -> Result<Kind, Reason> {
                Err(Reason::UnsupportedPackage)
            }
            fn release(&self, _: Run) {}
            fn publish(&self, _: &UpdateStatus) {}
            fn pass_gate(&self, _: Purpose) -> Result<(), Reason> {
                unreachable!()
            }
            fn check_copy(&self) -> Result<(), Reason> {
                unreachable!()
            }
            fn check_place(&self, _: &Offer) -> Result<(), Reason> {
                unreachable!()
            }
            fn verify(&self, _: &Offer, _: &[u8]) -> Result<(), Reason> {
                unreachable!()
            }
            fn settle(&self) {
                unreachable!()
            }
            fn install(&self, _: &Offer, _: &[u8]) -> Result<(), Reason> {
                unreachable!()
            }
            fn restart(&self) {
                unreachable!()
            }
        }
        let server = Server::start();
        let flow = Flow::new(Fixed, server.source(), Release::new(6, 0, 1));
        let expected = (State::Unavailable, Some(Reason::UnsupportedPackage));
        tauri::async_runtime::block_on(async {
            assert_eq!(outcome(&flow.status()), expected);
            assert_eq!(outcome(&flow.check().await), expected);
            assert_eq!(outcome(&flow.download()), expected);
            assert_eq!(outcome(&flow.install().await), expected);
            assert_eq!(outcome(&flow.cancel()), expected);
        });
        assert_eq!(server.requests("/client/version"), 0);
    }

    #[test]
    fn a_refusal_before_the_download_claims_nothing() {
        for (step, reason, state) in [
            (Step::Look, Reason::BusyContest, State::Idle),
            (Step::CheckCopy, Reason::NotWritable, State::Unavailable),
            (Step::CheckPlace, Reason::SystemTooOld, State::Unavailable),
        ] {
            let setting = setting("6.1.0");
            setting.trouble(step, Trouble::Fail(reason));
            assert_eq!(outcome(&setting.check()), (state, Some(reason)));
            assert!(!setting.claimed());
        }
        let setting = setting("6.1.0");
        setting.trouble(Step::Start, Trouble::Fail(Reason::BusySetup));
        setting.check();
        assert_eq!(
            outcome(&setting.flow.download()),
            (State::Idle, Some(Reason::BusySetup))
        );
        assert_eq!(setting.server.requests(&setting.package_path()), 0);
    }

    #[test]
    fn a_refused_gate_can_be_tried_again() {
        let setting = setting("6.1.0");
        setting.check();
        setting.trouble(Step::Start, Trouble::Fail(Reason::BusyOther));
        assert_eq!(setting.flow.download().state, State::Idle);
        setting.flow.host.trouble.lock().unwrap().clear();
        assert_eq!(setting.download().state, State::Ready);
    }

    /// Home checks the computer when it opens, and holds the desktop for it.
    #[test]
    fn a_short_check_of_the_computer_costs_neither_the_offer_nor_the_download() {
        let setting = setting("6.1.0");
        let soon = || Trouble::FailUntil(Instant::now() + BUSY_LIMIT / 4, Reason::BusyOther);
        setting.trouble(Step::Look, soon());
        assert_eq!(setting.check().state, State::Available);
        assert_eq!(setting.download().state, State::Ready);
        setting.trouble(Step::InstallGate, soon());
        assert!(setting.install().is_none(), "the installation did not work");
        assert!(setting.flow.host.restarted.load(Ordering::SeqCst));
    }

    #[test]
    fn an_exam_is_not_waited_for_and_other_work_not_for_ever() {
        for (reason, waits) in [(Reason::BusyContest, false), (Reason::BusyOther, true)] {
            let setting = setting("6.1.0");
            setting.trouble(Step::Look, Trouble::Fail(reason));
            assert_eq!(setting.check().reason, Some(reason));
            // Counted, not timed: a busy computer is slow without waiting for anything.
            let steps = setting.flow.host.steps.lock().unwrap();
            let asked = steps.iter().filter(|step| **step == Step::Look).count();
            assert_eq!(asked > 1, waits, "{reason:?}: asked {asked} times");
        }
    }

    #[test]
    fn every_failure_gives_the_claim_back_and_installs_nothing() {
        for (step, reason) in [
            (Step::CheckPlace, Reason::NoSpace),
            (Step::Verify, Reason::BadFile),
            (Step::InstallGate, Reason::BusySetup),
            (Step::Install, Reason::Refused),
            (Step::Install, Reason::InstallFailed),
        ] {
            let setting = setting("6.1.0");
            setting.check();
            setting.trouble(step, Trouble::Fail(reason));
            let mut end = setting.download();
            if end.state == State::Ready {
                end = setting.install().expect("the installation did not work");
            }
            assert_eq!(end.reason, Some(reason));
            assert_eq!(end.state, reason.state());
            assert!(!setting.claimed(), "{step:?}");
            assert!(!setting.flow.host.restarted.load(Ordering::SeqCst));
            assert_eq!(setting.flow.host.did(Step::Install), step == Step::Install);
        }
    }

    #[test]
    fn a_fault_in_our_own_code_never_blocks_the_next_exam() {
        for step in [
            Step::CheckPlace,
            Step::Verify,
            Step::Settle,
            Step::InstallGate,
            Step::Install,
        ] {
            let setting = setting("6.1.0");
            setting.check();
            setting.trouble(step, Trouble::Panic);
            let mut end = setting.download();
            if end.state == State::Ready {
                end = setting.install().expect("the installation did not work");
            }
            assert_eq!(
                outcome(&end),
                (State::Failed, Some(Reason::InstallFailed)),
                "{step:?}"
            );
            assert!(!setting.claimed(), "{step:?}");
        }
    }

    /// The download has delivered its file but its task has not quite ended.
    /// Its guard must not end the installation that began meanwhile.
    #[test]
    fn an_installation_that_starts_at_once_keeps_its_claim() {
        for _ in 0..50 {
            let setting = setting("6.1.0");
            setting.check();
            setting.trouble(
                Step::Install,
                Trouble::Then(Box::new(|| std::thread::sleep(Duration::from_millis(5)))),
            );
            setting.flow.download();
            while setting.flow.status().state == State::Downloading {
                std::hint::spin_loop();
            }
            // A computer that stood still meanwhile ends the download itself.
            let status = setting.flow.status();
            assert_eq!(status.state, State::Ready, "{:?}", status.reason);
            let flow = Arc::clone(&setting.flow);
            let install = spawn(async move { flow.install().await });
            let deadline = Instant::now() + Duration::from_secs(20);
            while !setting.flow.host.restarted.load(Ordering::SeqCst) {
                assert!(setting.claimed(), "an exam could begin now");
                assert!(Instant::now() < deadline);
            }
            assert!(setting.claimed());
            assert_eq!(setting.flow.status().state, State::Installing);
            install.abort();
        }
    }

    #[test]
    fn a_release_withdrawn_after_the_check_is_not_downloaded() {
        let setting = setting("6.1.0");
        setting.check();
        setting
            .server
            .put("/client/version", Reply::body(r#"{"latest":"6.0.1"}"#));
        assert_eq!(setting.download().reason, Some(Reason::NotPublished));
        assert_eq!(setting.server.requests(&setting.package_path()), 0);
        assert!(!setting.claimed());
    }

    #[test]
    fn a_signed_file_of_another_kind_is_refused() {
        let setting = setting("6.1.0");
        setting.server.offer("6.1.0", b"MZ a Windows installer");
        setting.check();
        assert_eq!(setting.download().reason, Some(Reason::BadFile));
        assert!(!setting.flow.host.did(Step::Verify));
    }

    #[test]
    fn cancel_works_at_every_stage_before_the_installation() {
        let cancelled = (State::Idle, Some(Reason::Cancelled));

        // Nothing going on: nothing to cancel.
        let setting_now = setting("6.1.0");
        assert_eq!(outcome(&setting_now.flow.cancel()), (State::Idle, None));

        // While it asks the server.
        setting_now.server.put("/client/version", Reply::Silent);
        let flow = Arc::clone(&setting_now.flow);
        let check = std::thread::spawn(move || tauri::async_runtime::block_on(flow.check()));
        setting_now.wait_while(State::Idle);
        assert_eq!(outcome(&setting_now.flow.cancel()), cancelled);
        assert_eq!(outcome(&check.join().unwrap()), cancelled);

        // While it downloads.
        let setting_now = setting("6.1.0");
        setting_now.check();
        setting_now
            .server
            .put(&setting_now.package_path(), Reply::Crawl(package()));
        assert_eq!(setting_now.flow.download().state, State::Downloading);
        std::thread::sleep(Duration::from_millis(150));
        assert!(setting_now.claimed());
        assert_eq!(outcome(&setting_now.flow.cancel()), cancelled);
        assert!(!setting_now.claimed());

        // While it waits for the person. Afterwards the same update can be
        // started again, and the cancelled run changes nothing any more.
        let setting_now = setting("6.1.0");
        setting_now.check();
        assert_eq!(setting_now.download().state, State::Ready);
        assert_eq!(outcome(&setting_now.flow.cancel()), cancelled);
        assert!(!setting_now.claimed());
        assert_eq!(outcome(&setting_now.install().unwrap()), cancelled);
        assert!(!setting_now.flow.host.did(Step::Install));
        assert_eq!(setting_now.download().state, State::Ready);
        assert!(setting_now.claimed());
    }

    #[test]
    fn cancel_during_a_check_of_the_file_wins_over_its_result() {
        let setting = setting("6.1.0");
        setting.check();
        let (reached, at_verify) = std::sync::mpsc::channel();
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        let (reached, wait) = (Mutex::new(reached), Mutex::new(wait));
        setting.trouble(
            Step::Verify,
            Trouble::Then(Box::new(move || {
                reached.lock().unwrap().send(()).unwrap();
                let _ = wait.lock().unwrap().recv();
            })),
        );
        setting.flow.download();
        at_verify.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(setting.flow.cancel().reason, Some(Reason::Cancelled));
        go_on.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(setting.flow.status().reason, Some(Reason::Cancelled));
        assert!(!setting.claimed());
    }

    #[test]
    fn cancel_during_the_installation_changes_nothing() {
        let setting = setting("6.1.0");
        setting.check();
        setting.download();
        let flow = Arc::downgrade(&setting.flow);
        setting.trouble(
            Step::Install,
            Trouble::Then(Box::new(move || {
                let status = flow.upgrade().unwrap().cancel();
                assert_eq!(outcome(&status), (State::Installing, None));
            })),
        );
        assert_eq!(setting.install(), None);
        assert!(setting.claimed());
        assert!(setting.flow.host.restarted.load(Ordering::SeqCst));
    }

    #[test]
    fn a_second_command_never_starts_a_second_update() {
        let setting = setting("6.1.0");
        setting.check();
        setting
            .server
            .put(&setting.package_path(), Reply::Crawl(package()));
        setting.flow.download();
        assert_eq!(setting.flow.download().state, State::Downloading);
        assert_eq!(setting.check().state, State::Downloading);
        assert_eq!(setting.install().unwrap().state, State::Downloading);
        let starts = setting.flow.host.steps.lock().unwrap();
        assert_eq!(
            starts.iter().filter(|step| **step == Step::Start).count(),
            1
        );
    }

    #[test]
    fn progress_grows_and_comes_at_most_five_times_a_second() {
        let setting = setting("6.1.0");
        setting.check();
        setting
            .server
            .put(&setting.package_path(), Reply::Crawl(package()));
        let started = Instant::now();
        assert_eq!(setting.download().reason, Some(Reason::Timeout));
        let seconds = started.elapsed().as_secs_f64();
        let published = setting.flow.host.published.lock().unwrap();
        let progress: Vec<u64> = published
            .iter()
            .filter(|status| status.state == State::Downloading)
            .map(|status| status.downloaded_bytes.unwrap())
            .collect();
        assert!(progress.is_sorted());
        assert!(progress.len() > 2, "{progress:?}");
        assert!(progress.len() as f64 <= seconds * 5.0 + 1.0, "{progress:?}");
    }
}
