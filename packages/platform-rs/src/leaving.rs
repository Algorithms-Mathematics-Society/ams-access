//! Leaving the exam is one entry for staff, on every system, whether it lasted a blink or
//! five minutes. Here is decided when a leaving begins and ends, whether it is the same as
//! the one before, and what is written about it. The systems only say what they see: the
//! exam lost the keyboard, it has it again (`changes`), and what a look at the programs
//! found.
//!
//! What is written:
//! - The program it was left for has the entry, if we know the program and it stayed for
//!   three seconds, or if it is an unknown window that three looks saw (`Watch`).
//! - Otherwise the leaving has one: a single entry once the exam is back, or a start after
//!   a moment and an end. All of them weigh the same.
//! - The end of a leaving is the end of the entry about its program.

use crate::program_watch::event::{new_id, Evidence, Now, State};
use crate::program_watch::{
    event, Answer, Check, Event, Look, Mark, Place, Short, Sighting, StandsIn, Watch, IN_FRONT_MS,
};
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// A program that asks for the front twice gets it for a blink after the exam was back.
/// Nobody leaves again so soon, so it is the same leaving.
pub const SAME_MS: u64 = 100;
/// So long an open leaving waits for the name of what it was left for.
const NAME_MS: u64 = 1_500;
/// And so long if no look has answered yet. The page keeps a note meanwhile.
const LOOK_MS: u64 = 6_000;
/// The looks at a program we know have stopped: the leaving is told after all.
const NOT_TOLD_MS: u64 = 8_000;
/// Between the looks out of turn. An unknown window needs three, and its signature may
/// be read meanwhile.
const BETWEEN_MS: u64 = 120;
const LOOKS: u32 = 5;
/// More short leavings than this in a minute are no person: a program fights for the
/// front. From then on those of ten seconds share an entry, which counts them.
const MANY: usize = 30;
const MANY_IN_MS: u64 = 60_000;
const TOGETHER_MS: u64 = 10_000;

/// Why the exam does not have the keyboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    Program,
    /// The screen is locked. Only Windows tells it this way.
    Locked,
    /// Windows itself asks something.
    SystemDialog,
}

impl Why {
    const fn kind(self) -> &'static str {
        match self {
            Self::Program => "focus_loss",
            Self::Locked => "workstation_locked",
            Self::SystemDialog => "system_dialog_foreground",
        }
    }

    const fn severity(self) -> &'static str {
        match self {
            Self::Program => "warning",
            Self::Locked => "medium",
            Self::SystemDialog => "low",
        }
    }
}

/// What a system saw. All times are those of `steady_ms`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    Left {
        /// The last moment the exam is known to have had the keyboard.
        since: u64,
        at: u64,
        why: Why,
        /// The file in front, if the system knows it and may say it.
        name: Option<String>,
    },
    Back {
        at: u64,
    },
    /// Nobody watches any more.
    Over {
        at: u64,
    },
}

/// Milliseconds on the clock of all these times.
pub fn steady_ms(at: Instant) -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let start = *START.get_or_init(Instant::now);
    at.saturating_duration_since(start).as_millis() as u64
}

/// Hands on what one thread saw to another, in order and without waiting. Nothing is
/// ever left out.
pub struct Feed<T> {
    waiting: Mutex<VecDeque<T>>,
    came: Condvar,
}

impl<T> Default for Feed<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> Feed<T> {
    pub const fn new() -> Self {
        Self {
            waiting: Mutex::new(VecDeque::new()),
            came: Condvar::new(),
        }
    }

    pub fn push(&self, one: T) {
        self.lock().push_back(one);
        self.came.notify_all();
    }

    pub fn take(&self) -> VecDeque<T> {
        std::mem::take(&mut *self.lock())
    }

    /// Waits until there is something, but not longer than this. Whether there is.
    pub fn wait(&self, at_most: Duration) -> bool {
        let nothing = |waiting: &mut VecDeque<T>| waiting.is_empty();
        let waited = self
            .came
            .wait_timeout_while(self.lock(), at_most, nothing)
            .unwrap_or_else(PoisonError::into_inner);
        !waited.0.is_empty()
    }

    fn lock(&self) -> MutexGuard<'_, VecDeque<T>> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Where every system puts what it sees. Costs the thread that brings the exam back
/// nothing.
pub fn changes() -> &'static Feed<Change> {
    static CHANGES: Feed<Change> = Feed::new();
    &CHANGES
}

pub fn left(since: Instant, at: Instant, name: Option<String>) {
    changes().push(Change::Left {
        since: steady_ms(since),
        at: steady_ms(at),
        why: Why::Program,
        name,
    });
}

pub fn back(at: Instant) {
    changes().push(Change::Back { at: steady_ms(at) });
}

/// For the page, which sees most leavings as well and keeps quiet about those that are
/// known here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Word {
    /// Known here, and will be written. One for each time the exam lost the keyboard.
    Left {
        leaving: String,
        since: u64,
        at: u64,
    },
    /// Its entry is written.
    Written { leaving: String },
    /// The exam is back.
    Back { ms: u64, locked: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Told {
    No,
    /// The leaving has an entry of its own.
    Itself,
    /// The program has it.
    Program,
}

struct Leaving {
    /// The episode staff see.
    id: String,
    why: Why,
    name: Option<String>,
    /// What the first look that found something saw in front.
    program: Option<Sighting>,
    since: u64,
    began: u64,
    /// When the exam lost the keyboard the last time, and how long it was gone before.
    stretch: u64,
    away_ms: u64,
    times: u32,
    back: Option<u64>,
    /// The screen was locked meanwhile.
    locked: bool,
    looks: u32,
    /// Since when no entry about a program covers it. None while one does or will.
    nameless: Option<u64>,
    told: Told,
}

impl Leaving {
    fn lasted_ms(&self, now: u64) -> u64 {
        let until = self.back.unwrap_or(now);
        self.away_ms + until.saturating_sub(self.stretch)
    }

    /// When it is written at the latest, if nothing new comes.
    fn due(&self) -> Option<u64> {
        let named_by = match self.looks {
            0 => LOOK_MS,
            _ => NAME_MS,
        };
        match (self.back, self.told, self.why) {
            (Some(back), Told::No, Why::Program) if self.looks == 0 => {
                Some((back + SAME_MS).max(self.began + LOOK_MS))
            }
            (Some(back), ..) => Some(back + SAME_MS),
            (None, Told::Itself, _) => None,
            (None, _, Why::Locked | Why::SystemDialog) => Some(self.began),
            (None, told, Why::Program) => match self.nameless {
                Some(since) => Some(since + named_by),
                None => (told == Told::No).then_some(self.began + NOT_TOLD_MS),
            },
        }
    }

    /// Who was in front, as the sentence begins. Never what helps a person.
    fn who(&self) -> Option<String> {
        match &self.program {
            Some(program) if program.may_help() => None,
            Some(program) => self.name.clone().or_else(|| Some(program.in_a_sentence())),
            None => self.name.clone(),
        }
    }
}

/// Short leavings of a program that fights for the front.
struct Together {
    ids: Vec<String>,
    began: u64,
    lasted_ms: u64,
    times: u32,
}

/// Everything about the leavings of one exam. `Watch` has the entries about programs.
#[derive(Default)]
struct Leavings {
    /// In order. Only the last one can still be open.
    all: VecDeque<Leaving>,
    /// The last thing the systems said. What is older says nothing new.
    changed: u64,
    /// This system says when the exam is left. Where it does not (Wayland), a known
    /// program in front says it, and the page tells the rest.
    watching: bool,
    /// The last look.
    looked: Option<u64>,
    /// When the last short ones were written.
    written: VecDeque<u64>,
    together: Option<Together>,
    words: Vec<Word>,
}

impl Leavings {
    /// A new sitting. What is still left is left since now.
    fn start_anew(&mut self, now: u64) {
        let open = self.all.pop_back().filter(|last| last.back.is_none());
        *self = Self {
            changed: self.changed,
            watching: self.watching,
            ..Self::default()
        };
        if let Some(open) = open {
            self.begin(now, now, open.why, open.name);
        }
    }

    fn begin(&mut self, since: u64, at: u64, why: Why, name: Option<String>) {
        let id = new_id(12);
        self.words.push(Word::Left {
            leaving: id.clone(),
            since,
            at,
        });
        self.all.push_back(Leaving {
            id,
            why,
            name,
            program: None,
            since,
            began: at,
            stretch: at,
            away_ms: 0,
            times: 1,
            back: None,
            locked: why == Why::Locked,
            looks: 0,
            nameless: Some(at),
            told: Told::No,
        });
    }

    fn open(&mut self) -> Option<&mut Leaving> {
        self.all.back_mut().filter(|last| last.back.is_none())
    }

    fn change(&mut self, watch: &mut Watch, change: Change, now: Now) -> Vec<Event> {
        let mut events = Vec::new();
        let (Change::Left { at, .. } | Change::Back { at } | Change::Over { at }) = change;
        // Two threads of Windows look, and the slower one may come with old news.
        if at < self.changed {
            return events;
        }
        self.changed = at;
        self.watching = true;
        match change {
            Change::Left {
                since, why, name, ..
            } => {
                if let Some(open) = self.open() {
                    open.locked |= why == Why::Locked;
                    if why != Why::Program || open.why == Why::Program {
                        return events;
                    }
                    // The lock or the question is over, and the exam is not back.
                    self.close(watch, at, now, &mut events);
                    self.begin(at, at, why, name);
                } else if !self.goes_on(since, at, why) {
                    self.begin(since, at, why, name);
                }
            }
            Change::Back { .. } => {
                if let Some(open) = self.open() {
                    let word = Word::Back {
                        ms: at.saturating_sub(open.began),
                        locked: open.locked,
                    };
                    self.words.push(word);
                    self.close(watch, at, now, &mut events);
                }
            }
            Change::Over { .. } => events.extend(self.finish(watch, now)),
        }
        // What came after it may still wait to be told here.
        self.write_due(at, watch, now, &mut events);
        events
    }

    /// Left again, but so soon that it is the same leaving.
    fn goes_on(&mut self, since: u64, at: u64, why: Why) -> bool {
        let Some(last) = self.all.back_mut() else {
            return false;
        };
        let soon = |back| at.saturating_sub(back) < SAME_MS;
        if last.why != why || !last.back.is_some_and(soon) {
            return false;
        }
        last.back = None;
        last.stretch = at;
        last.times += 1;
        if last.told == Told::Program {
            last.nameless = Some(at);
        }
        let leaving = last.id.clone();
        let written = last.told != Told::No;
        self.words.push(Word::Left {
            leaving: leaving.clone(),
            since,
            at,
        });
        if written {
            self.words.push(Word::Written { leaving });
        }
        true
    }

    fn close(&mut self, watch: &mut Watch, at: u64, now: Now, events: &mut Vec<Event>) {
        if let Some(open) = self.open() {
            open.away_ms = open.lasted_ms(at);
            open.stretch = at;
            open.back = Some(at);
            watch.exam_is_back(at, "closed", now, events);
        }
    }

    /// Takes a look at the programs and gives it on to `watch`.
    fn look(&mut self, watch: &mut Watch, looked: Looked, now: Now) -> Vec<Event> {
        let Looked {
            mut look,
            began,
            about,
        } = looked;
        let mut events = Vec::new();
        if !self.watching {
            self.by_the_look(watch, &look, began, now, &mut events);
        }
        let leaving = self
            .all
            .iter_mut()
            .rev()
            .find(|leaving| match about {
                Some(at) => leaving.began <= at && leaving.back.is_none_or(|back| at <= back),
                None => leaving.since <= began,
            })
            .filter(|leaving| leaving.why == Why::Program);
        let in_front = |one: &&mut Sighting| one.place == Place::Front;
        let Some(leaving) = leaving else {
            // It was in front a moment ago or has just come there. If the exam is left,
            // the system says so.
            if self.watching {
                let front = look.found.iter_mut().filter(in_front);
                front.for_each(|one| one.told_as_leaving = true);
            }
            events.extend(watch.look(look, now));
            events.extend(self.tick(watch, now));
            return events;
        };
        // Once it is told, the entry is about what was there then. Without a look until
        // then, that is what the first one finds.
        let is_first = leaving.told == Told::No || leaving.looks == 0;
        leaving.looks += u32::from(about.is_some() || began >= leaving.began);
        let front = look.found.iter().filter(|one| one.place == Place::Front);
        if let Some(best) = front.max_by_key(|one| one.is_known()) {
            let known = leaving.program.as_ref().is_some_and(Sighting::is_known);
            if is_first && !known {
                leaving.program = Some(best.clone());
            }
        }
        let open = leaving.back.is_none();
        for one in look.found.iter_mut().filter(in_front) {
            let same = leaving.program.as_ref().is_some_and(|it| it.is_same(one));
            let has_it = match leaving.told {
                Told::No => one.is_a_guess(),
                Told::Itself => same && one.hidden_from_capture != Answer::Yes,
                Told::Program => false,
            };
            one.told_as_leaving = !open || has_it;
            if !one.told_as_leaving && leaving.told != Told::Itself {
                one.left_at = Some(leaving.nameless.unwrap_or(began).max(leaving.stretch));
            }
        }
        events.extend(watch.look(look, now));
        if open && leaving.told != Told::Itself {
            let stands_in = watch.stands_in();
            leaving.nameless = match stands_in {
                StandsIn::No => leaving.nameless.or(Some(began.max(leaving.stretch))),
                StandsIn::Will | StandsIn::Does => None,
            };
            if stands_in == StandsIn::Does && leaving.told == Told::No {
                leaving.told = Told::Program;
                self.words.push(Word::Written {
                    leaving: leaving.id.clone(),
                });
            }
        }
        events.extend(self.tick(watch, now));
        events
    }

    fn by_the_look(
        &mut self,
        watch: &mut Watch,
        look: &Look,
        began: u64,
        now: Now,
        events: &mut Vec<Event>,
    ) {
        let before = self.looked.replace(began).unwrap_or(began);
        let known = |one: &Sighting| one.place == Place::Front && one.is_known();
        match (look.found.iter().any(known), self.open().is_some()) {
            (true, false) if !self.goes_on(before, began, Why::Program) => {
                self.begin(before, began, Why::Program, None);
            }
            (false, true) if !look.failed_now(Check::WindowsAbove) => {
                self.close(watch, began, now, events);
            }
            _ => {}
        }
    }

    /// How soon another look is wanted, out of turn.
    fn wants_look(&self, now: u64) -> Option<Duration> {
        let open = self.all.back().filter(|last| last.back.is_none())?;
        if open.told != Told::No || open.why != Why::Program {
            return None;
        }
        let wait = match open.nameless {
            // When it has been there long enough for an entry.
            None => (open.began + IN_FRONT_MS + 50).saturating_sub(now),
            Some(_) if open.looks < LOOKS => 0,
            Some(_) => return None,
        };
        Some(Duration::from_millis(wait.max(BETWEEN_MS)))
    }

    /// When `tick` has something to do, if nothing new comes.
    fn next(&self) -> Option<u64> {
        let together = self.together.as_ref().map(|it| it.began + TOGETHER_MS);
        // They are written in order.
        let first = self.all.front().and_then(Leaving::due);
        together.into_iter().chain(first).min()
    }

    /// Writes what is due.
    fn tick(&mut self, watch: &mut Watch, now: Now) -> Vec<Event> {
        let mut events = Vec::new();
        self.write_due(now.steady_ms, watch, now, &mut events);
        events
    }

    fn write_due(&mut self, by: u64, watch: &mut Watch, now: Now, events: &mut Vec<Event>) {
        let is_due = |due: Option<u64>| due.is_some_and(|due| due <= by);
        while self
            .all
            .front()
            .is_some_and(|it| it.back.is_some() && is_due(it.due()))
        {
            if let Some(over) = self.all.pop_front() {
                self.write(over, None, watch, now, events);
            }
        }
        let first = self.all.front_mut();
        if let Some(open) = first.filter(|it| it.back.is_none() && is_due(it.due())) {
            if open.told == Told::Program {
                // The entry about the program is over, and the exam is not back.
                let since = open.nameless.unwrap_or(now.steady_ms);
                *open = Leaving {
                    id: new_id(12),
                    why: open.why,
                    name: None,
                    program: None,
                    since,
                    began: since,
                    stretch: since,
                    away_ms: 0,
                    times: 1,
                    back: None,
                    locked: open.locked,
                    looks: open.looks,
                    nameless: Some(since),
                    told: Told::No,
                };
            }
            open.told = Told::Itself;
            events.push(entry(open, State::Start, None, now));
            self.words.push(Word::Written {
                leaving: open.id.clone(),
            });
        }
        if is_due(self.together.as_ref().map(|it| it.began + TOGETHER_MS)) {
            events.extend(self.write_together(now));
        }
    }

    /// The exam is over: nothing waits any more.
    fn finish(&mut self, watch: &mut Watch, now: Now) -> Vec<Event> {
        let mut events = Vec::new();
        let ended_by = self.open().map(|open| {
            open.back = Some(now.steady_ms);
            open.id.clone()
        });
        watch.exam_is_back(now.steady_ms, "exam_end", now, &mut events);
        while let Some(over) = self.all.pop_front() {
            let last = ended_by.as_ref() == Some(&over.id);
            self.write(over, last.then_some("exam_end"), watch, now, &mut events);
        }
        events.extend(self.write_together(now));
        events
    }

    /// A leaving that is over.
    fn write(
        &mut self,
        over: Leaving,
        ended_by: Option<&str>,
        watch: &mut Watch,
        now: Now,
        events: &mut Vec<Event>,
    ) {
        if over.told == Told::Itself || (over.told == Told::No && over.why != Why::Program) {
            if over.told == Told::No {
                events.push(entry(&over, State::Start, None, now));
            }
            events.push(entry(&over, State::End, ended_by, now));
        } else if over.told == Told::No {
            let named = over.program.as_ref().and_then(|program| {
                let short = Short {
                    began: over.began,
                    secs: seconds(over.lasted_ms(now.steady_ms)),
                    times: over.times,
                    ended_by,
                };
                watch.short_leaving(program, short, now, events)
            });
            if named.is_none() && self.are_many(over.began) {
                let together = self.together.get_or_insert_with(|| Together {
                    ids: Vec::new(),
                    began: over.began,
                    lasted_ms: 0,
                    times: 0,
                });
                together.lasted_ms += over.lasted_ms(now.steady_ms);
                together.times += over.times;
                together.ids.push(over.id);
                return;
            }
            events.push(named.unwrap_or_else(|| entry(&over, State::Single, ended_by, now)));
        }
        self.words.push(Word::Written { leaving: over.id });
    }

    fn are_many(&mut self, now: u64) -> bool {
        self.written
            .retain(|at| now.saturating_sub(*at) < MANY_IN_MS);
        let many = self.written.len() >= MANY;
        if !many {
            self.written.push_back(now);
        }
        many
    }

    fn write_together(&mut self, now: Now) -> Option<Event> {
        let together = self.together.take()?;
        let secs = seconds(together.lasted_ms);
        let sentence = format!(
            "The exam window was left {} times in a short time, for {secs} s together. A program may have asked for the front again and again.",
            together.times
        );
        let mut evidence = Evidence::new();
        evidence.insert("seconds".into(), secs.into());
        evidence.insert("times".into(), together.times.into());
        let id = together.ids.first().cloned().unwrap_or_default();
        let written = together.ids.into_iter();
        self.words
            .extend(written.map(|leaving| Word::Written { leaving }));
        let mark = Mark {
            at: together.began,
            ..Mark::single(&id, now)
        };
        let (kind, severity) = (Why::Program.kind(), Why::Program.severity());
        Some(event(kind, severity, &sentence, evidence, mark))
    }
}

/// The record of one exam: the leavings and the programs, kept in step.
#[derive(Default)]
pub struct Record {
    pub watch: Watch,
    leavings: Leavings,
}

/// A look at the programs. The times are those of `steady_ms`.
pub struct Looked {
    pub look: Look,
    pub began: u64,
    /// The leaving it was asked for, by its `Change::Left::at`, if it shows what was in
    /// front then and not what is there now.
    pub about: Option<u64>,
}

impl Record {
    /// Takes what the systems have said since, and writes what is due.
    pub fn catch_up(&mut self, changes: &Feed<Change>, now: Now) -> Vec<Event> {
        let mut events = Vec::new();
        for change in changes.take() {
            events.extend(self.leavings.change(&mut self.watch, change, now));
        }
        events.extend(self.leavings.tick(&mut self.watch, now));
        events
    }

    /// Takes a look, and says how soon another one is wanted out of turn. What the
    /// systems have said until then comes first.
    pub fn look(
        &mut self,
        changes: &Feed<Change>,
        looked: Looked,
        now: Now,
    ) -> (Vec<Event>, Option<Duration>) {
        let mut events = self.catch_up(changes, now);
        events.extend(self.leavings.look(&mut self.watch, looked, now));
        (events, self.leavings.wants_look(now.steady_ms))
    }

    /// The exam is over: writes and closes everything.
    pub fn finish(&mut self, changes: &Feed<Change>, now: Now) -> Vec<Event> {
        let mut events = self.catch_up(changes, now);
        events.extend(self.leavings.finish(&mut self.watch, now));
        events.extend(self.watch.finish(now));
        events
    }

    /// What the page has to hear since the last time.
    pub fn words(&mut self) -> Vec<Word> {
        std::mem::take(&mut self.leavings.words)
    }

    /// When `catch_up` has something to write, if nothing new comes.
    pub fn next(&self) -> Option<u64> {
        self.leavings.next()
    }

    /// Nobody gets what was written until now. If the exam is left, it is so since now.
    pub fn start_anew(&mut self, now: u64) {
        self.leavings.start_anew(now);
        self.watch = Watch::default();
    }
}

fn seconds(ms: u64) -> u64 {
    ((ms + 500) / 1_000).max(1)
}

/// The entry of the leaving itself.
fn entry(leaving: &Leaving, state: State, ended_by: Option<&str>, now: Now) -> Event {
    let secs = seconds(leaving.lasted_ms(now.steady_ms));
    let mut evidence = Evidence::new();
    if let Some(program) = &leaving.program {
        program.add_to(&mut evidence);
    }
    evidence.insert("source".into(), "platform_lockdown".into());
    if state != State::Start {
        evidence.insert("seconds".into(), secs.into());
        evidence.insert("times".into(), leaving.times.into());
        evidence.insert("ever_locked".into(), leaving.locked.into());
    }
    if let Some(ended_by) = ended_by {
        evidence.insert("ended_by".into(), ended_by.into());
    }
    let (began, over) = (leaving.began, leaving.back.unwrap_or(now.steady_ms));
    let long = match state {
        State::Start => String::new(),
        _ => format!(" for {secs} s"),
    };
    let (kind, severity) = (leaving.why.kind(), leaving.why.severity());
    let (kind, severity, sentence, at) = match (state, leaving.why) {
        (State::End, Why::Program) => match ended_by {
            Some(_) => (
                "focus_episode_unresolved_at_session_end",
                "info",
                format!("The exam ended while its window was left, after {secs} s."),
                over,
            ),
            None => {
                let who = leaving
                    .who()
                    .map(|who| format!(" {who} had been in front of it."));
                let who = who.unwrap_or_default();
                let sentence = format!("The exam window was in front again after {secs} s.{who}");
                ("focus_resumed", "info", sentence, over)
            }
        },
        // With the name of the start: a reader joins the two by it.
        (State::End, _) => (kind, "info", format!("It was over after {secs} s."), over),
        (_, Why::Program) => {
            let sentence = match leaving.who() {
                Some(who) => {
                    format!("{who} was in front of the exam{long}. What was on it is not known.")
                }
                None => {
                    format!("The exam window was left{long}. What was in front of it is not known.")
                }
            };
            (kind, severity, sentence, began)
        }
        (_, Why::Locked) => {
            let sentence = "The screen was locked, or Windows showed its security page.".into();
            (kind, severity, sentence, began)
        }
        (_, Why::SystemDialog) => {
            let name = leaving.name.as_deref().unwrap_or("no name");
            let sentence = format!("A question of Windows ({name}) was in front of the exam.");
            (kind, severity, sentence, began)
        }
    };
    let mark = Mark {
        episode: &leaving.id,
        state,
        now,
        at,
    };
    event(kind, severity, &sentence, evidence, mark)
}

#[cfg(test)]
#[path = "leaving_tests.rs"]
mod tests;
