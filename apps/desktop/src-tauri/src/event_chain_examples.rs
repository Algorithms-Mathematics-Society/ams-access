//! What a server receives of the event chain, made by the code of the app, and
//! what a check of it has to say. `event_chain_examples.json` is for the tests of
//! that server. If this test has to change, such a server has to change with it.
//! `AMS_WRITE_EXAMPLES=1 cargo test event_chain_examples` writes the file again.
//!
//! "broken" is a heavy word. It is only for an event that is not the one that was
//! written down. Whatever can happen to a candidate who did nothing is
//! "cannot tell": an event that is missing, one with decimals (they can change
//! their last digit on the way), one whose old picture was taken out.
use crate::event_store::{EventStore, EventStream, SessionBinding, MAX_BATCH_BYTES};
use crate::{chain_link_for, payload_digest, EventChainState};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// One start of the app, in the same folder and exam as the ones before it.
struct Run {
    store: EventStore,
    session: SessionBinding,
    chains: HashMap<Option<SessionBinding>, EventChainState>,
    seconds: u64,
}

impl Run {
    fn new(folder: &Path, number: u8) -> Self {
        let session = SessionBinding::new("https://api.example", "session").unwrap();
        // Of its own for each start. The app makes it with `gen_run_nonce`.
        let first = hex::encode([number; 32]);
        let state = EventChainState {
            seq: 0,
            prev_hash: first,
        };
        Self {
            store: EventStore::new(folder.to_owned(), &format!("run-{number}")),
            chains: HashMap::from([(Some(session.clone()), state)]),
            session,
            seconds: u64::from(number) * 100,
        }
    }

    /// As `write_proctoring_event` does it, or a violation without `payload`.
    fn record(&mut self, kind: &str, detail: &str, payload: Option<Value>) -> bool {
        self.seconds += 1;
        let ts = 1_798_000_000_000 + self.seconds * 1000;
        let digest = payload.as_ref().map(payload_digest).unwrap_or_default();
        let session = Some(self.session.clone());
        let (seq, prev_hash, hash) =
            chain_link_for(&mut self.chains, session, ts, kind, detail, &digest);
        let mut event = json!({
            "kind": kind, "detail": detail, "ts": ts,
            "seq": seq, "prev_hash": prev_hash, "hash": hash,
        });
        let mut stream = EventStream::Violation;
        if let Some(payload) = payload {
            event["payload"] = payload;
            stream = EventStream::Proctoring;
        }
        self.store
            .append(Some(&self.session), stream, &event)
            .is_ok()
    }

    /// Everything that waits, one body for each batch, the oldest first: the app
    /// takes the files as the disk lists them, and every disk does that in its way.
    fn upload(&self) -> Vec<Value> {
        let mut bodies: Vec<Value> = Vec::new();
        while let Some(batch) = self
            .store
            .next_batch(&self.session, 200, MAX_BATCH_BYTES)
            .unwrap()
        {
            bodies.push(serde_json::from_slice(&batch.body).unwrap());
            self.store.acknowledge(&self.session, &batch).unwrap();
        }
        bodies.sort_by_key(|body| body["events"][0]["ts"].as_u64());
        bodies
    }
}

fn change_the_file(folder: &Path, from: &str, to: &str) {
    fn files(folder: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(&path, found);
            } else if path.extension().is_some_and(|kind| kind == "jsonl") {
                found.push(path);
            }
        }
    }
    let mut found = Vec::new();
    files(folder, &mut found);
    assert_eq!(found.len(), 1);
    let text = std::fs::read_to_string(&found[0]).unwrap();
    assert!(text.contains(from));
    std::fs::write(&found[0], text.replace(from, to)).unwrap();
}

fn examples() -> Value {
    let mut cases = Vec::new();
    let mut add = |name: &str, says: &str, verdict: &str, bodies: Vec<Value>| {
        cases.push(json!({ "name": name, "says": says, "verdict": verdict, "bodies": bodies }));
    };
    let exam = |number| {
        let folder = tempfile::tempdir().unwrap();
        let mut run = Run::new(folder.path(), number);
        assert!(run.record("focus_lost", "another window", None));
        (folder, run)
    };
    let screens = || Some(json!({ "displays": 2, "names": ["b", "a"] }));

    let (_folder, mut run) = exam(1);
    run.record(
        "display_added",
        "2 displays",
        Some(json!({
            "zoom": 1.5,
            "app": "Caf\u{e9} \u{1f600} \"x\"/\\\u{0}\u{1}\u{7f}\n",
            "nested": { "b": [1, null, true], "a": -2 },
        })),
    );
    run.record("note", "", Some(Value::Null));
    run.record("note", "", Some(json!("only a text")));
    run.record("focus_restored", "zero\u{0}byte", None);
    let valid = run.upload();
    add(
        "valid",
        "every kind of event the app can send",
        "in order",
        valid.clone(),
    );
    add(
        "sent twice",
        "the answer of the server was lost, so the same body came again",
        "in order",
        [valid.clone(), valid].concat(),
    );

    let (_folder, mut run) = exam(2);
    let mut late = run.upload();
    run.record("focus_restored", "", None);
    late.splice(0..0, run.upload());
    add(
        "out of order",
        "the second body was stored before the first",
        "in order",
        late,
    );

    let (folder, mut run) = exam(3);
    run.record("display_added", "", screens());
    let mut again = Run::new(folder.path(), 4);
    again.record("app_started", "", None);
    again.record("display_added", "", screens());
    add(
        "restarted",
        "the app ended before it sent anything and was started again: two chains",
        "in order",
        again.upload(),
    );

    let (_folder, mut run) = exam(5);
    let too_large = json!({ "text": "x".repeat(crate::event_store::MAX_EVENT_BYTES) });
    assert!(!run.record("note", "", Some(too_large)));
    run.record("focus_restored", "", None);
    add(
        "missing",
        "number 1 could not be stored on the computer, as with a full disk",
        "cannot tell",
        run.upload(),
    );

    let (_folder, mut run) = exam(6);
    run.upload();
    run.record("focus_restored", "", None);
    add(
        "missing at the start",
        "the server refused the body with number 0",
        "cannot tell",
        run.upload(),
    );

    let (folder, run) = exam(7);
    change_the_file(folder.path(), "another window", "nothing");
    add(
        "changed",
        "the file on the computer was edited before it was sent",
        "broken",
        run.upload(),
    );

    let (folder, mut run) = exam(8);
    run.record("display_added", "", screens());
    change_the_file(folder.path(), "\"displays\":2", "\"displays\":1");
    add(
        "changed evidence",
        "the same, in the evidence",
        "broken",
        run.upload(),
    );

    let (folder, mut run) = exam(9);
    run.record("face", "", Some(json!({ "score": 0.123456789012345 })));
    change_the_file(folder.path(), "0.123456789012345", "0.123456789012346");
    add(
        "decimals",
        "a decimal number has another last digit",
        "cannot tell",
        run.upload(),
    );

    let (folder, mut run) = exam(10);
    let picture = "data:image/jpeg;base64,".to_owned() + &"Z".repeat(60);
    run.record("face_missing", "", Some(json!({ "thumbnail": picture })));
    let much_later = Run::new(folder.path(), 11);
    let later = SystemTime::now() + Duration::from_secs(400 * 24 * 60 * 60);
    assert_eq!(much_later.store.redact_stale_thumbnails(later).unwrap(), 1);
    add(
        "picture taken out",
        "sent so late that the app had already removed the picture",
        "cannot tell",
        much_later.upload(),
    );
    json!({ "format": 1, "cases": cases })
}

/// Whether one event is the one that was written down. `None`: cannot tell.
fn unchanged(event: &Value) -> Option<bool> {
    let text = |name: &str| event[name].as_str().unwrap();
    // Without what the upload added.
    let mut payload = event["evidence"].clone();
    let fields = payload.as_object_mut().unwrap();
    fields.remove("client_seq");
    if fields.get("client_event_id") == event.get("hash") {
        fields.remove("client_event_id");
    }
    // The upload also makes an object of what was none.
    let mut possible = vec![Value::Object(fields.clone())];
    if fields.is_empty() {
        possible.push(Value::Null);
    }
    if let (1, Some(inner)) = (fields.len(), fields.get("payload")) {
        possible.push(inner.clone());
    }
    let digests = if event["stream"] == "violation" {
        vec![String::new()]
    } else {
        // `to_string` sorts the keys and writes no spaces.
        let digest = |payload: &Value| hex::encode(Sha256::digest(payload.to_string()));
        possible.iter().map(digest).collect()
    };
    let same = digests.iter().any(|digest| {
        let mut hash = Sha256::new();
        hash.update(event["seq"].as_u64().unwrap().to_le_bytes());
        hash.update(event["ts"].as_u64().unwrap().to_le_bytes());
        for part in [text("kind"), text("detail"), digest] {
            hash.update(part);
            hash.update([0]);
        }
        hash.update(text("prev_hash"));
        hex::encode(hash.finalize()) == text("hash")
    });
    fn can_change(value: &Value) -> bool {
        match value {
            Value::Number(number) => number.is_f64(),
            Value::String(text) => text.starts_with("<redacted: thumbnail retention>"),
            Value::Array(values) => values.iter().any(can_change),
            Value::Object(values) => values.values().any(can_change),
            _ => false,
        }
    }
    let harmless = event["stream"] != "violation" && can_change(&payload);
    (same || !harmless).then_some(same)
}

/// Reads nothing but the bodies of the uploads.
fn verdict(bodies: &Value) -> &'static str {
    let bodies = bodies.as_array().unwrap().iter();
    let received = bodies.flat_map(|body| body["events"].as_array().unwrap());
    let checked: Vec<_> = received.clone().map(unchanged).collect();
    // One that came twice counts once.
    let events: HashMap<&str, &Value> = received
        .map(|event| (event["hash"].as_str().unwrap(), event))
        .collect();
    if checked.contains(&Some(false)) {
        return "broken";
    }
    let linked = events.values().all(|event| {
        let seq = event["seq"].as_u64().unwrap();
        let before = events.get(event["prev_hash"].as_str().unwrap());
        seq == 0 || before.is_some_and(|before| before["seq"] == seq - 1)
    });
    if linked && !checked.contains(&None) {
        "in order"
    } else {
        "cannot tell"
    }
}

#[test]
fn a_server_can_check_the_chain_from_what_it_receives() {
    let examples = examples();
    for case in examples["cases"].as_array().unwrap() {
        assert_eq!(
            case["verdict"],
            verdict(&case["bodies"]),
            "{}",
            case["name"]
        );
    }
    if std::env::var_os("AMS_WRITE_EXAMPLES").is_some() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/event_chain_examples.json");
        let text = serde_json::to_string_pretty(&examples).unwrap();
        std::fs::write(file, text + "\n").unwrap();
        return;
    }
    let written: Value = serde_json::from_str(include_str!("event_chain_examples.json")).unwrap();
    assert_eq!(examples, written, "see the top of this file");
}
