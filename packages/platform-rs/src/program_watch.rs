//! Which programs and windows staff are told about during an exam, decided without
//! an operating system, so that Windows, macOS and Linux say the same and every
//! host can test it.
//!
//! * `list`: the programs we know by name, with their names on each system.
//! * `access`: accessibility tools, which are never named.
//! * `event`: the text and the evidence of one event.
//! * Here: when something found is worth an event, and how often.
//!
//! One `Watch` lives for one exam. Each system looks every few seconds, says what it
//! found as `Sighting`s and which of its looks failed, and sends the events it gets
//! back. Nothing here shows the candidate anything or closes a program.
//!
//! Leave out of the sightings: our own windows, input methods, displays for volume and
//! brightness, permission prompts of the system, and programs of another account.
//! `Sighting::of` takes care of accessibility tools; who makes sightings in another way
//! asks `access::check` before `Sighting::unlisted`.

pub mod access;
pub mod event;
pub mod list;

use access::{Access, Proof};
use core_rs::exam::OpenProgram;
use event::{new_id, run_id, Evidence, Now, State};
use list::{Category, Listed, Named, System};
use std::collections::{HashMap, HashSet};

/// Where the windows of a program are. `Background`: it runs without one.
///
/// Which windows count: for `ai_tool`, `remote` and `recorder`, and for everything
/// in front of the exam, every visible one, whatever its style. For all others not
/// the tiny ones, tool windows and those a program hides itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Place {
    Background,
    /// There is a window, or this system cannot say whether there is one.
    Unknown,
    Minimised,
    OtherDesktop,
    Behind,
    /// It lies over the exam and does not have the keyboard.
    OnTop,
    /// It has the keyboard.
    Front,
}

impl Place {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Background => "background",
            Self::Unknown => "unknown",
            Self::Minimised => "minimised",
            Self::OtherDesktop => "other_desktop",
            Self::Behind => "behind",
            Self::OnTop => "on_top",
            Self::Front => "front",
        }
    }

    /// The other way round. Anything else is `Unknown`.
    pub fn from_word(word: &str) -> Self {
        [
            Self::Background,
            Self::Minimised,
            Self::OtherDesktop,
            Self::Behind,
            Self::OnTop,
            Self::Front,
        ]
        .into_iter()
        .find(|place| place.as_str() == word)
        .unwrap_or(Self::Unknown)
    }

    const fn before_the_exam(self) -> bool {
        matches!(self, Self::OnTop | Self::Front)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    #[default]
    Unknown,
}

impl Answer {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Yes => "yes",
            Self::No => "no",
            Self::Unknown => "unknown",
        }
    }

    /// Of two windows of one program: yes wins, then doubt.
    fn or(self, other: Self) -> Self {
        match (self, other) {
            (Self::Yes, _) | (_, Self::Yes) => Self::Yes,
            (Self::Unknown, _) | (_, Self::Unknown) => Self::Unknown,
            _ => Self::No,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Signature {
    Valid,
    Invalid,
    /// There is none.
    Missing,
    #[default]
    Unknown,
}

impl Signature {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Valid => "valid",
            Self::Invalid => "invalid",
            Self::Missing => "none",
            Self::Unknown => "unknown",
        }
    }
}

/// Something that helps people to see, hear, read, type or point. Staff never learn
/// which one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Helper {
    Known,
    Perhaps,
    /// A part of the desktop. It helps nobody in particular.
    System,
}

/// From this much of the exam on, in percent, a helper covers most of it.
const MOST_OF_THE_EXAM: u8 = 50;

/// One program in one look. Several processes or windows of it may be given one by
/// one; they are put together here.
#[derive(Clone, Debug)]
pub struct Sighting {
    listed: Option<&'static Listed>,
    helper: Option<Helper>,
    /// The same for this program in every look. Never sent.
    identity: String,
    name: String,
    pub place: Place,
    pub publisher: Option<String>,
    pub signature: Signature,
    pub over_exam: Answer,
    pub hidden_from_capture: Answer,
    pub click_through: Answer,
    /// How much of the exam window it covers, in percent.
    pub covers: Option<u8>,
    /// The name it shows, if that is not its own. Only for a program that has a
    /// window and whose signature was read.
    pub false_name: Option<String>,
    /// It was asked whether it has a window and did not answer. If nothing else shows
    /// one, what is known about its windows stays as it was, for this program only.
    pub no_answer: bool,
    /// Since when the exam is left for it, while no other entry says that it was left. The
    /// one about this program then weighs as much and ends with the leaving. Here and
    /// below `leaving` decides.
    pub(crate) left_at: Option<u64>,
    /// The leaving has an entry that covers what is seen here.
    pub(crate) told_as_leaving: bool,
}

impl Sighting {
    /// The right one of the others, in this order: a listed program, an accessibility
    /// tool, an unknown one. `identity` and `name` as in `unlisted`.
    pub fn of(
        system: System,
        named: &Named,
        proof: Proof,
        identity: impl Into<String>,
        name: &str,
        place: Place,
    ) -> Self {
        if let Some(listed) = list::find(system, named) {
            return Self::listed(listed, place);
        }
        match access::check(system, named, proof) {
            Access::Yes => Self::helper(identity, place),
            Access::Perhaps => Self::perhaps_helper(identity, place),
            Access::No | Access::False => Self::unlisted(identity, name, place),
        }
    }

    /// An accessibility tool or a helper of the system. It is nothing, unless it covers
    /// most of the exam or asks to be left out of recordings; then it is a note that
    /// does not say what it was.
    pub fn helper(identity: impl Into<String>, place: Place) -> Self {
        Self {
            helper: Some(Helper::Known),
            ..Self::new(None, identity.into(), String::new(), place)
        }
    }

    /// A part of the desktop: the same as `helper`, except that it does not weigh less
    /// than leaving the exam when it was left for it.
    pub fn part_of_the_system(identity: impl Into<String>, place: Place) -> Self {
        Self {
            helper: Some(Helper::System),
            ..Self::helper(identity, place)
        }
    }

    /// It may be one. The same note for every window over the exam.
    pub fn perhaps_helper(identity: impl Into<String>, place: Place) -> Self {
        Self {
            helper: Some(Helper::Perhaps),
            ..Self::new(None, identity.into(), String::new(), place)
        }
    }

    pub fn listed(listed: &'static Listed, place: Place) -> Self {
        Self::new(Some(listed), listed.key.into(), listed.name.into(), place)
    }

    /// `identity` tells it apart from others, such as its path. `name` is the signed
    /// product name or that of the file; a folder and an ending are cut off.
    pub fn unlisted(identity: impl Into<String>, name: &str, place: Place) -> Self {
        let file = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
        let ending = [".exe", ".app"].into_iter().find(|ending| {
            let start = file.len().saturating_sub(ending.len());
            start > 0
                && file
                    .get(start..)
                    .is_some_and(|end| end.eq_ignore_ascii_case(ending))
        });
        let name = &file[..file.len() - ending.map_or(0, str::len)];
        Self::new(None, identity.into(), readable(name).into(), place)
    }

    fn new(listed: Option<&'static Listed>, identity: String, name: String, place: Place) -> Self {
        Self {
            listed,
            helper: None,
            identity,
            name,
            place,
            publisher: None,
            signature: Signature::Unknown,
            over_exam: Answer::Unknown,
            hidden_from_capture: Answer::Unknown,
            click_through: Answer::Unknown,
            covers: None,
            false_name: None,
            no_answer: false,
            left_at: None,
            told_as_leaving: false,
        }
    }

    /// We know what it is, by more than its name.
    pub(crate) fn is_known(&self) -> bool {
        self.listed.is_some_and(|listed| listed.confirmed)
    }

    pub(crate) fn is_a_guess(&self) -> bool {
        self.listed.is_some_and(|listed| !listed.confirmed)
    }

    /// Staff do not learn what it was.
    pub(crate) fn may_help(&self) -> bool {
        self.helper.is_some()
    }

    pub(crate) fn is_same(&self, other: &Self) -> bool {
        self.identity == other.identity
    }

    pub(crate) fn in_a_sentence(&self) -> String {
        match self.listed {
            Some(_) => self.in_words(),
            None => format!("The program \"{}\"", self.name),
        }
    }

    /// What an entry about the leaving itself keeps about it.
    pub(crate) fn add_to(&self, evidence: &mut Evidence) {
        if !self.may_help() {
            evidence.extend(facts(&Episode::new(Kind::InFront, self.clone(), 0)));
        }
    }

    /// As it is written in a sentence.
    fn in_words(&self) -> String {
        match self.listed {
            Some(listed) if !listed.confirmed => format!("A program called \"{}\"", self.name),
            _ => self.name.clone(),
        }
    }

    fn category(&self) -> Category {
        self.listed
            .map_or(Category::Other, |listed| listed.category)
    }

    fn add(&mut self, other: Self) {
        self.place = self.place.max(other.place);
        self.over_exam = self.over_exam.or(other.over_exam);
        self.hidden_from_capture = self.hidden_from_capture.or(other.hidden_from_capture);
        self.click_through = self.click_through.or(other.click_through);
        self.covers = self.covers.max(other.covers);
        self.publisher = self.publisher.take().or(other.publisher);
        self.false_name = self.false_name.take().or(other.false_name);
        self.no_answer |= other.no_answer;
        self.left_at = self.left_at.or(other.left_at);
        self.told_as_leaving |= other.told_as_leaving;
        if self.signature == Signature::Unknown {
            self.signature = other.signature;
        }
    }

    /// Whether an episode of this kind goes on while the program looks like this.
    fn is(&self, kind: Kind) -> bool {
        let in_front = self.place.before_the_exam();
        if let Some(helper) = self.helper {
            let much = self.covers.is_some_and(|covers| covers >= MOST_OF_THE_EXAM)
                || self.hidden_from_capture == Answer::Yes;
            return kind == Kind::OverExam
                && in_front
                && self.over_exam != Answer::No
                && (much || helper == Helper::Perhaps);
        }
        let unlisted = self.listed.is_none();
        let false_name = unlisted && self.false_name.is_some();
        match kind {
            Kind::Open => {
                !unlisted && (self.place != Place::Background || self.category().works_unseen())
            }
            Kind::InFront => !unlisted && in_front,
            Kind::FalseName => false_name && self.place != Place::Background,
            Kind::OverExam => unlisted && !false_name && in_front,
            Kind::Hidden => {
                unlisted && !false_name && !in_front && self.hidden_from_capture == Answer::Yes
            }
        }
    }
}

/// The programs with a window that the candidate is asked to save and close before the
/// exam. Not those that have to be closed, which are asked for elsewhere, and none
/// because of a guessed name.
pub fn ask_to_close(found: impl IntoIterator<Item = Sighting>) -> Vec<OpenProgram> {
    let mut open: Vec<Sighting> = Vec::new();
    for one in found {
        let asked = |listed: &Listed| listed.confirmed && !listed.has_to_be_closed();
        if one.place == Place::Background || !one.listed.is_some_and(asked) {
            continue;
        }
        match open.iter_mut().find(|same| same.identity == one.identity) {
            Some(same) => same.add(one),
            None => open.push(one),
        }
    }
    let open_program = |one: Sighting| OpenProgram {
        category: one.category().as_str().into(),
        place: one.place.as_str().into(),
        over_exam: one.over_exam.as_str().into(),
        key: one.identity,
        program: one.name,
    };
    open.into_iter().map(open_program).collect()
}

/// What a system could not look at.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Check {
    /// Which programs have a window.
    Programs,
    /// What lies in front of the exam.
    WindowsAbove,
    /// Which windows ask to be left out of recordings.
    CaptureMark,
}

impl Check {
    const ALL: [Self; 3] = [Self::Programs, Self::WindowsAbove, Self::CaptureMark];

    const fn as_str(self) -> &'static str {
        match self {
            Self::Programs => "programs",
            Self::WindowsAbove => "windows_above",
            Self::CaptureMark => "capture_mark",
        }
    }

    const fn in_words(self) -> &'static str {
        match self {
            Self::Programs => "which programs have a window open",
            Self::WindowsAbove => "which windows are in front of the exam",
            Self::CaptureMark => "which windows ask to be left out of recordings",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    NotSupported,
    NotInThisBuild,
    PermissionMissing,
    StartFailed,
    TimedOut,
    StoppedAnswering,
    Unknown,
}

impl Reason {
    const fn as_str(self) -> &'static str {
        match self {
            Self::NotSupported => "not_supported",
            Self::NotInThisBuild => "not_in_this_build",
            Self::PermissionMissing => "permission_missing",
            Self::StartFailed => "start_failed",
            Self::TimedOut => "timed_out",
            Self::StoppedAnswering => "stopped_answering",
            Self::Unknown => "unknown",
        }
    }

    /// This computer will never be able to do it.
    const fn for_good(self) -> bool {
        matches!(self, Self::NotSupported | Self::NotInThisBuild)
    }
}

/// One look. A check that is not named here worked.
#[derive(Clone, Debug, Default)]
pub struct Look {
    pub found: Vec<Sighting>,
    pub failed: Vec<(Check, Reason)>,
}

impl Look {
    /// This time, not for good.
    pub(crate) fn failed_now(&self, check: Check) -> bool {
        let failed = |(one, reason): &(Check, Reason)| *one == check && !reason.for_good();
        self.failed.iter().any(failed)
    }
}

#[derive(Clone, Debug)]
pub struct Event {
    pub kind: &'static str,
    /// What staff read.
    pub detail: String,
    /// The same facts, with `severity`.
    pub evidence: Evidence,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Kind {
    Open,
    InFront,
    OverExam,
    Hidden,
    FalseName,
}

impl Kind {
    const ALL: [Self; 5] = [
        Self::Open,
        Self::InFront,
        Self::OverExam,
        Self::Hidden,
        Self::FalseName,
    ];

    const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "program_open",
            Self::InFront => "program_in_front",
            Self::OverExam => "unknown_window_over_exam",
            Self::Hidden => "window_hidden_from_capture",
            Self::FalseName => "program_with_false_name",
        }
    }

    const fn check(self) -> Check {
        match self {
            Self::Open | Self::FalseName => Check::Programs,
            Self::InFront | Self::OverExam => Check::WindowsAbove,
            Self::Hidden => Check::CaptureMark,
        }
    }
}

/// How the candidate was asked to close a program before the exam.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Asked {
    AskedToClose,
    /// The candidate let the app ask the program.
    CloseRequested,
    CouldNotClose,
}

impl Asked {
    const fn as_str(self) -> &'static str {
        match self {
            Self::AskedToClose => "asked_to_close",
            Self::CloseRequested => "close_requested",
            Self::CouldNotClose => "could_not_close",
        }
    }
}

const GONE_AFTER_MS: u64 = 60_000;
pub(crate) const IN_FRONT_MS: u64 = 3_000;
const FAILED_LOOKS: u32 = 3;
const FAILED_MS: u64 = 30_000;
const EPISODES: u32 = 5;
const EVENTS_PER_KIND: u32 = 40;
/// The contract allows 300; the rest is for the few about our own checks.
const EVENTS: u32 = 260;
/// Kept free for what is critical, of both numbers.
const KEPT_FREE: u32 = 10;

struct Episode {
    id: String,
    kind: Kind,
    latest: Sighting,
    /// How the candidate was asked before the exam, and how often.
    asked: Option<(Asked, u32)>,
    began: u64,
    /// Since when it has been there without a gap, and the last look that saw it.
    stretch: u64,
    seen: u64,
    /// Time in the stretches before this one.
    lasted: u64,
    times: u32,
    looks: u32,
    /// The first good look in a row that did not see it.
    missed: Option<u64>,
    told: bool,
    /// What its start weighed.
    weight: &'static str,
    /// Over a limit: followed, but nothing is sent.
    silent: bool,
    /// It stands in for the leaving, and ends with it.
    of_leaving: bool,
}

impl Episode {
    fn new(kind: Kind, latest: Sighting, now: u64) -> Self {
        Self {
            id: new_id(12),
            kind,
            latest,
            asked: None,
            began: now,
            stretch: now,
            seen: now,
            lasted: 0,
            times: 1,
            looks: 0,
            missed: None,
            told: false,
            weight: "info",
            silent: false,
            of_leaving: false,
        }
    }

    fn see(&mut self, latest: Sighting, now: u64) {
        if self.missed.take().is_some() {
            self.times += 1;
            self.lasted += self.seen - self.stretch;
            self.stretch = now;
        }
        self.latest = latest;
        self.looks += 1;
        self.seen = now;
    }

    fn lasted_ms(&self) -> u64 {
        self.lasted + (self.seen - self.stretch)
    }

    fn has_to_be_told(&self) -> bool {
        !self.told
            && match self.kind {
                // In front all the time, that says more than being open.
                Kind::Open => self.looks >= 2 && !self.latest.place.before_the_exam(),
                Kind::InFront => self.lasted_ms() >= IN_FRONT_MS,
                _ => self.looks >= 3,
            }
    }

    /// Of its start.
    fn severity(&self) -> &'static str {
        let listed = self.latest.listed;
        // A guessed name may belong to another program.
        if listed.is_some_and(|it| !it.confirmed) || self.latest.helper == Some(Helper::Known) {
            return "info";
        }
        match self.kind {
            Kind::OverExam if self.latest.left_at.is_some() => "warning",
            _ if self.latest.helper.is_some() => "info",
            Kind::InFront if self.latest.category().works_unseen() => "critical",
            Kind::InFront | Kind::FalseName => "warning",
            Kind::Open if self.asked.is_none() && listed.is_some_and(|it| it.made_to_hide) => {
                "warning"
            }
            Kind::OverExam if self.latest.hidden_from_capture == Answer::Yes => "warning",
            _ => "info",
        }
    }
}

/// How long a check really looked during the exam, for `check_coverage`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Coverage {
    pub check: &'static str,
    /// Seconds covered by looks that worked, and those it should have looked.
    pub ran: u64,
    pub of: u64,
    /// Why it failed the last time.
    pub reason: Option<&'static str>,
}

#[derive(Clone, Copy, Default)]
struct Looked {
    ran_ms: u64,
    reason: Option<Reason>,
}

/// A good look covers at most this much of the time before it: three of the longest
/// pauses there are between two looks.
const LOOK_COVERS_MS: u64 = 3 * 5_000;

struct Failure {
    id: String,
    began: u64,
    seen: u64,
    looks: u32,
    told: bool,
}

/// A program that does not say whether it has a window.
struct Silent {
    since: u64,
    looks: u32,
}

/// What one exam has seen so far.
#[derive(Default)]
pub struct Watch {
    episodes: HashMap<(String, Kind), Episode>,
    /// Episodes told so far, by program.
    told: HashMap<(String, Kind), u32>,
    failures: HashMap<Check, Failure>,
    failures_told: HashMap<Check, u32>,
    silent: HashMap<String, Silent>,
    silent_told: HashSet<String>,
    never: HashSet<Check>,
    limits_told: HashSet<Check>,
    events_of: HashMap<&'static str, u32>,
    events: u32,
    other_account_told: bool,
    /// From the setup, when there was no session yet that could take them.
    waiting: Vec<Event>,
    looked: HashMap<Check, Looked>,
    /// Listed programs told with weight, for as long as they are there.
    told_with_weight: HashSet<String>,
    /// The first and the last look of the exam since it was entered.
    since: Option<(u64, u64)>,
    /// How long it was open before that, if it was left and entered again.
    earlier_ms: u64,
}

impl Watch {
    pub fn new() -> Self {
        Self::default()
    }

    /// The candidate was asked to close it before the exam and goes on although it is
    /// still there. The note comes with the first look of the exam; if the program
    /// stays, it is the same episode.
    pub fn goes_on_with(&mut self, program: Sighting, asked: Asked, tries: u32, now: Now) {
        let key = (program.identity.clone(), Kind::Open);
        if self.episodes.contains_key(&key) || !program.is(Kind::Open) {
            return;
        }
        let mut episode = Episode::new(Kind::Open, program, now.steady_ms);
        episode.asked = Some((asked, tries));
        let mut events = Vec::new();
        self.start(&mut episode, now, &mut events);
        self.waiting.append(&mut events);
        self.episodes.insert(key, episode);
    }

    /// Look once during the exam. Returns what has to be sent now.
    pub fn look(&mut self, look: Look, now: Now) -> Vec<Event> {
        let mut events = std::mem::take(&mut self.waiting);
        let (first, last) = self.since.unwrap_or((now.steady_ms, now.steady_ms));
        self.since = Some((first, now.steady_ms));
        for check in Check::ALL {
            let failed = look.failed.iter().find(|(failed, _)| *failed == check);
            let failed = failed.map(|(_, reason)| *reason);
            let looked = self.looked.entry(check).or_default();
            match failed {
                Some(_) => looked.reason = failed,
                None => looked.ran_ms += (now.steady_ms - last).min(LOOK_COVERS_MS),
            }
            self.checked(check, failed, now, &mut events);
        }
        let mut found: HashMap<String, Sighting> = HashMap::new();
        for one in look.found {
            match found.get_mut(&one.identity) {
                Some(same) => same.add(one),
                None => drop(found.insert(one.identity.clone(), one)),
            }
        }
        // In a fixed order, so that a limit always meets the same program.
        let mut found: Vec<Sighting> = found.into_values().collect();
        found.sort_by(|a, b| a.identity.cmp(&b.identity));

        // A failed look neither starts nor ends anything. Where windows can never be
        // seen, the programs that work without one are still looked for, and a window
        // that shows all the same (XWayland on a Wayland desktop) counts.
        let blind = |kind: Kind, program: &Sighting| {
            look.failed.iter().any(|(check, reason)| {
                let unseen = kind == Kind::Open && program.category().works_unseen();
                let seen = !matches!(program.place, Place::Background | Place::Unknown);
                *check == kind.check() && !((unseen || seen) && reason.for_good())
            })
        };
        let mut silent = found.clone();
        silent.retain(|one| one.no_answer && !one.is(Kind::Open) && !blind(Kind::Open, one));
        self.did_not_answer(&silent, now, &mut events);
        let unclear = |program: &str, kind: Kind| {
            kind.check() == Check::Programs && silent.iter().any(|one| one.identity == program)
        };
        for kind in Kind::ALL {
            for program in found.iter().filter(|program| program.is(kind)) {
                // Lay over the exam before that, and has an entry which goes on.
                let key = (program.identity.clone(), kind);
                let goes_on = || self.episodes.get(&key).is_some_and(|it| it.told);
                let new = matches!(kind, Kind::InFront | Kind::OverExam) && !goes_on();
                let covered = program.told_as_leaving && new;
                if !covered && !blind(kind, program) {
                    self.see(kind, program, now, &mut events);
                }
            }
        }
        let missing: Vec<(String, Kind)> = self
            .episodes
            .iter()
            .filter(|((program, kind), episode)| {
                episode.seen != now.steady_ms
                    && !blind(*kind, &episode.latest)
                    && !unclear(program, *kind)
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in missing {
            self.miss(&key, now, &mut events);
        }
        let episodes = &self.episodes;
        self.told_with_weight
            .retain(|program| episodes.keys().any(|(identity, _)| identity == program));
        events
    }

    /// Whether an entry about what has the keyboard stands in for the leaving. It weighs
    /// as much then. Only what helps people is never more than a note.
    pub(crate) fn stands_in(&self) -> StandsIn {
        let all = self.episodes.values().filter(|episode| {
            episode.of_leaving && episode.missed.is_none() && episode.latest.place == Place::Front
        });
        let one = |episode: &Episode| {
            let latest = &episode.latest;
            let weighs = match episode.kind {
                Kind::InFront => latest.is_known(),
                _ => episode.weight != "info" || latest.helper == Some(Helper::Known),
            };
            match episode.told {
                _ if !weighs => StandsIn::No,
                true if !episode.silent => StandsIn::Does,
                false if self.has_room(episode, 2) => StandsIn::Will,
                _ => StandsIn::No,
            }
        };
        all.map(one).max().unwrap_or(StandsIn::No)
    }

    /// The leaving is over, and so is what stood in for it. What had no entry yet has one
    /// as the leaving.
    pub(crate) fn exam_is_back(
        &mut self,
        at: u64,
        ended_by: &str,
        now: Now,
        events: &mut Vec<Event>,
    ) {
        let over = self.episodes.iter().filter(|(_, it)| it.of_leaving);
        let mut over: Vec<_> = over.map(|(key, _)| key.clone()).collect();
        over.sort_by(|a, b| (&a.0, a.1.as_str()).cmp(&(&b.0, b.1.as_str())));
        for key in over {
            let Some(mut episode) = self.episodes.remove(&key).filter(|it| it.told) else {
                continue;
            };
            if episode.missed.is_none() {
                episode.seen = at.max(episode.stretch);
            }
            self.end(episode, ended_by, now, events);
        }
    }

    /// The whole entry about a leaving that was over before the program had one. None if
    /// we do not know it well enough or have told enough about it.
    pub(crate) fn short_leaving(
        &mut self,
        program: &Sighting,
        short: Short,
        now: Now,
        events: &mut Vec<Event>,
    ) -> Option<Event> {
        let mut episode = Episode::new(Kind::InFront, program.clone(), short.began);
        if !program.is_known() || !self.room(&episode, 1, now, events) {
            return None;
        }
        episode.times = short.times;
        self.told_with_weight.insert(program.identity.clone());
        let mut evidence = facts(&episode);
        evidence.insert("seconds".into(), short.secs.into());
        evidence.insert("times".into(), short.times.into());
        if let Some(ended_by) = short.ended_by {
            evidence.insert("ended_by".into(), ended_by.into());
        }
        let sentence = end_sentence(&episode, "closed", short.secs);
        let mark = Mark {
            at: short.began,
            ..Mark::single(&episode.id, now)
        };
        // As much as the leaving, whatever the program is.
        let kind = episode.kind.as_str();
        Some(event(kind, "warning", &sentence, evidence, mark))
    }

    /// Those of these names of programs that have to be closed about which staff have
    /// been told here, as a warning or more, since they were opened.
    pub fn told_with_weight(&self, system: System, names: &[String]) -> Vec<String> {
        let told = |name: &&String| {
            // As in "Pluely (running as Calendar Notes)".
            let own = name.split(" (running as ").next().unwrap_or(name);
            let named = Named {
                names: vec![own],
                ..Default::default()
            };
            let found = list::find(system, &named).map(|listed| listed.key);
            self.told_with_weight.iter().any(|key| {
                let same = |listed: &Listed| list::plain(listed.name) == list::plain(own);
                found == Some(key.as_str()) || list::by_key(key).is_some_and(same)
            })
        };
        names.iter().filter(told).cloned().collect()
    }

    fn see(&mut self, kind: Kind, program: &Sighting, now: Now, events: &mut Vec<Event>) {
        let key = (program.identity.clone(), kind);
        let mut episode = self
            .episodes
            .remove(&key)
            .unwrap_or_else(|| Episode::new(kind, program.clone(), now.steady_ms));
        if let Some(left_at) = program.left_at.filter(|_| !episode.told) {
            episode.of_leaving = true;
            if episode.looks == 0 {
                (episode.began, episode.stretch) = (left_at, left_at);
            }
        }
        episode.see(program.clone(), now.steady_ms);
        if episode.has_to_be_told() {
            self.start(&mut episode, now, events);
        }
        self.episodes.insert(key, episode);
    }

    fn miss(&mut self, key: &(String, Kind), now: Now, events: &mut Vec<Event>) {
        let Some(episode) = self.episodes.get_mut(key) else {
            return;
        };
        let missed = *episode.missed.get_or_insert(now.steady_ms);
        // Seen in passing.
        let nothing = !episode.told && episode.kind != Kind::InFront;
        if nothing || now.steady_ms - missed >= GONE_AFTER_MS {
            if let Some(episode) = self.episodes.remove(key) {
                self.end(episode, "closed", now, events);
            }
        }
    }

    /// The exam is over: closes everything that is still open.
    pub fn finish(&mut self, now: Now) -> Vec<Event> {
        let mut events = std::mem::take(&mut self.waiting);
        // Whoever comes back is not missed in between.
        if let Some((first, _)) = self.since.take() {
            self.earlier_ms += now.steady_ms - first;
        }
        let mut open: Vec<_> = self.episodes.drain().collect();
        open.sort_by(|(a, _), (b, _)| (&a.0, a.1.as_str()).cmp(&(&b.0, b.1.as_str())));
        for (_, mut episode) in open {
            // As the page does it: what a look has seen lately is still there.
            let lately = now.steady_ms - episode.seen <= LOOK_COVERS_MS;
            let ended_by = match episode.missed {
                Some(_) => "closed",
                None if lately => "exam_end",
                None => "unknown",
            };
            if ended_by == "exam_end" && episode.told {
                episode.seen = now.steady_ms;
            }
            self.end(episode, ended_by, now, &mut events);
        }
        for check in Check::ALL {
            self.checked(check, None, now, &mut events);
        }
        events
    }

    /// How long each check has looked since the first look of this exam.
    pub fn coverage(&self, now: Now) -> Vec<Coverage> {
        if self.looked.is_empty() {
            return Vec::new();
        }
        let lasts = self.since.map_or(0, |(first, _)| now.steady_ms - first);
        let line = |check: Check| {
            let looked = self.looked.get(&check).copied().unwrap_or_default();
            Coverage {
                check: check.as_str(),
                ran: looked.ran_ms / 1_000,
                of: (self.earlier_ms + lasts) / 1_000,
                reason: looked.reason.map(Reason::as_str),
            }
        };
        Check::ALL.into_iter().map(line).collect()
    }

    /// The app itself ended a program, and it is gone.
    pub fn closed_by_app(&mut self, program: Sighting, now: Now) -> Vec<Event> {
        let mut events = Vec::new();
        if program.helper.is_some() {
            return events;
        }
        let key = (program.identity.clone(), Kind::Open);
        match self.episodes.remove(&key) {
            Some(episode) if episode.told => self.end(episode, "app", now, &mut events),
            _ => {
                let episode = Episode::new(Kind::Open, program, now.steady_ms);
                if self.room(&episode, 1, now, &mut events) {
                    let mut evidence = facts(&episode);
                    evidence.insert("action".into(), "closed_by_app".into());
                    let sentence =
                        format!("{} was closed by the exam app.", episode.latest.in_words());
                    let kind = Kind::Open.as_str();
                    let id = episode.id;
                    events.push(event(
                        kind,
                        "info",
                        &sentence,
                        evidence,
                        Mark::single(&id, now),
                    ));
                }
            }
        }
        events
    }

    /// Somebody else is signed in on this computer as well. Told once.
    pub fn other_account_signed_in(&mut self, now: Now) -> Option<Event> {
        if std::mem::replace(&mut self.other_account_told, true) {
            return None;
        }
        Some(event(
            "other_account_signed_in",
            "info",
            "A second account is signed in on this computer. We do not look at its programs.",
            Evidence::new(),
            Mark::single(&new_id(12), now),
        ))
    }

    fn start(&mut self, episode: &mut Episode, now: Now, events: &mut Vec<Event>) {
        episode.told = true;
        episode.weight = episode.severity();
        // Its end belongs to it.
        episode.silent = !self.room(episode, 2, now, events);
        if !episode.silent {
            if episode.latest.listed.is_some() && episode.severity() != "info" {
                self.told_with_weight
                    .insert(episode.latest.identity.clone());
            }
            let sentence = start_sentence(episode);
            events.push(event(
                episode.kind.as_str(),
                episode.severity(),
                &sentence,
                facts(episode),
                Mark {
                    episode: &episode.id,
                    state: State::Start,
                    now,
                    at: episode.began,
                },
            ));
        }
    }

    fn end(&mut self, episode: Episode, ended_by: &str, now: Now, events: &mut Vec<Event>) {
        // It was in front, but not long enough for a start.
        let short = !episode.told && episode.kind == Kind::InFront;
        let send = match short {
            true => self.room(&episode, 1, now, events),
            false => episode.told && !episode.silent,
        };
        if !send {
            return;
        }
        let secs = (episode.lasted_ms() / 1_000).max(1);
        let mut evidence = facts(&episode);
        evidence.insert("seconds".into(), secs.into());
        evidence.insert("times".into(), episode.times.into());
        let (state, sentence, at) = if short {
            (State::Single, start_sentence(&episode), episode.began)
        } else {
            evidence.insert("ended_by".into(), ended_by.into());
            let sentence = end_sentence(&episode, ended_by, secs);
            (State::End, sentence, episode.seen)
        };
        let kind = episode.kind.as_str();
        let mark = Mark {
            episode: &episode.id,
            state,
            now,
            at,
        };
        events.push(event(kind, "info", &sentence, evidence, mark));
    }

    /// Whether so many events more may be sent about this program.
    fn has_room(&self, episode: &Episode, events: u32) -> bool {
        let kind = episode.kind;
        let critical = episode.severity() == "critical";
        let kept = match critical {
            true => 0,
            false => KEPT_FREE,
        };
        let kept_of_kind = match kind {
            Kind::InFront => kept,
            _ => 0,
        };
        let of_kind = self.events_of.get(kind.as_str()).copied().unwrap_or(0);
        let told = self.told.get(&(episode.latest.identity.clone(), kind));
        told.copied().unwrap_or(0) < EPISODES
            && of_kind + events <= EVENTS_PER_KIND - kept_of_kind
            && self.events + events <= EVENTS - kept
    }

    /// The same, and books them.
    fn room(&mut self, episode: &Episode, events: u32, now: Now, out: &mut Vec<Event>) -> bool {
        let kind = episode.kind;
        let room = self.has_room(episode, events);
        if room {
            let key = (episode.latest.identity.clone(), kind);
            *self.told.entry(key).or_default() += 1;
            self.events += events;
            *self.events_of.entry(kind.as_str()).or_default() += events;
        } else if self.limits_told.insert(kind.check()) {
            let mut evidence = Evidence::new();
            evidence.insert("check".into(), kind.check().as_str().into());
            evidence.insert("reason".into(), "limit_reached".into());
            out.push(event(
                "check_unavailable",
                "info",
                "There were very many entries of this kind, so not all of them are listed.",
                evidence,
                Mark::single(&new_id(12), now),
            ));
        }
        room
    }

    /// Follows the programs that did not say whether they have a window. Told once each,
    /// after as long as for a check that fails.
    fn did_not_answer(&mut self, silent: &[Sighting], now: Now, out: &mut Vec<Event>) {
        self.silent
            .retain(|program, _| silent.iter().any(|one| one.identity == *program));
        for one in silent {
            let state = self.silent.entry(one.identity.clone()).or_insert(Silent {
                since: now.steady_ms,
                looks: 0,
            });
            state.looks += 1;
            let long = now.steady_ms - state.since >= FAILED_MS;
            if state.looks < FAILED_LOOKS
                || !long
                || self.silent_told.len() >= EPISODES as usize
                || !self.silent_told.insert(one.identity.clone())
            {
                continue;
            }
            let mut evidence = Evidence::new();
            evidence.insert("check".into(), Check::Programs.as_str().into());
            evidence.insert("reason".into(), "cannot_tell".into());
            // It may only run in the background, and staff are not told what does. So it
            // is named only when they have already read that it was open.
            let known = (one.identity.clone(), Kind::Open);
            let who = if self.episodes.contains_key(&known) {
                evidence.insert("program".into(), one.name.clone().into());
                if let Some(listed) = one.listed {
                    evidence.insert("key".into(), listed.key.into());
                }
                one.in_words()
            } else {
                "A program".into()
            };
            let sentence = format!(
                "{who} did not tell us whether it has a window open. This says nothing about the candidate."
            );
            out.push(event(
                "check_unavailable",
                "info",
                &sentence,
                evidence,
                Mark::single(&new_id(12), now),
            ));
        }
    }

    /// Follows whether a check works. `None`: it did.
    fn checked(&mut self, check: Check, failed: Option<Reason>, now: Now, out: &mut Vec<Event>) {
        let mut evidence = Evidence::new();
        evidence.insert("check".into(), check.as_str().into());
        let kind = "check_unavailable";
        let Some(reason) = failed else {
            let Some(failure) = self.failures.remove(&check).filter(|failure| failure.told) else {
                return;
            };
            let secs = (now.steady_ms - failure.began) / 1_000;
            evidence.insert("seconds".into(), secs.into());
            let sentence = format!(
                "For {} we could not see {}. This says nothing about the candidate.",
                in_words(secs),
                check.in_words()
            );
            let mark = Mark {
                state: State::End,
                ..Mark::single(&failure.id, now)
            };
            out.push(event(kind, "info", &sentence, evidence, mark));
            return;
        };
        evidence.insert("reason".into(), reason.as_str().into());
        if reason.for_good() {
            if self.never.insert(check) {
                let sentence = format!(
                    "This computer does not let us see {}. This says nothing about the candidate.",
                    check.in_words()
                );
                let id = new_id(12);
                out.push(event(
                    kind,
                    "info",
                    &sentence,
                    evidence,
                    Mark::single(&id, now),
                ));
            }
            return;
        }
        let failure = self.failures.entry(check).or_insert_with(|| Failure {
            id: new_id(12),
            began: now.steady_ms,
            seen: now.steady_ms,
            looks: 0,
            told: false,
        });
        failure.looks += 1;
        failure.seen = now.steady_ms;
        let long = failure.seen - failure.began >= FAILED_MS;
        let told = self.failures_told.entry(check).or_default();
        if !failure.told && failure.looks >= FAILED_LOOKS && long && *told < EPISODES {
            failure.told = true;
            *told += 1;
            let sentence = format!(
                "We cannot see {} at the moment. This says nothing about the candidate.",
                check.in_words()
            );
            let mark = Mark {
                episode: &failure.id,
                state: State::Start,
                now,
                at: failure.began,
            };
            out.push(event(kind, "info", &sentence, evidence, mark));
        }
    }
}

/// Something staff can read in a sentence, also for a program with a blank name.
fn readable(name: &str) -> &str {
    match list::is_blank(name) {
        true => "(no readable name)",
        false => name,
    }
}

/// The fields about the program itself.
fn facts(episode: &Episode) -> Evidence {
    let program = &episode.latest;
    let mut evidence = Evidence::new();
    let mut add = |name: &str, value: &str| evidence.insert(name.into(), value.into());
    // Who made a helper would say what it is.
    if program.helper.is_none() {
        add("program", &program.name);
        if let Some(listed) = program.listed {
            add("key", listed.key);
        }
        add(
            "publisher",
            program.publisher.as_deref().unwrap_or("unknown"),
        );
        add("signature", program.signature.as_str());
    }
    add("category", program.category().as_str());
    // Staff look at such a tool also when it only runs. Not because of a guessed name.
    if program.helper.is_none() && program.is_known() {
        if let Some(true) = program.listed.map(|listed| listed.made_to_hide) {
            add("made_to_hide", "yes");
        }
    }
    add("place", program.place.as_str());
    add(
        "phase",
        if episode.asked.is_some() {
            "entry"
        } else {
            "exam"
        },
    );
    add(
        "action",
        episode.asked.map_or("none", |(asked, _)| asked.as_str()),
    );
    if let Some((_, tries)) = episode.asked {
        evidence.insert("tries".into(), tries.into());
    }
    if episode.kind != Kind::Open {
        let over_exam = match program.place {
            Place::OnTop => Answer::Yes,
            _ => program.over_exam,
        };
        for (name, answer) in [
            ("over_exam", over_exam),
            ("hidden_from_capture", program.hidden_from_capture),
            ("click_through", program.click_through),
        ] {
            evidence.insert(name.into(), answer.as_str().into());
        }
        if let Some(covers) = program.covers {
            evidence.insert("covers".into(), covers.min(100).into());
        }
    }
    if let (Kind::FalseName, Some(shown)) = (episode.kind, &program.false_name) {
        evidence.insert("shown_name".into(), readable(shown).into());
    }
    evidence
}

fn start_sentence(episode: &Episode) -> String {
    if episode.latest.helper.is_some() {
        return format!("{}.", access::NEUTRAL);
    }
    let name = &match episode.kind {
        Kind::Open | Kind::InFront => episode.latest.in_words(),
        _ => episode.latest.name.clone(),
    };
    let place = episode.latest.place;
    match episode.kind {
        Kind::Open => {
            let how = match place {
                Place::Background => {
                    "runs in the background. We do not know whether it was used"
                }
                Place::Minimised => "is open and minimised",
                Place::OtherDesktop => "is open on another desktop",
                Place::Behind => "has a window open behind the exam",
                Place::Unknown if episode.latest.category().works_unseen() => {
                    "is running. We do not know whether it was used"
                }
                _ => "has a window open",
            };
            match episode.asked {
                Some((Asked::CouldNotClose, _)) => {
                    format!("{name} {how}. It could not be closed before the exam.")
                }
                Some(_) => format!("{name} {how}. The candidate was asked to close it before the exam."),
                None => format!("{name} {how}."),
            }
        }
        Kind::InFront if place == Place::OnTop => {
            format!("{name} lay on top of the exam. What was in it is not known.")
        }
        Kind::InFront => format!("{name} was in front of the exam. What was on it is not known."),
        // It has the keyboard, but its window lies somewhere else.
        Kind::OverExam if place == Place::Front && episode.latest.over_exam == Answer::No => {
            format!("The program \"{name}\" was active instead of the exam. This may be harmless.")
        }
        Kind::OverExam => format!(
            "A window of the program \"{name}\" stayed in front of the exam. This may be harmless."
        ),
        Kind::Hidden => format!(
            "The program \"{name}\" has a window that asks to be left out of recordings. This may be harmless."
        ),
        Kind::FalseName => format!(
            "The program \"{name}\" shows itself as another program than its signature or its folder says."
        ),
    }
}

/// The page says the same about its own checks.
const NOBODY_KNOWS: &str = "The last looks did not work, so nobody knows how it ended.";

fn end_sentence(episode: &Episode, ended_by: &str, secs: u64) -> String {
    let name = &match episode.kind {
        Kind::Open | Kind::InFront => episode.latest.in_words(),
        _ => episode.latest.name.clone(),
    };
    let time = in_words(secs);
    let often = match episode.times {
        1 => String::new(),
        times => format!(", {times} times"),
    };
    let known = match (episode.kind, ended_by) {
        _ if episode.latest.helper.is_some() => {
            format!("{} for {time}{often}.", access::NEUTRAL)
        }
        (_, "app") => format!("{name} was closed by the exam app."),
        (Kind::InFront, _) => format!(
            "{name} was in front of the exam or on top of it for {time}{often}. What was on it is not known."
        ),
        (Kind::OverExam, _) if episode.latest.over_exam == Answer::No => {
            format!("The program \"{name}\" was active instead of the exam for {time}{often}.")
        }
        (Kind::OverExam, _) => {
            format!("A window of the program \"{name}\" was in front of the exam for {time}{often}.")
        }
        (Kind::Hidden | Kind::FalseName, _) => {
            format!("The program \"{name}\" had this window for {time}{often}.")
        }
        (Kind::Open, "exam_end") => {
            format!("{name} was still open when the exam ended, after {time}{often}.")
        }
        (Kind::Open, _) => format!("{name} was open for {time}{often}."),
    };
    match ended_by {
        "unknown" => format!("{known} {NOBODY_KNOWS}"),
        _ => known,
    }
}

fn in_words(secs: u64) -> String {
    match secs {
        0..=59 => format!("{secs} s"),
        60..=3_599 => format!("{} min {} s", secs / 60, secs % 60),
        _ => format!("{} h {} min", secs / 3_600, secs / 60 % 60),
    }
}

/// Whether an entry about a program stands in for the leaving.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum StandsIn {
    No,
    /// Once the program has been there for long enough.
    Will,
    Does,
}

/// A leaving that was over before the program in front had an entry.
pub(crate) struct Short<'a> {
    pub began: u64,
    pub secs: u64,
    pub times: u32,
    pub ended_by: Option<&'a str>,
}

/// Which moment of which episode an event is about.
pub(crate) struct Mark<'a> {
    pub episode: &'a str,
    pub state: State,
    pub now: Now,
    /// When it happened, on the steady clock.
    pub at: u64,
}

impl<'a> Mark<'a> {
    pub fn single(episode: &'a str, now: Now) -> Self {
        Self {
            episode,
            state: State::Single,
            now,
            at: now.steady_ms,
        }
    }
}

pub(crate) fn event(
    kind: &'static str,
    severity: &str,
    sentence: &str,
    mut evidence: Evidence,
    mark: Mark,
) -> Event {
    for (name, value) in [
        ("id", new_id(8)),
        ("episode", mark.episode.to_string()),
        ("state", mark.state.as_str().to_string()),
        ("at", mark.now.time_of(mark.at)),
        ("clock", mark.now.clock().to_string()),
        ("run", run_id().to_string()),
        ("severity", severity.to_string()),
    ] {
        evidence.insert(name.into(), value.into());
    }
    let detail = event::finish(kind, sentence, &mut evidence);
    Event {
        kind,
        detail,
        evidence,
    }
}

#[cfg(test)]
mod tests;
