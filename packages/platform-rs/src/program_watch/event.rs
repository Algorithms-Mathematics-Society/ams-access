//! One event for staff: a sentence for people with a short tail for the website,
//! and the same facts as evidence. The tail is always made from the evidence, so
//! the two cannot say different things.
//!
//! The exam page has the same function in TypeScript. Both are tested with
//! `testdata/event-contract.json`; a change here starts there.
//!
//! The rules, for both languages. "Character" is a Unicode code point.
//! 1. Every text: tab, line feed and carriage return become a space. Other
//!    control characters (U+0000 to U+001F, U+007F to U+009F) and the marks that
//!    turn the reading direction (U+200E, U+200F, U+202A to U+202E, U+2066 to
//!    U+2069) are removed. Half of a surrogate pair, which only TypeScript can
//!    meet, becomes U+FFFD.
//! 2. A text for the tail is cut to 64 characters, and to what takes 150
//!    characters once it is written in the tail. `checks` takes up to 440
//!    and is cut at a comma. The evidence keeps the text that was cut.
//! 3. The tail has the fields in the order of `TAIL_FIELDS`. Numbers are written as
//!    whole numbers (half goes up), true and false as yes and no. Empty texts,
//!    null, lists and objects are left out, and so is a field that would make the
//!    tail longer than 900 characters.
//! 4. Only the kinds in `KINDS` have all the fields in the tail. Every other kind has
//!    the first seven, because older evidence uses the other names differently.
//! 5. In the sentence `[` and `]` become `(` and `)`. If sentence, space and tail
//!    are longer than 1,000 characters, the sentence is cut and ends in "...".

use serde_json::{Map, Value};
use std::hash::{BuildHasher, Hasher};
use std::sync::OnceLock;

pub type Evidence = Map<String, Value>;

/// The kinds this contract brings.
pub const KINDS: &[&str] = &[
    "program_open",
    "program_in_front",
    "unknown_window_over_exam",
    "window_hidden_from_capture",
    "program_with_false_name",
    "other_account_signed_in",
    "check_unavailable",
    "check_coverage",
    "exam_app_started",
    "connection_gap",
];

pub const TAIL_FIELDS: &[&str] = &[
    // On every event.
    "id",
    "episode",
    "state",
    "at",
    "clock",
    "run",
    "seconds",
    // Programs and windows.
    "program",
    "key",
    "publisher",
    "signature",
    "category",
    "made_to_hide",
    "place",
    "phase",
    "action",
    "tries",
    "ended_by",
    "times",
    "shown_name",
    "over_exam",
    "hidden_from_capture",
    "click_through",
    "covers",
    // Checks.
    "check",
    "reason",
    "checks",
    "final",
    // The app itself.
    "version",
    "os",
    "os_version",
    "display",
    "previous",
    "away",
    "held",
];
const ON_EVERY_EVENT: usize = 7;

const DETAIL_CHARS: usize = 1_000;
const TAIL_CHARS: usize = 900;
const TEXT_CHARS: usize = 64;
const TEXT_WRITTEN: usize = 150;
const CHECKS_WRITTEN: usize = 440;

/// Makes the text staff read. Cleans the evidence on the way and marks it with the
/// version of the contract. Safe to call twice with the same evidence.
pub fn finish(kind: &str, sentence: &str, evidence: &mut Evidence) -> String {
    evidence.values_mut().for_each(clean_all);
    evidence.insert("v".into(), 1.into());
    let fields = match KINDS.contains(&kind) {
        true => TAIL_FIELDS,
        false => &TAIL_FIELDS[..ON_EVERY_EVENT],
    };
    let mut tail = String::from("[ams1");
    for field in fields {
        let Some(value) = evidence.get_mut(*field) else {
            continue;
        };
        let written = match value {
            Value::String(text) => {
                *text = shorten(field, text);
                if text.trim().is_empty() {
                    continue;
                }
                write(text)
            }
            Value::Number(number) => match number.as_f64() {
                Some(number) => format!("{:.0}", (number + 0.5).floor()),
                None => continue,
            },
            Value::Bool(true) => "yes".into(),
            Value::Bool(false) => "no".into(),
            _ => continue,
        };
        // A space, the equals sign and the bracket at the end.
        if tail.len() + field.len() + written.len() + 3 <= TAIL_CHARS {
            tail.push_str(&format!(" {field}={written}"));
        }
    }
    tail.push(']');
    let sentence = clean(sentence).replace('[', "(").replace(']', ")");
    let room = DETAIL_CHARS - 1 - tail.len();
    let sentence = match sentence.chars().count() <= room {
        true => sentence,
        false => sentence
            .chars()
            .take(room - 3)
            .chain("...".chars())
            .collect(),
    };
    format!("{sentence} {tail}")
}

/// The fields of a finished text. `None` if it has no tail at its very end.
pub fn read_tail(detail: &str) -> Option<Vec<(String, String)>> {
    let inside = detail.strip_suffix(']')?;
    let start = inside.rfind(['[', ']'])?;
    if !inside[..start].ends_with(' ') {
        return None;
    }
    let fields = inside[start..].strip_prefix("[ams1 ")?;
    fields
        .split(' ')
        .map(|field| {
            let (name, value) = field.split_once('=')?;
            Some((name.to_string(), unwrite(value)?))
        })
        .collect()
}

fn turns_reading_direction(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn clean(text: &str) -> String {
    text.chars()
        .filter_map(|c| match c {
            '\t' | '\n' | '\r' => Some(' '),
            c if c.is_control() || turns_reading_direction(c) => None,
            c => Some(c),
        })
        .collect()
}

fn clean_all(value: &mut Value) {
    match value {
        Value::String(text) => *text = clean(text),
        Value::Array(values) => values.iter_mut().for_each(clean_all),
        Value::Object(values) => values.values_mut().for_each(clean_all),
        _ => {}
    }
}

fn as_it_is(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"._:/,+-".contains(&byte)
}

fn written_chars(c: char) -> usize {
    match c.is_ascii() && as_it_is(c as u8) {
        true => 1,
        false => 3 * c.len_utf8(),
    }
}

fn shorten(field: &str, text: &str) -> String {
    let checks = field == "checks";
    let (chars, room) = match checks {
        true => (usize::MAX, CHECKS_WRITTEN),
        false => (TEXT_CHARS, TEXT_WRITTEN),
    };
    let mut used = 0;
    let short: String = text
        .chars()
        .take(chars)
        .take_while(|c| {
            used += written_chars(*c);
            used <= room
        })
        .collect();
    match short.rfind(',') {
        Some(comma) if checks && short.len() < text.len() => short[..comma].to_string(),
        _ => short,
    }
}

fn write(text: &str) -> String {
    text.bytes().fold(String::new(), |mut written, byte| {
        match as_it_is(byte) {
            true => written.push(byte as char),
            false => written.push_str(&format!("%{byte:02X}")),
        }
        written
    })
}

fn unwrite(text: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        bytes.push(match byte {
            b'%' => {
                let mut digit = || (rest.next()? as char).to_digit(16);
                (digit()? * 16 + digit()?) as u8
            }
            byte => byte,
        });
    }
    String::from_utf8(bytes).ok()
}

/// Hex characters nobody else has, at most 16. Not a secret.
pub fn new_id(chars: usize) -> String {
    let number = std::hash::RandomState::new().build_hasher().finish();
    format!("{number:016x}")[..chars].to_string()
}

/// The same for as long as the app runs, for the app and for its page.
pub fn run_id() -> &'static str {
    static RUN: OnceLock<String> = OnceLock::new();
    RUN.get_or_init(|| new_id(6))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Start,
    End,
    Single,
}

impl State {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::End => "end",
            Self::Single => "single",
        }
    }
}

/// Now, on two clocks: one that can be set, and one that only runs forward.
#[derive(Clone, Copy, Debug)]
pub struct Now {
    /// Milliseconds since 1970, counted from the server's time if `from_server`.
    pub unix_ms: u64,
    pub from_server: bool,
    /// Milliseconds since any fixed moment.
    pub steady_ms: u64,
}

impl Now {
    /// What the clock said at an earlier moment of the steady clock. Right also if
    /// somebody set the clock in between.
    pub(super) fn time_of(&self, steady_ms: u64) -> String {
        let ago = self.steady_ms.saturating_sub(steady_ms);
        utc(self.unix_ms.saturating_sub(ago) / 1_000)
    }

    pub(super) const fn clock(&self) -> &'static str {
        match self.from_server {
            true => "server",
            false => "device",
        }
    }
}

/// The fields every event has, for the events that are older than this contract.
/// What is there already stays.
pub fn add_common(evidence: &mut Evidence, state: State, now: Now) {
    let common = [
        ("id", new_id(8)),
        ("episode", new_id(12)),
        ("state", state.as_str().to_string()),
        ("at", now.time_of(now.steady_ms)),
        ("clock", now.clock().to_string()),
        ("run", run_id().to_string()),
    ];
    for (name, value) in common {
        evidence.entry(name).or_insert(value.into());
    }
}

/// The event as staff get it: with the common fields and a tail, if it does not have them
/// yet. Evidence of this contract carries its version, and its text is finished.
pub fn complete(kind: &str, detail: &str, evidence: &mut Evidence, now: Now) -> String {
    if evidence.get("v").and_then(Value::as_u64) == Some(1) {
        return detail.to_owned();
    }
    add_common(evidence, State::Single, now);
    finish(kind, detail, evidence)
}

/// "2026-12-24T09:41:07Z" for seconds since 1970.
fn utc(secs: u64) -> String {
    let (day, time) = (secs / 86_400, secs % 86_400);
    // Days since 1 March of the year 0, so that a leap day is the last of its year.
    let day = day + 719_468;
    let era = day / 146_097;
    let of_era = day % 146_097;
    let year = (of_era - of_era / 1_460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year + year / 4 - year / 100);
    let from_march = (5 * of_year + 2) / 153;
    let date = of_year - (153 * from_march + 2) / 5 + 1;
    let month = if from_march < 10 {
        from_march + 3
    } else {
        from_march - 9
    };
    let year = year + era * 400 + u64::from(month <= 2);
    let (hour, minute, second) = (time / 3_600, time / 60 % 60, time % 60);
    format!("{year:04}-{month:02}-{date:02}T{hour:02}:{minute:02}:{second:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn examples() -> Value {
        serde_json::from_str(include_str!("../../testdata/event-contract.json")).expect("JSON")
    }

    fn text<'a>(value: &'a Value, name: &str) -> &'a str {
        value[name].as_str().unwrap_or_else(|| panic!("{name}"))
    }

    #[test]
    fn the_shared_examples_come_out_as_written() {
        let examples = examples();
        assert_eq!(examples["tail_fields"], serde_json::json!(TAIL_FIELDS));
        assert_eq!(examples["kinds"], serde_json::json!(KINDS));
        for case in examples["write"].as_array().expect("write") {
            let name = text(case, "name");
            let mut evidence = case["evidence"].as_object().expect("evidence").clone();
            for _ in 0..2 {
                let detail = finish(text(case, "kind"), text(case, "sentence"), &mut evidence);
                assert_eq!(detail, text(case, "detail"), "{name}");
                assert!(detail.chars().count() <= DETAIL_CHARS, "{name}");
                assert_eq!(Value::Object(evidence.clone()), case["cleaned"], "{name}");
            }
        }
    }

    #[test]
    fn the_shared_examples_are_read_as_written() {
        for case in examples()["read"].as_array().expect("read") {
            let read = read_tail(text(case, "detail")).map(|fields| {
                fields
                    .into_iter()
                    .map(|(name, value)| (name, Value::String(value)))
                    .collect::<Map<_, _>>()
            });
            let read = read.map_or(Value::Null, Value::Object);
            assert_eq!(read, case["fields"], "{}", text(case, "name"));
        }
    }

    #[test]
    fn the_tail_says_what_the_evidence_says() {
        for case in examples()["write"].as_array().expect("write") {
            for (name, value) in read_tail(text(case, "detail")).expect("a tail") {
                match &case["cleaned"][&name] {
                    Value::String(kept) => assert_eq!(&value, kept),
                    Value::Bool(kept) => assert_eq!(value, if *kept { "yes" } else { "no" }),
                    Value::Number(kept) => {
                        let read: f64 = value.parse().expect("a number");
                        assert!((read - kept.as_f64().expect("a number")).abs() <= 0.5);
                    }
                    other => panic!("{name}: {other}"),
                }
            }
        }
    }

    #[test]
    fn times_are_written_in_utc() {
        for (secs, written) in [
            (0, "1970-01-01T00:00:00Z"),
            (951_782_399, "2000-02-28T23:59:59Z"),
            (951_782_400, "2000-02-29T00:00:00Z"),
            (951_868_800, "2000-03-01T00:00:00Z"),
            (1_798_761_599, "2026-12-31T23:59:59Z"),
            (1_798_761_600, "2027-01-01T00:00:00Z"),
        ] {
            assert_eq!(utc(secs), written);
        }
    }

    #[test]
    fn a_clock_that_was_set_does_not_move_an_earlier_time() {
        let now = Now {
            unix_ms: 100_000,
            from_server: true,
            steady_ms: 7_000,
        };
        assert_eq!(now.time_of(5_000), "1970-01-01T00:01:38Z");
        assert_eq!(now.clock(), "server");
    }

    #[test]
    fn older_events_get_the_common_fields_and_keep_their_own() {
        let now = Now {
            unix_ms: 0,
            from_server: false,
            steady_ms: 0,
        };
        let mut evidence = Evidence::new();
        evidence.insert("at".into(), "2026-12-24T09:41:07Z".into());
        evidence.insert("program".into(), "something".into());
        add_common(&mut evidence, State::Single, now);
        let detail = finish("focus_loss", "Another window was in front.", &mut evidence);
        let fields: Vec<String> = read_tail(&detail)
            .expect("a tail")
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        assert_eq!(fields, ["id", "episode", "state", "at", "clock", "run"]);
        assert_eq!(evidence["at"], "2026-12-24T09:41:07Z");
        assert_eq!(evidence["run"], run_id());
    }

    #[test]
    fn a_finished_event_gets_no_second_tail() {
        let now = Now {
            unix_ms: 0,
            from_server: false,
            steady_ms: 0,
        };
        let mut evidence = Evidence::new();
        evidence.insert("source".into(), "platform_lockdown".into());
        let once = complete("focus_loss", "Another window.", &mut evidence, now);
        assert!(read_tail(&once).is_some());
        let kept = evidence.clone();
        let twice = complete("focus_loss", &once, &mut evidence, now);
        assert_eq!(twice, once);
        assert_eq!(evidence, kept);
        assert_eq!(evidence["source"], "platform_lockdown");
    }

    #[test]
    fn ids_differ_and_have_the_length_asked_for() {
        assert_eq!(new_id(12).len(), 12);
        assert_ne!(new_id(12), new_id(12));
        assert_eq!(run_id(), run_id());
    }
}
