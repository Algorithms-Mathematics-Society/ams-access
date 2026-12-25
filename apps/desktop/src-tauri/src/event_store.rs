//! Durable, session-bound event spool. Legacy/unbound files are preserved but
//! never guessed to belong to the next session. Spooled lines and event
//! hashes are unchanged; on upload the local envelope is removed and each
//! event is given the field names the server reads (see `wire_event`).
use crate::held_events::HeldEvents;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const MAX_EVENT_BYTES: usize = 256 * 1024;
pub const MAX_BATCH_BYTES: usize = 1024 * 1024;
const MAX_CHECKPOINT_BYTES: u64 = 4096;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct SessionBinding {
    key: String,
}

impl SessionBinding {
    pub fn new(api_url: &str, session_id: &str) -> io::Result<Self> {
        let origin = api_url.trim().trim_end_matches('/');
        let session = session_id.trim();
        if origin.is_empty() || session.is_empty() {
            return Err(invalid("event binding requires an origin and session"));
        }
        // Length delimiters prevent ambiguous concatenation; identifiers never
        // become filesystem paths and no bearer token is persisted.
        let mut hash = Sha256::new();
        hash.update((origin.len() as u64).to_le_bytes());
        hash.update(origin.as_bytes());
        hash.update(session.as_bytes());
        Ok(Self {
            key: hex::encode(hash.finalize()),
        })
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventStream {
    Violation,
    Proctoring,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    stream: EventStream,
    event: Value,
}

/// Validate required wire types without normalizing values or repairing hashes.
/// A syntactically valid JSON object can otherwise poison the HTTP queue.
fn valid_event(event: &Value, stream: EventStream) -> bool {
    let Some(object) = event.as_object() else {
        return false;
    };
    object.get("kind").is_some_and(Value::is_string)
        && object.get("detail").is_some_and(Value::is_string)
        && object.get("ts").is_some_and(Value::is_u64)
        && object.get("seq").is_none_or(Value::is_u64)
        && object.get("hash").is_none_or(Value::is_string)
        && object.get("prev_hash").is_none_or(Value::is_string)
        && (!matches!(stream, EventStream::Proctoring) || object.contains_key("payload"))
}

/// How far a webview-supplied event time may sit from the native clock (24 h).
/// Beyond it the value is a bug or tampering, not clock skew, and is ignored.
const MAX_WEBVIEW_TIME_SKEW_MS: u64 = 24 * 60 * 60 * 1000;

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` for a Unix time in milliseconds.
fn rfc3339_utc(unix_ms: u64) -> String {
    let (secs, millis) = (unix_ms / 1000, unix_ms % 1000);
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let (era, doe) = (z / 146_097, z % 146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Give a spooled event the names the server's event schema reads.
///
/// The spool records `payload` and `ts`; the server reads `evidence`,
/// `occurred_at` and `severity` and ignores everything else, so native rows
/// used to arrive with no evidence and no client time. The payload moves to
/// `evidence` unchanged, joined by the chain hash and sequence as a stable id
/// (`client_event_id`, `client_seq`): uploads are at-least-once, and that id
/// would let the server recognise a retried batch. It does not do so today
/// (ams-api stores every event it receives). `kind`, `detail`, `ts` and the
/// chain fields stay as recorded.
fn wire_event(event: &mut Value) {
    let Some(object) = event.as_object_mut() else {
        return;
    };
    let mut evidence = match object.remove("payload") {
        Some(Value::Object(payload)) => payload,
        Some(Value::Null) | None => serde_json::Map::new(),
        Some(other) => serde_json::Map::from_iter([("payload".to_owned(), other)]),
    };
    if let Some(severity) = evidence.get("severity").and_then(Value::as_str) {
        if matches!(severity, "info" | "warning" | "critical") {
            object.insert("severity".into(), severity.into());
        }
    }
    // An id the webview gave the signal wins: it is the id the recorder and
    // the webview claim (claim_for_webview), so only one of them sends it.
    if let Some(hash) = object.get("hash").filter(|hash| hash.is_string()) {
        if !evidence.contains_key("client_event_id") {
            evidence.insert("client_event_id".into(), hash.clone());
        }
    }
    if let Some(seq) = object.get("seq").filter(|seq| seq.is_u64()) {
        evidence.insert("client_seq".into(), seq.clone());
    }
    // A webview signal carries the time it was raised (`frontend_ts`), which
    // its webview copy, if any, also carries; otherwise the arrival time.
    // It is used only when plausible: an absurd value formats to a year the
    // server cannot parse, and it then rejects the whole batch.
    let native = object.get("ts").and_then(Value::as_u64);
    let raised = evidence
        .get("frontend_ts")
        .and_then(Value::as_u64)
        .filter(|raised| {
            *raised != 0 && native.is_none_or(|ts| ts.abs_diff(*raised) <= MAX_WEBVIEW_TIME_SKEW_MS)
        });
    if let Some(ts) = raised.or(native) {
        object.insert("occurred_at".into(), rfc3339_utc(ts).into());
    }
    object.insert("evidence".into(), Value::Object(evidence));
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Checkpoint {
    offset: u64,
    // Ties a checkpoint to the exact bytes acknowledged, detecting truncation
    // or replacement rather than silently skipping new contents at old offsets.
    #[serde(default)]
    last_line_hash: String,
    #[serde(default)]
    last_line_start: u64,
    #[serde(default)]
    discarding_oversized_line: bool,
}

#[derive(Debug)]
pub struct UploadBatch {
    pub events: Vec<Value>,
    /// Encoded once on the blocking reader, reused verbatim by the uploader.
    pub body: Vec<u8>,
    pub notices: Vec<String>,
    path: PathBuf,
    binding: SessionBinding,
    start_offset: u64,
    checkpoint: Checkpoint,
    /// Set for events that are only in memory: the id of the last one.
    held_through: Option<u64>,
}

#[derive(Debug)]
pub enum Appended {
    /// On the disk, with its size.
    Stored(usize),
    /// The disk refused it. It is kept in memory and sent from there.
    Held(usize, io::Error),
}

#[derive(Default)]
struct State {
    publication: Option<AppendPublication>,
    held: HeldEvents,
    /// Acknowledged batches whose checkpoint the disk refused, so that they are not
    /// sent again.
    acknowledged: HashMap<PathBuf, Checkpoint>,
}

pub struct EventStore {
    root: PathBuf,
    run_key: String,
    // A partial append must be detected before a later append; in-process
    // writers also cannot interleave JSON lines.
    io_lock: Mutex<State>,
    /// Stands for a full disk: half of what is written arrives.
    #[cfg(test)]
    pub(crate) full: std::sync::atomic::AtomicBool,
}

// Keep the published inode and directory alive while cached. Holding their
// handles prevents inode-number reuse after unlink/replacement from making a
// different file appear to be the same already-synced directory entry.
#[cfg(unix)]
struct AppendPublication {
    path: PathBuf,
    identity: (u64, u64, u64, u64),
    _file: File,
    directory: File,
}
#[cfg(not(unix))]
type AppendPublication = ();

impl EventStore {
    pub fn new(root: PathBuf, run_id: &str) -> Self {
        Self {
            root: root.join("bound-events-v1"),
            run_key: hex::encode(Sha256::digest(run_id.as_bytes())),
            io_lock: Mutex::default(),
            #[cfg(test)]
            full: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn directory(&self, binding: Option<&SessionBinding>) -> PathBuf {
        self.root
            .join(binding.map_or("unbound", |b| b.key.as_str()))
    }

    /// Store an event, or keep it in memory when the disk refuses it. Without a
    /// session it would never be sent, so then a refusal is an error.
    pub fn append<T: Serialize>(
        &self,
        binding: Option<&SessionBinding>,
        stream: EventStream,
        entry: &T,
    ) -> io::Result<Appended> {
        let event = serde_json::to_value(entry).map_err(invalid)?;
        if !valid_event(&event, stream) {
            return Err(invalid(
                "event is missing required audit fields or has invalid wire types",
            ));
        }
        let mut line = serde_json::to_vec(&Envelope { stream, event }).map_err(invalid)?;
        line.push(b'\n');
        let size = line.len();
        if size > MAX_EVENT_BYTES {
            return Err(invalid("event exceeds local spool size limit"));
        }
        let mut state = self.lock();
        let Some(session) = binding else {
            self.write_lines(&mut state, None, &line)?;
            return Ok(Appended::Stored(size));
        };
        // Never before the ones that already wait.
        let refused = if state.held.holds(session) {
            state.held.push(session, line);
            self.write_down(&mut state, session)
        } else {
            self.write_lines(&mut state, binding, &line)
                .inspect_err(|_| state.held.push(session, line))
        };
        Ok(match refused {
            Ok(()) => Appended::Stored(size),
            Err(error) => Appended::Held(size, error),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Whether anything waits in memory for the disk.
    pub fn waits_for_room(&self) -> bool {
        let state = self.lock();
        !state.held.is_empty() || !state.acknowledged.is_empty()
    }

    /// Put on the disk what it refused before. Only while no batch is on its way:
    /// what is written here would be sent a second time.
    pub fn write_down_held(&self) -> io::Result<()> {
        let mut state = self.lock();
        for binding in state.held.bindings() {
            state.held.not_sending(&binding);
            self.write_down(&mut state, &binding)?;
        }
        for (path, checkpoint) in state.acknowledged.clone() {
            self.save_checkpoint(&path, &checkpoint)?;
            state.acknowledged.remove(&path);
        }
        Ok(())
    }

    /// Write all events held for a session, or none.
    fn write_down(&self, state: &mut State, binding: &SessionBinding) -> io::Result<()> {
        let Some((lines, closed)) = state.held.to_write(binding) else {
            return if state.held.holds(binding) {
                Err(io::Error::other("earlier events are being sent"))
            } else {
                Ok(())
            };
        };
        self.write_lines(state, Some(binding), &lines)?;
        state.held.written(binding);
        if closed {
            // The events are safe. Without the mark their file only stays longer.
            if let Err(error) = self.mark_closed(state, binding) {
                eprintln!("AMS local event storage: close event run: {error}");
            }
        }
        Ok(())
    }

    fn write_all(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        #[cfg(test)]
        if self.full.load(std::sync::atomic::Ordering::SeqCst) {
            file.write_all(&bytes[..bytes.len() / 2])?;
            return Err(io::ErrorKind::StorageFull.into());
        }
        file.write_all(bytes)
    }

    fn save_checkpoint(&self, path: &Path, checkpoint: &Checkpoint) -> io::Result<()> {
        #[cfg(test)]
        if self.full.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(io::ErrorKind::StorageFull.into());
        }
        write_checkpoint(path, checkpoint)
    }

    /// Append whole lines to this run's file. After an error none of them is in it.
    fn write_lines(
        &self,
        state: &mut State,
        binding: Option<&SessionBinding>,
        lines: &[u8],
    ) -> io::Result<()> {
        // Any error invalidates publication knowledge. We still open the path
        // and inspect the actual tail every time, including after external
        // edits, truncation, or a partial previous write.
        let previous = state.publication.take();
        #[cfg(not(unix))]
        let _ = previous;
        let directory = self.directory(binding);
        let directory_metadata = private_directory(&directory)?;
        #[cfg(not(unix))]
        let _ = directory_metadata;
        let path = directory.join(format!("{}.jsonl", self.run_key));
        let reopened = match while_held(|| fs::remove_file(path.with_extension("closed"))) {
            Ok(()) => true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        #[cfg(not(unix))]
        let _ = reopened;
        let mut options = private_options();
        options.create(true).read(true).append(true);
        let mut file = while_held(|| options.open(&path))?;
        let metadata = file.metadata()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o777 != 0o600 {
                file.set_permissions(fs::Permissions::from_mode(0o600))?;
            }
        }
        let length = metadata.len();
        let mut delimiter: &[u8] = b"";
        if length > 0 {
            file.seek(SeekFrom::End(-1))?;
            let mut last = [0];
            file.read_exact(&mut last)?;
            if last[0] != b'\n' {
                // Preserve the incomplete bytes, but delimit them so a failed
                // write cannot poison every later append in this process.
                // The reader quarantines malformed content before advancing.
                delimiter = b"\n";
            }
        }
        let written = self
            .write_all(&mut file, delimiter)
            .and_then(|()| self.write_all(&mut file, lines))
            .and_then(|()| file.sync_data());
        #[cfg(unix)]
        let written = written.and_then(|()| {
            use std::os::unix::fs::MetadataExt;
            let identity = (
                metadata.dev(),
                metadata.ino(),
                directory_metadata.dev(),
                directory_metadata.ino(),
            );
            let existing = previous
                .filter(|entry| entry.path == path && entry.identity == identity && !reopened);
            if let Some(entry) = existing {
                return Ok((identity, entry.directory));
            }
            let directory = File::open(&directory)?;
            directory.sync_all()?;
            Ok((identity, directory))
        });
        #[cfg(unix)]
        let written = written.map(|(identity, directory)| {
            state.publication = Some(AppendPublication {
                path: path.clone(),
                identity,
                _file: file,
                directory,
            });
        });
        written.or_else(|error| {
            // The caller keeps these lines and sends them from memory, so none may
            // stay here and be sent as well. Shortening a file needs no room. A
            // second handle, because Windows does not shorten one opened to append.
            let whole = length + (delimiter.len() + lines.len()) as u64;
            let cut = OpenOptions::new()
                .write(true)
                .open(&path)
                .and_then(|file| file.set_len(length));
            match cut.and_then(|()| fs::metadata(&path)) {
                Err(_) if fs::metadata(&path).is_ok_and(|now| now.len() >= whole) => Ok(()),
                _ => Err(error),
            }
        })
    }

    /// Returns a bounded batch from one run of this session, including previous
    /// app runs. A batch retains its immutable destination even if UI config
    /// changes while the HTTP request is in flight.
    pub fn next_batch(
        &self,
        binding: &SessionBinding,
        max_events: usize,
        max_bytes: usize,
    ) -> io::Result<Option<UploadBatch>> {
        if max_events == 0 || max_bytes == 0 {
            return Err(invalid("batch limits must be positive"));
        }
        let max_bytes = max_bytes.min(MAX_BATCH_BYTES);
        let mut state = self.lock();
        // The caller sends one batch at a time, so an earlier one has ended. What
        // the disk still refuses is sent from memory, after the stored events.
        state.held.not_sending(binding);
        let _ = self.write_down(&mut state, binding);
        let directory = self.directory(Some(binding));
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            // Nothing is stored there, so what is in memory is all there is.
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return held_batch(&mut state.held, binding, max_events, max_bytes)
            }
            Err(err) => return Err(err),
        };
        // Do not accumulate a list of every historical file in memory.
        for entry in entries {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            let mut notices = Vec::new();
            let checkpoint = match state.acknowledged.get(&path) {
                Some(checkpoint) => checkpoint.clone(),
                None => recover_checkpoint(&path, &mut notices)?,
            };
            let mut file = File::open(&path)?;
            file.seek(SeekFrom::Start(checkpoint.offset))?;
            let mut reader = BufReader::new(file);
            let mut next = checkpoint.clone();
            let mut events = Vec::new();
            let mut body = b"{\"events\":[".to_vec();
            let mut bytes = 0;
            let mut scanned = 0;
            while events.len() < max_events.min(200) && scanned < 4 * MAX_BATCH_BYTES {
                let mut line = Vec::new();
                reader
                    .by_ref()
                    .take(MAX_EVENT_BYTES as u64)
                    .read_until(b'\n', &mut line)?;
                if line.is_empty() {
                    break;
                }
                scanned += line.len();
                let oversized = next.discarding_oversized_line
                    || (line.len() == MAX_EVENT_BYTES && !line.ends_with(b"\n"));
                if !oversized && !line.ends_with(b"\n") {
                    break; // Incomplete tail stays pending until delimited by append.
                }
                let decoded = if oversized {
                    None
                } else {
                    serde_json::from_slice::<Envelope>(&line).ok()
                };
                let event = match decoded {
                    Some(envelope) if valid_event(&envelope.event, envelope.stream) => {
                        upload_event(envelope)?
                    }
                    _ => {
                        let reason = if oversized {
                            "oversized event fragment"
                        } else {
                            "malformed event"
                        };
                        quarantine_fragment(&path, next.offset, &line, reason)?;
                        if notices.len() < 8 {
                            notices.push(format!("spool_corruption: {reason} at byte {}; original bytes preserved; hash-chain gap is explicit", next.offset));
                        }
                        next.last_line_start = next.offset;
                        next.offset += line.len() as u64;
                        next.last_line_hash = hex::encode(Sha256::digest(&line));
                        next.discarding_oversized_line = oversized && !line.ends_with(b"\n");
                        continue;
                    }
                };
                let before = body.len();
                if !events.is_empty() {
                    body.push(b',');
                }
                serde_json::to_writer(&mut body, &event).map_err(invalid)?;
                let wire_bytes = body.len() - before + usize::from(events.is_empty());
                if bytes + wire_bytes > max_bytes {
                    body.truncate(before);
                    if events.is_empty() {
                        return Err(invalid("batch byte limit is smaller than pending event"));
                    }
                    break;
                }
                next.last_line_start = next.offset;
                next.offset += line.len() as u64;
                next.last_line_hash = hex::encode(Sha256::digest(&line));
                bytes += wire_bytes;
                events.push(event);
            }
            if !events.is_empty() || next.offset != checkpoint.offset || !notices.is_empty() {
                body.extend_from_slice(b"]}");
                return Ok(Some(UploadBatch {
                    events,
                    body,
                    notices,
                    path,
                    binding: binding.clone(),
                    start_offset: checkpoint.offset,
                    checkpoint: next,
                    held_through: None,
                }));
            }
        }
        held_batch(&mut state.held, binding, max_events, max_bytes)
    }

    /// Bounded diagnostic history only (never an upload cursor): inspect at
    /// most 32 recent run files and 4 MiB total, retaining at most 1,000 events.
    /// `None` means pre-session history, not every participant's history.
    pub fn recent_history(
        &self,
        binding: Option<&SessionBinding>,
        max: usize,
    ) -> io::Result<Vec<Value>> {
        let _guard = self.lock();
        let limit = max.min(1000);
        if limit == 0 {
            return Ok(Vec::new());
        }
        let entries = match fs::read_dir(self.directory(binding)) {
            Ok(entries) => entries,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        let mut paths = Vec::new();
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            let modified = entry.metadata()?.modified()?;
            paths.push((modified, path));
            paths.sort_by_key(|entry| std::cmp::Reverse(entry.0));
            paths.truncate(32);
        }
        let mut remaining_bytes = 4 * MAX_BATCH_BYTES;
        let mut events = std::collections::VecDeque::new();
        // Most recently written files first; reverse records within each file.
        for (_, path) in paths {
            if events.len() >= limit || remaining_bytes == 0 {
                break;
            }
            let mut file = File::open(path)?;
            let length = file.metadata()?.len();
            let take = length.min(remaining_bytes.min(MAX_BATCH_BYTES) as u64);
            let start = length - take;
            file.seek(SeekFrom::Start(start))?;
            let mut bytes = Vec::with_capacity(take as usize);
            file.take(take).read_to_end(&mut bytes)?;
            remaining_bytes -= bytes.len();
            let first = if start > 0 {
                bytes
                    .iter()
                    .position(|b| *b == b'\n')
                    .map_or(bytes.len(), |i| i + 1)
            } else {
                0
            };
            let Some(last) = bytes.iter().rposition(|b| *b == b'\n') else {
                continue;
            };
            if first > last {
                continue;
            }
            for line in bytes[first..=last].split_inclusive(|b| *b == b'\n').rev() {
                if events.len() >= limit {
                    break;
                }
                let Ok(envelope) = serde_json::from_slice::<Envelope>(line) else {
                    continue;
                };
                if !valid_event(&envelope.event, envelope.stream) {
                    continue;
                }
                let mut event = envelope.event;
                let Some(object) = event.as_object_mut() else {
                    continue;
                };
                object.insert(
                    "stream".into(),
                    serde_json::to_value(envelope.stream).map_err(invalid)?,
                );
                events.push_front(event);
            }
        }
        Ok(events.into_iter().collect())
    }

    /// Explicitly close this run on session disarm; append reopens it.
    pub fn close_binding(&self, binding: &SessionBinding) -> io::Result<()> {
        let mut state = self.lock();
        state.held.close(binding);
        self.mark_closed(&mut state, binding)
    }

    fn mark_closed(&self, state: &mut State, binding: &SessionBinding) -> io::Result<()> {
        state.publication = None;
        let path = self
            .directory(Some(binding))
            .join(format!("{}.jsonl", self.run_key));
        if !path.exists() {
            return Ok(());
        }
        let mut options = private_options();
        options.create(true).truncate(true).write(true);
        let mut marker = options.open(path.with_extension("closed"))?;
        marker.write_all(b"closed after local session disarm\n")?;
        marker.sync_all()?;
        sync_directory(path.parent().expect("run parent"))
    }

    /// Thirty-day local diagnostics retention. Only fully acknowledged runs
    /// from prior app processes qualify; any quarantine evidence protects the
    /// entire run. Active/unbound/legacy/unacknowledged data are never deleted.
    pub fn cleanup_acknowledged(&self, now: std::time::SystemTime) -> io::Result<usize> {
        let _guard = self.lock();
        let roots = match fs::read_dir(&self.root) {
            Ok(roots) => roots,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error),
        };
        let mut removed = 0;
        for root in roots {
            let root = root?;
            if root.file_name() == "unbound" || !root.file_type()?.is_dir() {
                continue;
            }
            for entry in fs::read_dir(root.path())? {
                let path = entry?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("jsonl")
                    || path.file_stem().and_then(|s| s.to_str()) == Some(&self.run_key)
                    || path.with_extension("quarantine").exists()
                    || !path.with_extension("closed").is_file()
                {
                    continue;
                }
                let metadata = fs::metadata(&path)?;
                if now.duration_since(metadata.modified()?).unwrap_or_default()
                    < std::time::Duration::from_secs(30 * 24 * 60 * 60)
                {
                    continue;
                }
                let Ok(checkpoint) = read_checkpoint(&path) else {
                    continue;
                };
                if checkpoint.offset != metadata.len() || checkpoint.discarding_oversized_line {
                    continue;
                }
                if validate_checkpoint(&mut File::open(&path)?, &checkpoint).is_err() {
                    continue;
                }
                fs::remove_file(&path)?;
                // Removing the acknowledged spool first is crash-safe: a stray
                // checkpoint is ignored, whereas removing it first could replay.
                match fs::remove_file(path.with_extension("checkpoint.json")) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                fs::remove_file(path.with_extension("closed"))?;
                sync_directory(path.parent().expect("spool parent"))?;
                removed += 1;
                if removed == 64 {
                    return Ok(removed);
                }
            }
        }
        Ok(removed)
    }

    /// Strip candidate face thumbnails from spools older than
    /// [`THUMBNAIL_RETENTION_SECS`], whatever state the run is in.
    ///
    /// `cleanup_acknowledged` deletes a run only once it is closed, thirty
    /// days old, fully acknowledged and unquarantined, and it skips `unbound`
    /// entirely. Every other run keeps its files for good, and if upload has
    /// been failing, or the app crashed before close, the thing kept for good
    /// is a set of JPEGs of someone's face. Retention that depends on a
    /// successful upload is not retention.
    ///
    /// So this is deliberately not a deletion. The diagnostic record is what
    /// makes an unacknowledged run worth keeping: the event kinds, their
    /// timestamps, the face counts. Only the image goes.
    ///
    /// **The replacement is written in place, byte for byte.** Checkpoints
    /// record absolute offsets into the spool and `cleanup_acknowledged`
    /// compares one against the file length, so a rewrite that changed any
    /// length would desynchronise resumption and could replay or skip events.
    /// The marker is therefore padded with spaces to the exact width of the
    /// data URL it replaces, still valid JSON, still the same offsets, and
    /// no longer an image.
    pub fn redact_stale_thumbnails(&self, now: std::time::SystemTime) -> io::Result<usize> {
        let _guard = self.lock();
        let roots = match fs::read_dir(&self.root) {
            Ok(roots) => roots,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error),
        };
        let mut redacted = 0;
        for root in roots {
            let root = root?;
            // `unbound` is included here, unlike in the deletion pass: a run
            // that never got a session binding is exactly the kind that is
            // never acknowledged and never cleaned.
            if !root.file_type()?.is_dir() {
                continue;
            }
            for entry in fs::read_dir(root.path())? {
                let path = entry?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                    continue;
                }
                // Never the spool this process is still appending to.
                if path.file_stem().and_then(|s| s.to_str()) == Some(&self.run_key) {
                    continue;
                }
                let metadata = fs::metadata(&path)?;
                if now.duration_since(metadata.modified()?).unwrap_or_default()
                    < std::time::Duration::from_secs(THUMBNAIL_RETENTION_SECS)
                {
                    continue;
                }
                let mut bytes = fs::read(&path)?;
                let changed = redact_thumbnails_in_place(&mut bytes);
                if changed.is_empty() {
                    continue;
                }
                // Only the images, in the file as it is. Emptied and written
                // again, it would lose its unsent events to a power cut.
                let mut file = OpenOptions::new().write(true).open(&path)?;
                for part in changed {
                    file.seek(SeekFrom::Start(part.start as u64))?;
                    file.write_all(&bytes[part])?;
                }
                file.sync_all()?;
                redacted += 1;
            }
        }
        Ok(redacted)
    }

    /// Call only after the exact returned batch received a successful HTTP
    /// response. This is at-least-once delivery: a crash before acknowledgment
    /// can replay events; server-side identity handles any deduplication.
    pub fn acknowledge(&self, binding: &SessionBinding, batch: &UploadBatch) -> io::Result<()> {
        let mut state = self.lock();
        if let Some(id) = batch.held_through.filter(|_| binding == &batch.binding) {
            state.held.sent(binding, id);
            return Ok(());
        }
        if binding != &batch.binding
            || batch.path.parent() != Some(self.directory(Some(binding)).as_path())
        {
            return Err(invalid("batch belongs to another session or event store"));
        }
        let current = match state.acknowledged.get(&batch.path) {
            Some(checkpoint) => checkpoint.clone(),
            None => read_checkpoint(&batch.path)?,
        };
        if current.offset == batch.checkpoint.offset
            && current.last_line_hash == batch.checkpoint.last_line_hash
        {
            return Ok(()); // Safe repeated acknowledgment.
        }
        if current.offset != batch.start_offset {
            return Err(invalid("stale event batch acknowledgment"));
        }
        validate_checkpoint(&mut File::open(&batch.path)?, &batch.checkpoint)?;
        // Sent is sent, also when the disk has no room to say so.
        match self.save_checkpoint(&batch.path, &batch.checkpoint) {
            Ok(()) => drop(state.acknowledged.remove(&batch.path)),
            Err(error) => {
                eprintln!("AMS local event storage: save event checkpoint: {error}");
                let checkpoint = batch.checkpoint.clone();
                state.acknowledged.insert(batch.path.clone(), checkpoint);
            }
        }
        Ok(())
    }

    /// Record that the server refused this batch for good, before it is
    /// acknowledged so later evidence can move. The events stay in the spool
    /// at the recorded offsets, and the quarantine record keeps retention
    /// from ever deleting the run.
    pub fn quarantine_refused(
        &self,
        binding: &SessionBinding,
        batch: &UploadBatch,
        reason: &str,
    ) -> io::Result<()> {
        let _guard = self.lock();
        if binding != &batch.binding {
            return Err(invalid("batch belongs to another session"));
        }
        if batch.held_through.is_some() {
            return Ok(()); // Not in the spool, so there is nothing to mark.
        }
        let directory = batch.path.with_extension("quarantine");
        private_directory(&directory)?;
        let mut options = private_options();
        options.write(true).create(true).truncate(true);
        let mut file =
            options.open(directory.join(format!("refused-{}.json", batch.start_offset)))?;
        serde_json::to_writer(
            &mut file,
            &serde_json::json!({"offset": batch.start_offset, "end_offset": batch.checkpoint.offset, "events": batch.events.len(), "reason": reason, "server_refused": true}),
        )
        .map_err(invalid)?;
        file.sync_all()?;
        sync_directory(&directory)?;
        sync_directory(batch.path.parent().expect("spool parent"))
    }
}

/// A stored or held event as the server takes it.
fn upload_event(envelope: Envelope) -> io::Result<Value> {
    let mut event = envelope.event;
    event.as_object_mut().expect("object checked").insert(
        "stream".into(),
        serde_json::to_value(envelope.stream).map_err(invalid)?,
    );
    wire_event(&mut event);
    Ok(event)
}

/// The next events of a session that are only in memory.
fn held_batch(
    held: &mut HeldEvents,
    binding: &SessionBinding,
    max_events: usize,
    max_bytes: usize,
) -> io::Result<Option<UploadBatch>> {
    let mut events = Vec::new();
    let mut body = b"{\"events\":[".to_vec();
    let mut held_through = None;
    for (id, line) in held.send(binding).take(max_events.min(200)) {
        let event = upload_event(serde_json::from_slice(line).map_err(invalid)?)?;
        let bytes = serde_json::to_vec(&event).map_err(invalid)?;
        if !events.is_empty() {
            if body.len() + bytes.len() > max_bytes {
                break;
            }
            body.push(b',');
        }
        body.extend_from_slice(&bytes);
        events.push(event);
        held_through = Some(id);
    }
    body.extend_from_slice(b"]}");
    Ok(held_through.is_some().then(|| UploadBatch {
        events,
        body,
        notices: Vec::new(),
        path: PathBuf::new(),
        binding: binding.clone(),
        start_offset: 0,
        checkpoint: Checkpoint::default(),
        held_through,
    }))
}

/// Prefer full event identity, including hash/sequence, over timestamp + kind:
/// distinct same-millisecond incidents must not collapse in diagnostics.
pub fn event_identity<T: Serialize>(entry: &T) -> io::Result<String> {
    let value = serde_json::to_value(entry).map_err(invalid)?;
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(&value).map_err(invalid)?,
    )))
}

/// Repeats file work while another program, such as a virus scanner or a
/// backup, holds the file. Only Windows locks files that way, and otherwise the
/// event would be missing from the record of the exam.
fn while_held<T>(mut work: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    #[cfg(windows)]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{Duration, Instant};
        // A file that stays closed to this app does not delay every event.
        static GAVE_UP: AtomicBool = AtomicBool::new(false);
        let began = Instant::now();
        loop {
            let result = work();
            // Access denied, sharing violation, lock violation.
            let held = matches!(&result, Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)));
            if !held {
                GAVE_UP.store(false, Ordering::Relaxed);
                return result;
            }
            if began.elapsed() >= Duration::from_secs(3) || GAVE_UP.load(Ordering::Relaxed) {
                GAVE_UP.store(true, Ordering::Relaxed);
                return result;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    #[cfg(not(windows))]
    work()
}

fn write_checkpoint(path: &Path, checkpoint: &Checkpoint) -> io::Result<()> {
    let checkpoint_path = path.with_extension("checkpoint.json");
    let temporary = path.with_extension("checkpoint.tmp");
    let mut options = private_options();
    options.create(true).write(true).truncate(true);
    let mut file = options.open(&temporary)?;
    tighten_permissions(&temporary)?;
    serde_json::to_writer(&mut file, checkpoint).map_err(invalid)?;
    file.sync_all()?;
    drop(file);
    while_held(|| fs::rename(&temporary, &checkpoint_path))?;
    sync_directory(checkpoint_path.parent().expect("checkpoint parent"))
}

fn quarantine_fragment(path: &Path, offset: u64, bytes: &[u8], reason: &str) -> io::Result<()> {
    let directory = path.with_extension("quarantine");
    private_directory(&directory)?;
    let evidence = directory.join(format!(
        "{offset}-{}.bin",
        hex::encode(Sha256::digest(bytes))
    ));
    let mut options = private_options();
    options.write(true).create(true).truncate(true);
    let mut file = options.open(evidence)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    let metadata = directory.join(format!("{offset}.json"));
    let mut file = options.open(metadata)?;
    serde_json::to_writer(&mut file, &serde_json::json!({"offset":offset,"bytes":bytes.len(),"reason":reason,"hash_chain_gap":true})).map_err(invalid)?;
    file.sync_all()?;
    sync_directory(&directory)?;
    sync_directory(path.parent().expect("spool parent"))
}

fn recover_checkpoint(path: &Path, notices: &mut Vec<String>) -> io::Result<Checkpoint> {
    let candidate = read_checkpoint(path).and_then(|checkpoint| {
        validate_checkpoint(&mut File::open(path)?, &checkpoint)?;
        Ok(checkpoint)
    });
    match candidate {
        Ok(checkpoint) => Ok(checkpoint),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof
            ) =>
        {
            let quarantine = path.with_extension("quarantine");
            private_directory(&quarantine)?;
            let checkpoint_path = path.with_extension("checkpoint.json");
            if checkpoint_path.exists() {
                let unique = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos();
                fs::rename(
                    &checkpoint_path,
                    quarantine.join(format!("checkpoint-{unique}.json")),
                )?;
                sync_directory(&quarantine)?;
            }
            let initial = Checkpoint::default();
            write_checkpoint(path, &initial)?;
            notices.push(format!("spool_checkpoint_replay: {error}; original checkpoint preserved; replaying this same session/run from byte zero"));
            Ok(initial)
        }
        Err(error) => Err(error),
    }
}

fn read_checkpoint(path: &Path) -> io::Result<Checkpoint> {
    let file = match File::open(path.with_extension("checkpoint.json")) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Checkpoint::default()),
        Err(err) => return Err(err),
    };
    if file.metadata()?.len() > MAX_CHECKPOINT_BYTES {
        return Err(invalid("event checkpoint exceeds size limit"));
    }
    serde_json::from_reader(file.take(MAX_CHECKPOINT_BYTES + 1)).map_err(invalid)
}

fn validate_checkpoint(file: &mut File, checkpoint: &Checkpoint) -> io::Result<()> {
    if checkpoint.offset > file.metadata()?.len() {
        return Err(invalid("event spool was truncated below its checkpoint"));
    }
    if checkpoint.offset == 0 {
        if checkpoint.last_line_start != 0
            || !checkpoint.last_line_hash.is_empty()
            || checkpoint.discarding_oversized_line
        {
            return Err(invalid("nonempty state in an initial event checkpoint"));
        }
        return Ok(());
    }
    let length = checkpoint
        .offset
        .checked_sub(checkpoint.last_line_start)
        .filter(|n| *n > 0 && *n <= MAX_EVENT_BYTES as u64)
        .ok_or_else(|| invalid("invalid event checkpoint range"))?;
    file.seek(SeekFrom::Start(checkpoint.last_line_start))?;
    let mut line = vec![0; length as usize];
    file.read_exact(&mut line)?;
    if checkpoint.discarding_oversized_line == line.ends_with(b"\n")
        || hex::encode(Sha256::digest(&line)) != checkpoint.last_line_hash
    {
        return Err(invalid("event checkpoint does not match spool contents"));
    }
    Ok(())
}

fn invalid(message: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}
fn private_options() -> OpenOptions {
    #[cfg(unix)]
    let options = {
        use std::os::unix::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.mode(0o600);
        options
    };
    #[cfg(not(unix))]
    let options = OpenOptions::new();
    options
}
fn private_directory(path: &Path) -> io::Result<fs::Metadata> {
    // A synced file and leaf directory are insufficient when their ancestors
    // were just created: their names must also survive a power failure. Record
    // missing entries first, then publish them durably from the leaf upwards.
    let mut missing = Vec::new();
    let mut ancestor = path;
    let existing = loop {
        match fs::metadata(ancestor) {
            Ok(metadata) => break metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(ancestor);
                ancestor = ancestor
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new("."));
            }
            Err(error) => return Err(error),
        }
    };
    if missing.is_empty() {
        if !existing.is_dir() {
            return Err(invalid("event directory is not a directory"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if existing.permissions().mode() & 0o777 != 0o700 {
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            }
        }
        return Ok(existing);
    }
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    for created in missing {
        let parent = created
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        sync_directory(parent)?;
    }
    fs::metadata(path)
}
#[cfg(unix)]
fn tighten_permissions(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}
#[cfg(not(unix))]
fn tighten_permissions(_: &Path) -> io::Result<()> {
    Ok(())
}
/// How long a face thumbnail may sit in a local spool.
///
/// Much shorter than the thirty-day diagnostic retention, because the two are
/// not the same kind of data: a line saying `face_missing at 14:02` is a
/// record, and a JPEG of someone's face is a photograph of a person.
pub const THUMBNAIL_RETENTION_SECS: u64 = 7 * 24 * 60 * 60;

const THUMBNAIL_KEY: &[u8] = b"\"thumbnail\":\"";
const REDACTED_MARKER: &[u8] = b"<redacted: thumbnail retention>";

/// Overwrite every `payload.thumbnail` value with a same-length marker.
///
/// Returns the places that changed. Works on bytes rather than parsed JSON
/// for two reasons: a spool is append-only JSONL that may contain a partially
/// written final line, and re-serialising would change widths. Every offset in
/// the file survives this untouched.
///
/// JSON strings may not contain a raw quote, so the first unescaped `"` ends
/// the value; a backslash escape is skipped over rather than counted.
fn redact_thumbnails_in_place(bytes: &mut [u8]) -> Vec<std::ops::Range<usize>> {
    let mut changed = Vec::new();
    let mut at = 0usize;
    while let Some(found) = find_subslice(&bytes[at..], THUMBNAIL_KEY) {
        let value_start = at + found + THUMBNAIL_KEY.len();
        let mut end = value_start;
        while end < bytes.len() {
            match bytes[end] {
                b'\\' => end += 2,
                b'"' => break,
                _ => end += 1,
            }
        }
        if end > bytes.len() {
            break; // a truncated final line: leave it alone
        }
        let width = end.saturating_sub(value_start);
        // `null` is what a presence_ok sample carries, and an already redacted
        // value must not be rewritten on every pass.
        let already = width >= REDACTED_MARKER.len()
            && &bytes[value_start..value_start + REDACTED_MARKER.len()] == REDACTED_MARKER;
        if width > 0 && !already {
            for (offset, slot) in bytes[value_start..end].iter_mut().enumerate() {
                *slot = *REDACTED_MARKER.get(offset).unwrap_or(&b' ');
            }
            changed.push(value_start..end);
        }
        at = end.max(value_start + 1);
    }
    changed
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(unix)]
fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}
#[cfg(not(unix))]
fn sync_directory(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "ams-event-store-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn store(&self, run: &str) -> EventStore {
            EventStore::new(self.0.clone(), run)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn binding(session: &str) -> SessionBinding {
        SessionBinding::new("https://exam.invalid", session).unwrap()
    }
    fn event(seq: u64) -> Value {
        json!({"kind":"focus", "ts": 7, "seq":seq,"detail":"example", "payload":null, "hash":format!("event-{seq}")})
    }
    fn pending(store: &EventStore, binding: &SessionBinding) -> UploadBatch {
        store
            .next_batch(binding, 200, MAX_BATCH_BYTES)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn encoded_upload_body_matches_events_without_another_serialization_pass() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let binding = binding("session");
        for seq in 0..3 {
            store
                .append(Some(&binding), EventStream::Violation, &event(seq))
                .unwrap();
        }
        let batch = pending(&store, &binding);
        let decoded: Value = serde_json::from_slice(&batch.body).unwrap();
        assert_eq!(decoded["events"], Value::Array(batch.events));
    }
    /// As a virus scanner that has just seen the file change.
    #[cfg(windows)]
    #[test]
    fn a_file_held_for_a_second_loses_no_event_and_no_progress() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Duration;
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let binding = binding("session");
        let add = |seq| store.append(Some(&binding), EventStream::Violation, &event(seq));
        add(0).unwrap();
        let path = pending(&store, &binding).path;
        let hold = |path: &Path| {
            let alone = OpenOptions::new().read(true).share_mode(0).open(path);
            let alone = alone.unwrap();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                drop(alone);
            })
        };
        let scanner = hold(&path);
        add(1).unwrap();
        scanner.join().unwrap();
        let batch = pending(&store, &binding);
        assert_eq!(batch.events.len(), 2);

        write_checkpoint(&path, &batch.checkpoint).unwrap();
        let scanner = hold(&path.with_extension("checkpoint.json"));
        write_checkpoint(&path, &batch.checkpoint).unwrap();
        scanner.join().unwrap();
    }

    // C-05: the server's event schema reads `evidence`, `occurred_at` and
    // `severity`. The spool's own names (`payload`, `ts`) were ignored, so
    // every native row arrived without its evidence or its time.
    #[test]
    fn wire_events_carry_the_evidence_time_and_stable_id_the_server_reads() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let binding = binding("session");
        let at = 1_797_328_800_123_u64; // 2026-12-15T10:00:00.123Z
        for (stream, event) in [
            (
                EventStream::Proctoring,
                json!({"kind":"focus_loss","detail":"window_blur","ts":at,"seq":4,
                    "prev_hash":"h3","hash":"h4",
                    "payload":{"source":"window_blur","severity":"warning"}}),
            ),
            (
                EventStream::Violation,
                json!({"kind":"blocked_app_started","detail":"discord","ts":at,"seq":5,
                    "prev_hash":"h4","hash":"h5"}),
            ),
            (
                EventStream::Proctoring,
                json!({"kind":"focus_lost","detail":"alt-tab","ts":at,"seq":6,"hash":"h6",
                    "payload":{"source":"kiosk","severity":"medium"}}),
            ),
            (
                EventStream::Proctoring,
                json!({"kind":"note","detail":"","ts":at,"payload":"free text"}),
            ),
        ] {
            store.append(Some(&binding), stream, &event).unwrap();
        }
        let batch = pending(&store, &binding);
        let decoded: Value = serde_json::from_slice(&batch.body).unwrap();
        assert_eq!(decoded["events"], Value::Array(batch.events.clone()));
        let sent = &batch.events;
        assert_eq!(
            sent[0],
            json!({"kind":"focus_loss","detail":"window_blur","ts":at,"seq":4,
                "prev_hash":"h3","hash":"h4","stream":"proctoring",
                "severity":"warning","occurred_at":"2026-12-15T10:00:00.123Z",
                "evidence":{"source":"window_blur","severity":"warning",
                    "client_event_id":"h4","client_seq":4}})
        );
        // A violation line has no payload: its evidence is the stable id.
        assert_eq!(
            sent[1]["evidence"],
            json!({"client_event_id":"h5","client_seq":5})
        );
        assert!(sent[1].get("severity").is_none());
        // Only a severity the server knows is claimed; the rest keep its default.
        assert!(sent[2].get("severity").is_none());
        assert_eq!(sent[2]["evidence"]["severity"], "medium");
        // Evidence must be an object or the whole batch is refused.
        assert_eq!(sent[3]["evidence"], json!({"payload":"free text"}));
        assert!(sent.iter().all(|event| event.get("payload").is_none()));
    }
    // The webview gives a signal its own id when it may also queue it (a slow
    // or failed native write); that id must survive so both copies match.
    #[test]
    fn a_webview_event_id_is_kept_over_the_chain_hash() {
        let mut event = json!({"kind":"focus_loss","detail":"","ts":1,"seq":2,"hash":"h2",
            "payload":{"client_event_id":"webview-1"}});
        wire_event(&mut event);
        assert_eq!(event["evidence"]["client_event_id"], "webview-1");
        assert_eq!(event["evidence"]["client_seq"], 2);
    }
    // Review round 3, nit: both copies of a webview signal carry the time it
    // was raised, not the time the native write arrived.
    #[test]
    fn a_webview_signal_occurred_when_it_was_raised() {
        let mut event = json!({"kind":"focus_loss","detail":"","ts":1_797_328_803_000_u64,
            "payload":{"frontend_ts":1_797_328_800_123_u64}});
        wire_event(&mut event);
        assert_eq!(event["occurred_at"], "2026-12-15T10:00:00.123Z");
        let mut native = json!({"kind":"focus_lost","detail":"","ts":1_797_328_800_123_u64});
        wire_event(&mut native);
        assert_eq!(native["occurred_at"], "2026-12-15T10:00:00.123Z");
    }
    // A webview time far from the native clock must not become `occurred_at`:
    // an absurd value formats to a year the server cannot parse, and the
    // server then rejects the whole batch.
    #[test]
    fn a_plausible_webview_time_within_a_day_of_the_native_clock_is_used() {
        let native = 1_797_328_800_123_u64; // 2026-12-15T10:00:00.123Z
        let hour = 3_600_000_u64;
        for (raised, text) in [
            (native, "2026-12-15T10:00:00.123Z"),
            (native - 23 * hour, "2026-12-14T11:00:00.123Z"),
            (native + 23 * hour, "2026-12-16T09:00:00.123Z"),
        ] {
            let mut event = json!({"kind":"focus_loss","detail":"","ts":native,
                "payload":{"frontend_ts":raised}});
            wire_event(&mut event);
            assert_eq!(event["occurred_at"], text);
            assert_eq!(event["evidence"]["frontend_ts"], raised);
        }
    }
    #[test]
    fn an_implausible_webview_time_falls_back_to_the_native_clock() {
        let native = 1_797_328_800_123_u64;
        let hour = 3_600_000_u64;
        for raised in [native - 25 * hour, native + 25 * hour, 0, u64::MAX] {
            let mut event = json!({"kind":"focus_loss","detail":"","ts":native,
                "payload":{"frontend_ts":raised}});
            wire_event(&mut event);
            let at = event["occurred_at"].as_str().unwrap();
            assert_eq!(at, "2026-12-15T10:00:00.123Z");
            // A normal date in the native year: four digit year, then `-MM-DDTHH:MM:SS.mmmZ`.
            assert_eq!(at.len(), 24);
            assert!(at.starts_with("2026-"));
            // The original value stays in the evidence untouched.
            assert_eq!(event["evidence"]["frontend_ts"], raised);
        }
    }
    #[test]
    fn an_event_without_a_webview_time_uses_the_native_clock() {
        let mut event = json!({"kind":"focus_lost","detail":"","ts":1_797_328_800_123_u64});
        wire_event(&mut event);
        assert_eq!(event["occurred_at"], "2026-12-15T10:00:00.123Z");
        assert!(event["evidence"].get("frontend_ts").is_none());
    }
    #[test]
    fn rfc3339_utc_matches_known_instants() {
        for (ms, text) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (951_782_400_000, "2000-02-29T00:00:00.000Z"),
            (1_709_210_096_007, "2024-02-29T12:34:56.007Z"),
            (1_767_225_599_999, "2025-12-31T23:59:59.999Z"),
            (4_107_542_400_000, "2100-03-01T00:00:00.000Z"),
        ] {
            assert_eq!(rfc3339_utc(ms), text);
        }
    }
    #[test]
    fn cached_append_detects_replaced_file_and_preserves_partial_tail() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let binding = binding("session");
        store
            .append(Some(&binding), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &binding);
        fs::remove_file(&batch.path).unwrap();
        fs::write(&batch.path, b"partial-corrupt-row").unwrap();
        store
            .append(Some(&binding), EventStream::Violation, &event(2))
            .unwrap();
        let next = pending(&store, &binding);
        assert_eq!(next.events.len(), 1);
        assert_eq!(next.events[0]["seq"], 2);
        assert!(!next.notices.is_empty());
        assert!(fs::read(&batch.path)
            .unwrap()
            .starts_with(b"partial-corrupt-row\n"));
    }
    #[test]
    fn session_origin_and_unbound_data_never_cross_destinations() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        let b = binding("b");
        let other_origin = SessionBinding::new("https://other.invalid", "a").unwrap();
        for (scope, seq) in [
            (None, 0),
            (Some(&a), 1),
            (Some(&b), 2),
            (Some(&other_origin), 3),
        ] {
            store
                .append(scope, EventStream::Violation, &event(seq))
                .unwrap();
        }
        assert_eq!(pending(&store, &a).events[0]["seq"], 1);
        assert_eq!(pending(&store, &b).events[0]["seq"], 2);
        assert_eq!(pending(&store, &other_origin).events[0]["seq"], 3);
        assert_eq!(store.recent_history(None, 5).unwrap()[0]["seq"], 0);
    }
    #[test]
    fn failed_delivery_retries_and_restart_resumes_only_acknowledged_bytes() {
        let fixture = Fixture::new();
        let a = binding("a");
        let store = fixture.store("first");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        assert_eq!(pending(&store, &a).events, batch.events);
        store.acknowledge(&a, &batch).unwrap();
        store.acknowledge(&a, &batch).unwrap();
        store
            .append(Some(&a), EventStream::Proctoring, &event(2))
            .unwrap();
        let restarted = fixture.store("second");
        let next = pending(&restarted, &a);
        assert_eq!(next.events.len(), 1);
        assert_eq!(next.events[0]["seq"], 2);
        restarted.acknowledge(&a, &next).unwrap();
        assert!(restarted
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
    }
    #[test]
    fn batch_ack_is_bound_to_original_session() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        let b = binding("b");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        assert!(store.acknowledge(&b, &batch).is_err());
        store.acknowledge(&a, &batch).unwrap();
        assert!(store
            .next_batch(&b, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
    }
    #[test]
    fn preserves_same_timestamp_events_and_original_payload() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        for seq in 0..2 {
            store
                .append(Some(&a), EventStream::Violation, &event(seq))
                .unwrap();
        }
        let batch = pending(&store, &a);
        assert_eq!(batch.events.len(), 2);
        // The recorded fields travel as recorded; `payload` travels under the
        // name the server reads (C-05, see `wire_event`).
        let mut first = batch.events[0].clone();
        let sent = first.as_object_mut().unwrap();
        sent.remove("stream");
        sent.remove("occurred_at");
        assert_eq!(
            sent.remove("evidence").unwrap(),
            json!({"client_event_id":"event-0","client_seq":0})
        );
        sent.insert("payload".into(), Value::Null);
        assert_eq!(first, event(0));
        assert_ne!(
            event_identity(&event(0)).unwrap(),
            event_identity(&event(1)).unwrap()
        );
    }
    #[test]
    fn count_and_wire_byte_limits_leave_remaining_events_pending() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        for seq in 0..4 {
            store
                .append(Some(&a), EventStream::Violation, &event(seq))
                .unwrap();
        }
        let first = store.next_batch(&a, 2, MAX_BATCH_BYTES).unwrap().unwrap();
        assert_eq!(first.events.len(), 2);
        let bytes = serde_json::to_vec(&first.events[0]).unwrap().len() + 1;
        let one = store.next_batch(&a, 200, bytes).unwrap().unwrap();
        assert_eq!(one.events.len(), 1);
        store.acknowledge(&a, &one).unwrap();
        assert_eq!(pending(&store, &a).events.len(), 3);
        assert!(store.acknowledge(&a, &first).is_err());
    }
    #[test]
    fn incomplete_tail_is_preserved_and_not_acknowledged_or_concatenated() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        OpenOptions::new()
            .append(true)
            .open(&batch.path)
            .unwrap()
            .write_all(b"{partial")
            .unwrap();
        store.acknowledge(&a, &batch).unwrap();
        assert!(store
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
        store
            .append(Some(&a), EventStream::Violation, &event(2))
            .unwrap();
        let recovered = pending(&store, &a);
        assert_eq!(recovered.events[0]["seq"], 2);
        assert!(!recovered.notices.is_empty());
        assert!(batch.path.with_extension("quarantine").exists());
    }
    #[test]
    fn corrupt_checkpoint_is_preserved_with_explicit_same_session_replay() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        fs::write(batch.path.with_extension("checkpoint.json"), b"{broken").unwrap();
        let replay = pending(&store, &a);
        assert_eq!(replay.events[0]["seq"], 1);
        assert!(replay.notices[0].contains("checkpoint_replay"));
        assert!(batch.path.with_extension("quarantine").exists());
    }
    #[test]
    fn corrupt_initial_checkpoint_cannot_discard_valid_events() {
        for checkpoint in [
            Checkpoint {
                discarding_oversized_line: true,
                ..Checkpoint::default()
            },
            Checkpoint {
                last_line_start: 1,
                ..Checkpoint::default()
            },
            Checkpoint {
                last_line_hash: "unexpected".into(),
                ..Checkpoint::default()
            },
        ] {
            let fixture = Fixture::new();
            let store = fixture.store("run");
            let a = binding("a");
            store
                .append(Some(&a), EventStream::Violation, &event(1))
                .unwrap();
            let original = pending(&store, &a);
            write_checkpoint(&original.path, &checkpoint).unwrap();
            let replay = pending(&store, &a);
            assert_eq!(replay.events, original.events);
            assert!(replay.notices[0].contains("checkpoint_replay"));
            store.acknowledge(&a, &replay).unwrap();
            assert!(store
                .next_batch(&a, 200, MAX_BATCH_BYTES)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn corrupt_continuation_flag_cannot_discard_the_next_complete_record() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let first = pending(&store, &a);
        store.acknowledge(&a, &first).unwrap();
        let mut checkpoint = first.checkpoint.clone();
        checkpoint.discarding_oversized_line = true;
        write_checkpoint(&first.path, &checkpoint).unwrap();
        store
            .append(Some(&a), EventStream::Violation, &event(2))
            .unwrap();
        let replay = pending(&store, &a);
        assert_eq!(replay.events.len(), 2);
        assert_eq!(replay.events[1]["seq"], 2);
        assert!(replay.notices[0].contains("checkpoint_replay"));
    }

    #[test]
    fn checkpoint_detects_file_replacement_and_truncation() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        store.acknowledge(&a, &batch).unwrap();
        let bytes = fs::read(&batch.path).unwrap();
        let mut changed = bytes.clone();
        changed[5] ^= 1;
        fs::write(&batch.path, changed).unwrap();
        let recovered = pending(&store, &a);
        assert!(!recovered.notices.is_empty());
        store.acknowledge(&a, &recovered).unwrap();
        fs::write(&batch.path, b"").unwrap();
        let recovered = pending(&store, &a);
        assert!(!recovered.notices.is_empty());
    }
    #[test]
    fn oversized_event_and_disk_errors_are_returned() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        assert!(store
            .append(
                Some(&a),
                EventStream::Violation,
                &json!({"detail":"x".repeat(MAX_EVENT_BYTES)})
            )
            .is_err());
        fs::write(&store.root, b"not a directory").unwrap();
        assert!(store
            .append(None, EventStream::Violation, &event(0))
            .is_err());
        // In a session the error is told and the event is still sent.
        assert!(matches!(
            store.append(Some(&a), EventStream::Violation, &event(0)),
            Ok(Appended::Held(..))
        ));
        assert_eq!(pending(&store, &a).events.len(), 1);
    }
    #[test]
    fn legacy_files_are_preserved_and_never_uploaded() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        let path = fixture.0.join("violations.jsonl");
        fs::write(&path, "{\"kind\":\"legacy\"}\n").unwrap();
        assert!(store
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
        assert_eq!(fs::read_to_string(path).unwrap(), "{\"kind\":\"legacy\"}\n");
    }
    #[test]
    fn recent_history_returns_bounded_latest_records() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        for seq in 0..10 {
            store
                .append(Some(&a), EventStream::Violation, &event(seq))
                .unwrap();
        }
        let recent = store.recent_history(Some(&a), 2).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0]["seq"], 8);
        assert_eq!(recent[1]["seq"], 9);
    }
    #[test]
    fn concurrent_writers_leave_complete_distinct_events() {
        let fixture = Fixture::new();
        let store = std::sync::Arc::new(fixture.store("run"));
        let a = binding("a");
        let writers: Vec<_> = (0..8)
            .map(|seq| {
                let store = store.clone();
                let a = a.clone();
                std::thread::spawn(move || {
                    store
                        .append(Some(&a), EventStream::Violation, &event(seq))
                        .unwrap()
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let batch = pending(&store, &a);
        let mut sequences: Vec<_> = batch
            .events
            .iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect();
        sequences.sort_unstable();
        assert_eq!(sequences, (0..8).collect::<Vec<_>>());
    }
    #[test]
    fn corrupt_and_oversized_rows_are_quarantined_without_stalling() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        fs::write(&batch.path, b"broken\n").unwrap();
        let quarantined = pending(&store, &a);
        assert!(quarantined.events.is_empty());
        assert!(!quarantined.notices.is_empty());
        fs::write(&batch.path, vec![b'x'; MAX_EVENT_BYTES + 1]).unwrap();
        let quarantined = pending(&store, &a);
        assert!(quarantined.events.is_empty());
        assert!(!quarantined.notices.is_empty());
        assert!(!batch.path.with_extension("checkpoint.json").exists());
    }
    #[test]
    fn valid_json_with_invalid_wire_fields_is_quarantined_before_upload() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let first = pending(&store, &a);
        store.acknowledge(&a, &first).unwrap();
        let mut file = OpenOptions::new().append(true).open(&first.path).unwrap();
        for bad in [
            json!({}),
            json!({"kind":"focus","detail":"x","ts":"wrong"}),
            json!({"kind":"focus","detail":"x","ts":4,"seq":"wrong"}),
        ] {
            serde_json::to_writer(
                &mut file,
                &Envelope {
                    stream: EventStream::Violation,
                    event: bad,
                },
            )
            .unwrap();
            file.write_all(b"\n").unwrap();
        }
        serde_json::to_writer(
            &mut file,
            &Envelope {
                stream: EventStream::Proctoring,
                event: json!({"kind":"camera","detail":"x","ts":4}),
            },
        )
        .unwrap();
        file.write_all(b"\n").unwrap();
        store
            .append(Some(&a), EventStream::Violation, &event(5))
            .unwrap();
        let batch = pending(&store, &a);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0]["seq"], 5);
        assert_eq!(batch.notices.len(), 4);
        store.acknowledge(&a, &batch).unwrap();
        assert!(store
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
    }
    #[test]
    fn valid_events_after_poison_rows_keep_original_hashes() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let first = pending(&store, &a);
        store.acknowledge(&a, &first).unwrap();
        OpenOptions::new()
            .append(true)
            .open(&first.path)
            .unwrap()
            .write_all(b"broken\n")
            .unwrap();
        store
            .append(Some(&a), EventStream::Violation, &event(3))
            .unwrap();
        let batch = pending(&store, &a);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0]["hash"], "event-3");
        assert!(batch.notices[0].contains("hash-chain gap"));
        store.acknowledge(&a, &batch).unwrap();
        assert!(store
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
    }
    #[test]
    fn oversized_fragment_cursor_never_uploads_json_looking_suffix() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let first = pending(&store, &a);
        store.acknowledge(&a, &first).unwrap();
        let mut file = OpenOptions::new().append(true).open(&first.path).unwrap();
        file.write_all(&vec![b'x'; 4 * MAX_BATCH_BYTES]).unwrap();
        let suffix = serde_json::to_vec(&Envelope {
            stream: EventStream::Violation,
            event: event(99),
        })
        .unwrap();
        file.write_all(&suffix).unwrap();
        file.write_all(b"\n").unwrap();
        store
            .append(Some(&a), EventStream::Violation, &event(2))
            .unwrap();
        let fragments = pending(&store, &a);
        assert!(fragments.events.is_empty());
        store.acknowledge(&a, &fragments).unwrap();
        let next = pending(&store, &a);
        assert_eq!(next.events.len(), 1);
        assert_eq!(next.events[0]["seq"], 2);
    }
    #[test]
    fn retention_only_deletes_old_fully_acknowledged_closed_clean_runs() {
        let fixture = Fixture::new();
        let old = fixture.store("old");
        let a = binding("a");
        let b = binding("b");
        old.append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let acknowledged = pending(&old, &a);
        old.acknowledge(&a, &acknowledged).unwrap();
        old.append(Some(&b), EventStream::Violation, &event(2))
            .unwrap();
        let unacknowledged = pending(&old, &b);
        old.append(None, EventStream::Violation, &event(3)).unwrap();
        let current = fixture.store("current");
        current
            .append(Some(&a), EventStream::Violation, &event(4))
            .unwrap();
        old.close_binding(&a).unwrap();
        let later =
            std::time::SystemTime::now() + std::time::Duration::from_secs(31 * 24 * 60 * 60);
        assert_eq!(old.cleanup_acknowledged(later).unwrap(), 0); // current process run
        assert_eq!(
            current
                .cleanup_acknowledged(std::time::SystemTime::now())
                .unwrap(),
            0
        );
        assert_eq!(current.cleanup_acknowledged(later).unwrap(), 1);
        assert!(!acknowledged.path.exists());
        assert!(unacknowledged.path.exists());
        assert_eq!(current.recent_history(None, 10).unwrap().len(), 1);
    }
    #[test]
    fn retention_preserves_unclosed_runs_and_reopened_runs() {
        let fixture = Fixture::new();
        let old = fixture.store("old");
        let a = binding("a");
        old.append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let first = pending(&old, &a);
        old.acknowledge(&a, &first).unwrap();
        let later =
            std::time::SystemTime::now() + std::time::Duration::from_secs(31 * 24 * 60 * 60);
        assert_eq!(fixture.store("new").cleanup_acknowledged(later).unwrap(), 0);
        old.close_binding(&a).unwrap();
        assert!(first.path.with_extension("closed").exists());
        old.append(Some(&a), EventStream::Violation, &event(2))
            .unwrap();
        assert!(!first.path.with_extension("closed").exists());
        assert_eq!(fixture.store("new").cleanup_acknowledged(later).unwrap(), 0);
    }
    #[test]
    fn quarantine_prevents_retention_deletion_even_after_ack() {
        let fixture = Fixture::new();
        let old = fixture.store("old");
        let a = binding("a");
        old.append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let initial = pending(&old, &a);
        fs::write(&initial.path, b"corrupt\n").unwrap();
        let recovered = pending(&old, &a);
        old.acknowledge(&a, &recovered).unwrap();
        old.close_binding(&a).unwrap();
        let current = fixture.store("current");
        assert_eq!(
            current
                .cleanup_acknowledged(
                    std::time::SystemTime::now()
                        + std::time::Duration::from_secs(31 * 24 * 60 * 60)
                )
                .unwrap(),
            0
        );
        assert!(initial.path.exists());
    }

    #[test]
    fn interrupted_checkpoint_temporary_file_is_not_accepted() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        fs::write(batch.path.with_extension("checkpoint.tmp"), b"{partial").unwrap();
        assert_eq!(pending(&store, &a).events, batch.events);
        store.acknowledge(&a, &batch).unwrap();
        assert!(store
            .next_batch(&a, 200, MAX_BATCH_BYTES)
            .unwrap()
            .is_none());
    }
    #[cfg(unix)]
    #[test]
    fn files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let batch = pending(&store, &a);
        store.acknowledge(&a, &batch).unwrap();
        assert_eq!(
            fs::metadata(&batch.path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(batch.path.with_extension("checkpoint.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    // ── #114: thumbnails must not outlive their retention ─────────────────

    #[test]
    fn thumbnails_are_replaced_without_moving_a_single_byte() {
        // The offsets are the point. Checkpoints address this file by byte,
        // so a redaction that changed any length would desynchronise
        // resumption and could replay or skip events.
        let line = br#"{"kind":"face_missing","payload":{"faces":0,"thumbnail":"data:image/jpeg;base64,AAAABBBBCCCC"}}"#;
        let mut bytes = line.to_vec();
        let before = bytes.len();

        assert_eq!(redact_thumbnails_in_place(&mut bytes).len(), 1);
        assert_eq!(bytes.len(), before, "length must be preserved exactly");

        let text = String::from_utf8(bytes.clone()).unwrap();
        assert!(!text.contains("data:image/jpeg"), "the image is gone");
        assert!(text.contains("<redacted: thumbnail retention>"));
        assert!(text.contains(r#""faces":0"#), "the diagnostic record stays");
        serde_json::from_str::<Value>(&text).expect("still valid JSON");

        // Idempotent: a second hourly pass must not rewrite the file again.
        assert!(redact_thumbnails_in_place(&mut bytes).is_empty());
    }

    #[test]
    fn a_sample_without_a_thumbnail_is_left_alone() {
        let mut bytes =
            br#"{"kind":"presence_ok","payload":{"faces":1,"thumbnail":null}}"#.to_vec();
        let original = bytes.clone();
        assert!(redact_thumbnails_in_place(&mut bytes).is_empty());
        assert_eq!(bytes, original);
    }

    #[test]
    fn a_truncated_final_line_is_not_corrupted() {
        // A spool is append-only and the app can die mid-write.
        let mut bytes =
            br#"{"kind":"face_missing","payload":{"thumbnail":"data:image/jpeg;base64,AAA"#
                .to_vec();
        let original = bytes.clone();
        redact_thumbnails_in_place(&mut bytes);
        assert_eq!(bytes.len(), original.len());
    }

    #[test]
    fn stale_unbound_spools_lose_their_thumbnails() {
        // The run cleanup skips `unbound` entirely and only deletes
        // acknowledged, closed, thirty-day-old runs -- so this is exactly the
        // case where images used to stay on disk for good.
        let fixture = Fixture::new();
        let store = fixture.store("current");
        let spool = fixture.0.join("bound-events-v1").join("unbound");
        fs::create_dir_all(&spool).unwrap();
        let path = spool.join("older-run.jsonl");
        fs::write(
            &path,
            br#"{"kind":"face_missing","payload":{"thumbnail":"data:image/jpeg;base64,ZZZZ"}}
"#,
        )
        .unwrap();

        let later = std::time::SystemTime::now()
            + std::time::Duration::from_secs(THUMBNAIL_RETENTION_SECS + 60);
        assert_eq!(store.redact_stale_thumbnails(later).unwrap(), 1);

        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("data:image/jpeg"));
        assert!(text.contains("face_missing"), "the event itself survives");
    }

    /// The hash of an event is made before it is written. Read back with another
    /// last digit, an event that nobody touched would not fit its own hash.
    #[test]
    fn decimals_come_back_from_the_file_as_they_were() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        let binding = binding("session");
        // The same numbers at every run, most with 16 or 17 digits.
        let mut state = 7_u64;
        let numbers: Vec<f64> = (0..2000)
            .map(|_| {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                (state >> 11) as f64 / (1_u64 << 53) as f64 * 1000.0
            })
            .collect();
        let payload = json!({ "numbers": numbers });
        let event = json!({"kind":"face","detail":"","ts":1,"payload":payload});
        store
            .append(Some(&binding), EventStream::Proctoring, &event)
            .unwrap();
        let body: Value = serde_json::from_slice(&pending(&store, &binding).body).unwrap();
        let changed = body["events"][0]["evidence"]["numbers"]
            .as_array()
            .unwrap()
            .iter()
            .zip(&numbers)
            .filter(|(sent, number)| **sent != json!(number))
            .count();
        assert_eq!(changed, 0, "of {}", numbers.len());
        let sent = &pending(&store, &binding).events[0]["evidence"];
        assert_eq!(crate::payload_digest(sent), crate::payload_digest(&payload));
    }

    /// The computer can lose power at any moment, so no event may be missing from
    /// the file even for an instant. Another reader watches it meanwhile.
    #[test]
    fn events_stay_in_the_file_while_its_thumbnails_go() {
        let fixture = Fixture::new();
        let store = fixture.store("current");
        let spool = fixture.0.join("bound-events-v1").join("unbound");
        fs::create_dir_all(&spool).unwrap();
        let path = spool.join("older-run.jsonl");
        let image = "Z".repeat(20_000);
        let lines: String = (0..200)
            .map(|n| {
                format!(
                    r#"{{"kind":"face_missing","seq":{n},"payload":{{"thumbnail":"data:image/jpeg;base64,{image}"}}}}"#
                ) + "\n"
            })
            .collect();
        fs::write(&path, &lines).unwrap();
        let later = std::time::SystemTime::now()
            + std::time::Duration::from_secs(THUMBNAIL_RETENTION_SECS + 60);
        let done = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    assert_eq!(fs::metadata(&path).unwrap().len(), lines.len() as u64);
                }
            });
            let redacted = store.redact_stale_thumbnails(later);
            done.store(true, std::sync::atomic::Ordering::Relaxed);
            assert_eq!(redacted.unwrap(), 1);
        });
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("data:image/jpeg"));
        for (n, line) in text.lines().enumerate() {
            let event: Value = serde_json::from_str(line).unwrap();
            assert_eq!(event["seq"], n);
        }
    }

    #[test]
    fn a_fresh_spool_keeps_its_thumbnails() {
        let fixture = Fixture::new();
        let store = fixture.store("current");
        let spool = fixture.0.join("bound-events-v1").join("unbound");
        fs::create_dir_all(&spool).unwrap();
        let path = spool.join("recent-run.jsonl");
        fs::write(
            &path,
            br#"{"kind":"face_missing","payload":{"thumbnail":"data:image/jpeg;base64,ZZZZ"}}"#,
        )
        .unwrap();

        assert_eq!(
            store
                .redact_stale_thumbnails(std::time::SystemTime::now())
                .unwrap(),
            0
        );
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains("data:image/jpeg"));
    }

    #[test]
    fn the_spool_being_written_now_is_never_touched() {
        let fixture = Fixture::new();
        let store = fixture.store("current");
        let spool = fixture.0.join("bound-events-v1").join("unbound");
        fs::create_dir_all(&spool).unwrap();
        let path = spool.join(format!("{}.jsonl", store.run_key));
        fs::write(
            &path,
            br#"{"kind":"face_missing","payload":{"thumbnail":"data:image/jpeg;base64,ZZZZ"}}"#,
        )
        .unwrap();

        let later = std::time::SystemTime::now()
            + std::time::Duration::from_secs(THUMBNAIL_RETENTION_SECS + 60);
        assert_eq!(store.redact_stale_thumbnails(later).unwrap(), 0);
        assert!(fs::read_to_string(&path)
            .unwrap()
            .contains("data:image/jpeg"));
    }

    #[test]
    fn refused_batch_is_recorded_then_skipped_and_kept_from_retention() {
        let fixture = Fixture::new();
        let store = fixture.store("old");
        let a = binding("a");
        store
            .append(Some(&a), EventStream::Violation, &event(1))
            .unwrap();
        let refused = pending(&store, &a);
        store.quarantine_refused(&a, &refused, "HTTP 422").unwrap();
        store.acknowledge(&a, &refused).unwrap();
        store
            .append(Some(&a), EventStream::Violation, &event(2))
            .unwrap();
        assert_eq!(pending(&store, &a).events[0]["seq"], 2);
        let record = refused
            .path
            .with_extension("quarantine")
            .join("refused-0.json");
        assert!(fs::read_to_string(record).unwrap().contains("HTTP 422"));
        store.close_binding(&a).unwrap();
        let later =
            std::time::SystemTime::now() + std::time::Duration::from_secs(31 * 24 * 60 * 60);
        assert_eq!(fixture.store("new").cleanup_acknowledged(later).unwrap(), 0);
        assert!(refused.path.exists());
    }

    // ── A full disk ──────────────────────────────────────────────────────────
    fn disk_is_full(store: &EventStore, full: bool) {
        store.full.store(full, std::sync::atomic::Ordering::SeqCst);
    }
    fn put(store: &EventStore, binding: &SessionBinding, seqs: std::ops::Range<u64>) {
        for seq in seqs {
            store
                .append(Some(binding), EventStream::Proctoring, &event(seq))
                .unwrap();
        }
    }
    fn seqs(batch: &UploadBatch) -> Vec<u64> {
        let body: Value = serde_json::from_slice(&batch.body).unwrap();
        assert_eq!(body["events"].as_array().unwrap(), &batch.events);
        batch
            .events
            .iter()
            .map(|event| event["evidence"]["client_seq"].as_u64().unwrap())
            .collect()
    }
    /// Everything there is to send, in the order the server gets it.
    fn send_all(store: &EventStore, binding: &SessionBinding, at_once: usize) -> Vec<u64> {
        let mut sent = Vec::new();
        while let Some(batch) = store.next_batch(binding, at_once, MAX_BATCH_BYTES).unwrap() {
            sent.extend(seqs(&batch));
            store.acknowledge(binding, &batch).unwrap();
        }
        sent
    }

    #[test]
    fn a_full_disk_sends_every_event_once_and_in_order() {
        let fixture = Fixture::new();
        let (store, a, other) = (fixture.store("run"), binding("a"), binding("b"));
        put(&store, &a, 0..3);
        disk_is_full(&store, true);
        put(&store, &a, 3..8);
        put(&store, &other, 0..2);
        // The stored ones first. That they were sent cannot be written down either.
        assert_eq!(send_all(&store, &a, 2), Vec::from_iter(0..8));
        assert_eq!(send_all(&store, &a, 2), [0u64; 0]);
        assert_eq!(send_all(&store, &other, 200), [0, 1]);
        // Room again: later events are stored, and nothing comes back.
        disk_is_full(&store, false);
        assert!(store.waits_for_room());
        store.write_down_held().unwrap();
        assert!(!store.waits_for_room());
        put(&store, &a, 8..10);
        assert_eq!(send_all(&fixture.store("next"), &a, 200), [8, 9]);
    }

    #[test]
    fn events_are_written_down_when_there_is_room_again() {
        let fixture = Fixture::new();
        let (store, a, b) = (fixture.store("run"), binding("a"), binding("b"));
        put(&store, &a, 0..2);
        disk_is_full(&store, true);
        put(&store, &a, 2..4);
        put(&store, &b, 0..1);
        // The sitting ends meanwhile.
        store.close_binding(&b).unwrap();
        assert!(store.write_down_held().is_err());
        disk_is_full(&store, false);
        // The next event takes the ones before it along.
        let next = store.append(Some(&a), EventStream::Proctoring, &event(4));
        assert!(matches!(next, Ok(Appended::Stored(_))));
        store.write_down_held().unwrap();
        // As after a restart: another process finds them all, and no fragment.
        let restarted = fixture.store("next");
        assert_eq!(send_all(&restarted, &a, 200), [0, 1, 2, 3, 4]);
        assert_eq!(send_all(&restarted, &b, 200), [0]);
        let closed = store
            .directory(Some(&b))
            .join(format!("{}.closed", store.run_key));
        assert!(closed.is_file(), "the finished run is closed");
    }

    #[test]
    fn a_batch_on_its_way_from_memory_is_not_written_down_as_well() {
        let fixture = Fixture::new();
        let (store, a) = (fixture.store("run"), binding("a"));
        disk_is_full(&store, true);
        put(&store, &a, 0..2);
        let on_its_way = pending(&store, &a);
        disk_is_full(&store, false);
        put(&store, &a, 2..3);
        store.acknowledge(&a, &on_its_way).unwrap();
        store.acknowledge(&a, &on_its_way).unwrap();
        put(&store, &a, 3..4);
        assert_eq!(send_all(&fixture.store("next"), &a, 200), [2, 3]);

        // One that failed goes out again, this time from the disk.
        disk_is_full(&store, true);
        let c = binding("c");
        put(&store, &c, 0..2);
        assert_eq!(seqs(&pending(&store, &c)), [0, 1]);
        disk_is_full(&store, false);
        assert_eq!(send_all(&store, &c, 1), [0, 1]);
    }

    #[test]
    fn a_refused_event_is_an_error_only_where_nobody_would_send_it() {
        let fixture = Fixture::new();
        let store = fixture.store("run");
        disk_is_full(&store, true);
        assert!(store
            .append(None, EventStream::Proctoring, &event(0))
            .is_err());
        assert!(!store.waits_for_room());
        let bad = json!({"kind": 1});
        assert!(store
            .append(Some(&binding("a")), EventStream::Proctoring, &bad)
            .is_err());
        assert!(!store.waits_for_room());
        let held = store.append(Some(&binding("a")), EventStream::Proctoring, &event(0));
        assert!(matches!(held, Ok(Appended::Held(..))));
    }

    #[test]
    fn two_writers_and_a_disk_that_fills_and_empties_lose_and_repeat_nothing() {
        let fixture = Fixture::new();
        let (store, a) = (fixture.store("run"), binding("a"));
        let sent = std::thread::scope(|scope| {
            for writer in 0..2u64 {
                let (store, a) = (&store, &a);
                scope.spawn(move || put(store, a, writer * 1000..writer * 1000 + 150));
            }
            scope.spawn(|| {
                for turn in 0..40 {
                    disk_is_full(&store, turn % 2 == 0);
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                disk_is_full(&store, false);
            });
            let mut sent = Vec::new();
            for turn in 0..60 {
                if let Some(batch) = store.next_batch(&a, 7, MAX_BATCH_BYTES).unwrap() {
                    // Now and then no answer comes.
                    if turn % 5 != 0 {
                        store.acknowledge(&a, &batch).unwrap();
                        sent.extend(seqs(&batch));
                    }
                }
                store.write_down_held().unwrap_or_default();
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            sent
        });
        let sent = [sent, send_all(&store, &a, 200)].concat();
        for writer in 0..2u64 {
            let own: Vec<u64> = (sent.iter().copied())
                .filter(|seq| seq / 1000 == writer)
                .collect();
            assert_eq!(own, Vec::from_iter(writer * 1000..writer * 1000 + 150));
        }
    }

    /// On a small disk that is really full:
    /// `docker run --rm --tmpfs /small:size=256k -e AMS_SMALL_DISK=/small ... <this test>`
    #[test]
    #[ignore = "needs a small disk of its own"]
    fn a_disk_without_a_free_byte() {
        let disk = PathBuf::from(std::env::var_os("AMS_SMALL_DISK").expect("AMS_SMALL_DISK"));
        let (store, a) = (EventStore::new(disk.clone(), "run"), binding("a"));
        put(&store, &a, 0..3);
        let filler = disk.join("filler");
        let mut file = File::create(&filler).unwrap();
        while file.write_all(&[0; 512]).is_ok() {}
        // What is left in the last block is used up first.
        put(&store, &a, 3..100);
        assert!(store.waits_for_room());
        assert_eq!(send_all(&store, &a, 10), Vec::from_iter(0..100));
        put(&store, &a, 100..110);
        // An open file keeps its room.
        drop(file);
        fs::remove_file(filler).unwrap();
        store.write_down_held().unwrap();
        let restarted = EventStore::new(disk, "next");
        assert_eq!(send_all(&restarted, &a, 200), Vec::from_iter(100..110));
    }
}
