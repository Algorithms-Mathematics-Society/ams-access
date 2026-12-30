//! Crash-safe HKCU lockdown. The caller holds the named instance mutex across
//! processes; this module serializes its own calls within the process.

use super::registry_normal_user;
use super::registry_status::{in_words, RegistryLockdown};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use windows::core::HSTRING;
use windows::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS,
};
use windows::Win32::System::Registry::{
    RegCreateKeyExW, RegDeleteValueW, RegEnumKeyW, RegFlushKey, RegGetValueW, RegOpenKeyExW,
    RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS,
    KEY_CREATE_SUB_KEY, KEY_ENUMERATE_SUB_KEYS, KEY_QUERY_VALUE, KEY_SET_VALUE,
    REG_OPTION_NON_VOLATILE, REG_VALUE_TYPE, RRF_RT_REG_SZ,
};

const MAX_JOURNAL: u64 = 64 * 1024;
const MAX_VALUE: usize = 4096;
pub(super) const SETTINGS: [(&str, &str, u32); 6] = [
    (
        r"Software\Microsoft\Windows\CurrentVersion\Policies\System",
        "DisableTaskMgr",
        1,
    ),
    (
        r"Software\Microsoft\Windows\CurrentVersion\GameDVR",
        "AppCaptureEnabled",
        0,
    ),
    (r"System\GameConfigStore", "GameDVR_Enabled", 0),
    (
        r"Software\Microsoft\GameBar",
        "UseNexusForGameBarEnabled",
        0,
    ),
    (
        r"Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad",
        "ThreeFingerSlideEnabled",
        0,
    ),
    (
        r"Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad",
        "FourFingerSlideEnabled",
        0,
    ),
];
static LOCK: Mutex<()> = Mutex::new(());
/// Settings that were left as somebody chose them, for the record of the next
/// exam. The recovery at the start runs before anything can be recorded.
static KEPT: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// A journal that nobody can read was set aside, for the same record.
static UNREADABLE: AtomicBool = AtomicBool::new(false);

pub(super) fn take_kept() -> Vec<String> {
    std::mem::take(&mut KEPT.lock().unwrap_or_else(|e| e.into_inner()))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RawValue {
    kind: u32,
    bytes: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub(super) key: String,
    pub(super) name: String,
    pub(super) applied: u32,
    pub(super) original: Option<RawValue>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    pub(super) version: u32,
    pub(super) entries: Vec<Entry>,
}

pub(super) fn applied(value: u32) -> RawValue {
    RawValue {
        kind: 4,
        bytes: value.to_le_bytes().to_vec(),
    }
}

/// So many damaged journals are kept.
const ASIDE: usize = 5;

/// `windows-lockdown.json.unreadable`, then the same with a number.
fn aside(place: &Path, number: usize) -> PathBuf {
    let mut name = place.as_os_str().to_owned();
    name.push(".unreadable");
    if number > 1 {
        name.push(format!("-{number}"));
    }
    name.into()
}

/// Whether a damaged journal was set aside since the last question.
pub(super) fn take_unreadable() -> bool {
    UNREADABLE.swap(false, Ordering::SeqCst)
}

fn validate(journal: &Journal) -> Result<(), String> {
    if journal.version != 1 || journal.entries.len() != SETTINGS.len() {
        return Err("Unsupported or incomplete registry journal".into());
    }
    for (entry, &(key, name, desired)) in journal.entries.iter().zip(SETTINGS.iter()) {
        if entry.key != key
            || entry.name != name
            || entry.applied != desired
            || entry
                .original
                .as_ref()
                .is_some_and(|v| v.bytes.len() > MAX_VALUE)
        {
            return Err("Invalid registry journal setting or value".into());
        }
    }
    Ok(())
}

pub(super) trait Registry {
    fn read(&mut self, key: &str, name: &str) -> Result<Option<RawValue>, String>;
    fn write(&mut self, key: &str, name: &str, value: Option<&RawValue>) -> Result<(), String>;
    /// Whether Windows lets this process write values of `key`, or make it.
    fn may_write(&mut self, key: &str) -> bool;
    /// Waits until what was written is on the disk. Windows does that later by itself.
    fn flush(&mut self) -> Result<(), String>;
}

/// Why the journal that is there does not help.
#[derive(Debug)]
pub(super) enum NoJournal {
    /// Its content is no JSON, as after a power cut or a fault of the disk.
    Damaged(String),
    /// It could not be read, or it is whole but not one that this version knows.
    Other(String),
}

impl From<String> for NoJournal {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

pub(super) trait Storage {
    fn load(&mut self) -> Result<Option<Journal>, NoJournal>;
    /// Moves a damaged journal out of the way, next to where it was.
    fn set_aside(&mut self) -> Result<(), String>;
    fn publish(&mut self, journal: &Journal) -> Result<(), String>;
    /// Puts `journal` in the place of the one that is there, at once or not at all.
    fn replace(&mut self, journal: &Journal) -> Result<(), String>;
    fn remove(&mut self) -> Result<(), String>;
}

fn engage_for_privilege_with(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
    elevated: bool,
) -> Result<RegistryLockdown, String> {
    if elevated {
        engage_with(registry, storage)?;
        Ok(RegistryLockdown::of(|_| Ok(())))
    } else {
        registry_normal_user::engage(registry, storage)
    }
}

/// With administrator rights every setting has to be applied, or the exam does not start.
fn engage_with(registry: &mut impl Registry, storage: &mut impl Storage) -> Result<(), String> {
    // A previous session's original state must never be replaced by a new snapshot.
    restore_with(registry, storage)?;
    let journal = snapshot(registry)?;
    storage.publish(&journal)?;
    journal
        .entries
        .iter()
        .try_for_each(|entry| apply(registry, entry))
}

pub(super) fn snapshot(registry: &mut impl Registry) -> Result<Journal, String> {
    let mut entries = Vec::with_capacity(SETTINGS.len());
    for &(key, name, desired) in &SETTINGS {
        let original = registry.read(key, name)?;
        if original.as_ref().is_some_and(|v| v.bytes.len() > MAX_VALUE) {
            return Err(format!(
                "Registry value too large to snapshot: {key}\\{name}"
            ));
        }
        entries.push(Entry {
            key: key.into(),
            name: name.into(),
            applied: desired,
            original,
        });
    }
    Ok(Journal {
        version: 1,
        entries,
    })
}

/// Only for an entry of a journal that is published.
pub(super) fn apply(registry: &mut impl Registry, entry: &Entry) -> Result<(), String> {
    let desired = applied(entry.applied);
    let current = registry.read(&entry.key, &entry.name)?;
    if current.as_ref() == Some(&desired) {
        return Ok(());
    }
    if current != entry.original {
        return Err(format!(
            "Registry changed during engagement: {}\\{}",
            entry.key, entry.name
        ));
    }
    registry.write(&entry.key, &entry.name, Some(&desired))?;
    if registry.read(&entry.key, &entry.name)? != Some(desired) {
        return Err(format!(
            "Registry engagement verification failed: {}\\{}",
            entry.key, entry.name
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Restored {
    NothingToDo,
    All,
    /// Somebody had changed a setting since, and it stays like that.
    SomeKept,
}

/// Something of an earlier exam could not be put back. The journal is still there.
pub(super) struct Unfinished {
    pub(super) error: String,
    /// The journal, when all that is left are settings that Windows keeps to
    /// administrators and that this process may not write: they still have the
    /// value of the exam. The next start with administrator rights puts them back.
    pub(super) for_administrator: Option<Journal>,
}

impl From<String> for Unfinished {
    fn from(error: String) -> Self {
        Self {
            error,
            for_administrator: None,
        }
    }
}

pub(super) fn restore_with(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
) -> Result<Restored, String> {
    try_restore(registry, storage).map_err(|unfinished| unfinished.error)
}

/// Puts the values from before back. A value that is neither ours nor the one
/// from before was chosen by a person since then: it stays, and is settled.
/// Fails, and keeps the journal, only while one of ours cannot be put back.
pub(super) fn try_restore(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
) -> Result<Restored, Unfinished> {
    let mut journal = match storage.load() {
        Ok(Some(journal)) => journal,
        Ok(None) => return Ok(Restored::NothingToDo),
        Err(NoJournal::Other(error)) => return Err(error.into()),
        // Nothing can be put back from it, and in its place it refuses every
        // exam. It is kept beside it for whoever wants to look.
        Err(NoJournal::Damaged(error)) => {
            storage.set_aside().map_err(|e| format!("{error}; {e}"))?;
            eprintln!("AMS Access: unreadable registry journal set aside: {error}");
            UNREADABLE.store(true, Ordering::SeqCst);
            return Ok(Restored::NothingToDo);
        }
    };
    validate(&journal)?;
    let mut errors = Vec::new();
    let mut kept = Vec::new();
    for entry in &journal.entries {
        let place = format!("{}\\{}", entry.key, entry.name);
        let attempt = (|| {
            let current = registry.read(&entry.key, &entry.name)?;
            if current == entry.original {
                return Ok(());
            }
            if current != Some(applied(entry.applied)) {
                kept.push(place.clone());
                return Ok(());
            }
            registry.write(&entry.key, &entry.name, entry.original.as_ref())?;
            if registry.read(&entry.key, &entry.name)? != entry.original {
                return Err("restore verification failed".to_string());
            }
            Ok(())
        })();
        if let Err(error) = attempt {
            errors.push(format!("{place}: {error}"));
        }
    }
    if !errors.is_empty() {
        let error = format!("Registry restore incomplete: {}", errors.join("; "));
        if only_for_administrator(registry, &journal).is_none() {
            return Err(error.into());
        }
        // What somebody chose is the value from before for the next exam.
        if !kept.is_empty() && settle(registry, storage, &mut journal).is_ok() {
            remember_kept(kept);
        }
        return Err(Unfinished {
            error,
            for_administrator: Some(journal),
        });
    }
    // The journal must not be gone first: after a power cut nobody would know that the
    // values are still ours. Where it cannot be done it is as good as it was.
    if let Err(error) = registry.flush() {
        eprintln!("AMS Access: the settings reach the disk later: {error}");
    }
    storage.remove()?;
    if kept.is_empty() {
        return Ok(Restored::All);
    }
    remember_kept(kept);
    Ok(Restored::SomeKept)
}

fn remember_kept(kept: Vec<String>) {
    eprintln!("AMS Access: settings changed by somebody stay: {kept:?}");
    KEPT.lock().unwrap_or_else(|e| e.into_inner()).extend(kept);
}

/// The settings that still have the value of the exam, when Windows lets this
/// process write none of them. Nothing when one of them could be put back now, or
/// cannot be read: it could be anything.
fn only_for_administrator<'a>(
    registry: &mut impl Registry,
    journal: &'a Journal,
) -> Option<Vec<&'a str>> {
    let mut left = Vec::new();
    for entry in &journal.entries {
        let now = registry.read(&entry.key, &entry.name).ok()?;
        if now == entry.original || now != Some(applied(entry.applied)) {
            continue;
        }
        if registry.may_write(&entry.key) {
            return None;
        }
        left.push(entry.name.as_str());
    }
    (!left.is_empty()).then_some(left)
}

/// Writes into the journal what somebody chose since. Without that the journal
/// stays as it was, and so do these settings.
fn settle(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
    journal: &mut Journal,
) -> Result<(), String> {
    let mut settled = snapshot(registry)?;
    for (new, old) in settled.entries.iter_mut().zip(&journal.entries) {
        if new.original == Some(applied(new.applied)) {
            new.original.clone_from(&old.original);
        }
    }
    storage.replace(&settled)?;
    *journal = settled;
    Ok(())
}

pub(super) struct FileStorage(pub(super) PathBuf);

impl FileStorage {
    fn local() -> Result<Self, String> {
        let root = std::env::var_os("LOCALAPPDATA")
            .filter(|s| !s.is_empty())
            .ok_or("LOCALAPPDATA is unavailable; registry lockdown refused")?;
        Ok(Self::below(PathBuf::from(root)))
    }

    fn below(local_app_data: PathBuf) -> Self {
        Self(
            local_app_data
                .join("AMSAccess")
                .join("windows-lockdown.json"),
        )
    }
}

impl FileStorage {
    /// Writes the journal beside its place. `into_place` gets it there with
    /// fully synced contents.
    fn put(
        &self,
        journal: &Journal,
        into_place: impl Fn(&Path, &Path) -> Result<(), String>,
    ) -> Result<(), String> {
        validate(journal)?;
        let bytes = serde_json::to_vec(journal).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_JOURNAL {
            return Err("Registry journal exceeds size limit".into());
        }
        let dir = self.0.parent().ok_or("Invalid registry journal path")?;
        fs::create_dir_all(dir)
            .map_err(|e| format!("Cannot create registry journal directory: {e}"))?;
        for i in 0..100 {
            let temp = dir.join(format!(".windows-lockdown-{}-{i}.tmp", std::process::id()));
            let mut file = match OpenOptions::new().write(true).create_new(true).open(&temp) {
                Ok(file) => file,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("Cannot create registry journal temp file: {e}")),
            };
            let written = file
                .write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|e| format!("Cannot sync registry journal: {e}"));
            drop(file);
            let result = written.and_then(|()| into_place(&temp, &self.0));
            let _ = fs::remove_file(&temp);
            return result;
        }
        Err("No free registry journal temporary filename".into())
    }
}

impl Storage for FileStorage {
    fn load(&mut self) -> Result<Option<Journal>, NoJournal> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

        // LOCALAPPDATA is expected to be a private, per-user directory. Treat
        // the journal file itself as untrusted: open the link, not its target,
        // then reject reparse points before parsing or touching the registry.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&self.0)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("Cannot open registry journal: {e}").into()),
        };
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(String::from("Registry journal is not a regular file").into());
        }
        if metadata.len() > MAX_JOURNAL {
            return Err(String::from("Registry journal exceeds size limit").into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_JOURNAL + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_JOURNAL {
            return Err(String::from("Registry journal exceeds size limit").into());
        }
        let journal: Journal = serde_json::from_slice(&bytes).map_err(|e| {
            let error = format!("Invalid registry journal: {e}");
            match serde_json::from_slice::<serde::de::IgnoredAny>(&bytes) {
                Ok(_) => NoJournal::Other(error),
                Err(_) => NoJournal::Damaged(error),
            }
        })?;
        validate(&journal)?;
        Ok(Some(journal))
    }

    fn set_aside(&mut self) -> Result<(), String> {
        // The next free place, or that of the last one.
        let place = (1..ASIDE)
            .map(|number| aside(&self.0, number))
            .find(|place| fs::symlink_metadata(place).is_err())
            .unwrap_or_else(|| aside(&self.0, ASIDE));
        fs::rename(&self.0, place)
            .map_err(|e| format!("Cannot set the registry journal aside: {e}"))
    }

    fn publish(&mut self, journal: &Journal) -> Result<(), String> {
        // The hard link is an atomic, no-clobber publication.
        self.put(journal, |temp, place| {
            fs::hard_link(temp, place).map_err(|e| {
                format!("Cannot publish registry journal (existing journal is preserved): {e}")
            })
        })
    }

    fn replace(&mut self, journal: &Journal) -> Result<(), String> {
        self.put(journal, |temp, place| {
            fs::rename(temp, place).map_err(|e| format!("Cannot replace registry journal: {e}"))
        })
    }

    fn remove(&mut self) -> Result<(), String> {
        fs::remove_file(&self.0).map_err(|e| format!("Cannot remove registry journal: {e}"))
    }
}

/// The settings of one account.
pub(super) struct WindowsRegistry {
    root: HKEY,
    /// Where they begin below `root`, with its last `\`.
    start: String,
}

impl WindowsRegistry {
    pub(super) fn own() -> Self {
        Self {
            root: HKEY_CURRENT_USER,
            start: String::new(),
        }
    }

    /// `None` unless the settings are loaded, as while that person is signed
    /// in. Without them every value would look as if somebody had deleted it.
    fn of_account(sid: &str) -> Option<Self> {
        let mut key = HKEY::default();
        let name = HSTRING::from(sid);
        let status = unsafe { RegOpenKeyExW(HKEY_USERS, &name, None, KEY_QUERY_VALUE, &mut key) };
        (status == ERROR_SUCCESS).then(|| {
            drop(Key(key));
            Self {
                root: HKEY_USERS,
                start: format!("{sid}\\"),
            }
        })
    }
}

impl Registry for WindowsRegistry {
    fn read(&mut self, key: &str, name: &str) -> Result<Option<RawValue>, String> {
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let key = &format!("{}{key}", self.start);
        let mut handle = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(
                self.root,
                windows::core::PCWSTR(wide(key).as_ptr()),
                None,
                KEY_QUERY_VALUE,
                &mut handle,
            )
        };
        if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("Open HKCU\\{key}: {status:?}"));
        }
        let _guard = Key(handle);
        let name = wide(name);
        // Retry when the value changes between sizing and reading; never accept
        // a truncated value as an original snapshot.
        for _ in 0..4 {
            let mut kind = REG_VALUE_TYPE::default();
            let mut len = 0u32;
            let status = unsafe {
                RegQueryValueExW(
                    handle,
                    windows::core::PCWSTR(name.as_ptr()),
                    None,
                    Some(&mut kind),
                    None,
                    Some(&mut len),
                )
            };
            if status == ERROR_FILE_NOT_FOUND {
                return Ok(None);
            }
            if status != ERROR_SUCCESS && status != ERROR_MORE_DATA {
                return Err(format!("Query registry value: {status:?}"));
            }
            if len as usize > MAX_VALUE {
                return Err("Registry value too large to snapshot".into());
            }
            let mut bytes = vec![0; len as usize];
            let status = unsafe {
                RegQueryValueExW(
                    handle,
                    windows::core::PCWSTR(name.as_ptr()),
                    None,
                    Some(&mut kind),
                    Some(bytes.as_mut_ptr()),
                    Some(&mut len),
                )
            };
            if status == ERROR_FILE_NOT_FOUND {
                return Ok(None);
            }
            if status == ERROR_MORE_DATA {
                continue;
            }
            if status != ERROR_SUCCESS {
                return Err(format!("Read registry value: {status:?}"));
            }
            bytes.truncate(len as usize);
            return Ok(Some(RawValue {
                kind: kind.0,
                bytes,
            }));
        }
        Err("Registry value changed repeatedly while reading".into())
    }

    fn write(&mut self, key: &str, name: &str, value: Option<&RawValue>) -> Result<(), String> {
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let key = &format!("{}{key}", self.start);
        let mut handle = HKEY::default();
        let path = wide(key);
        let status = if value.is_some() {
            unsafe {
                RegCreateKeyExW(
                    self.root,
                    windows::core::PCWSTR(path.as_ptr()),
                    None,
                    windows::core::PWSTR::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    None,
                    &mut handle,
                    None,
                )
            }
        } else {
            unsafe {
                RegOpenKeyExW(
                    self.root,
                    windows::core::PCWSTR(path.as_ptr()),
                    None,
                    KEY_SET_VALUE,
                    &mut handle,
                )
            }
        };
        if value.is_none() && (status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND) {
            return Ok(());
        }
        if status != ERROR_SUCCESS {
            return Err(format!("Open HKCU\\{key} for writing: {status:?}"));
        }
        let _guard = Key(handle);
        let name = wide(name);
        let status = match value {
            Some(raw) => unsafe {
                RegSetValueExW(
                    handle,
                    windows::core::PCWSTR(name.as_ptr()),
                    None,
                    REG_VALUE_TYPE(raw.kind),
                    Some(&raw.bytes),
                )
            },
            None => unsafe { RegDeleteValueW(handle, windows::core::PCWSTR(name.as_ptr())) },
        };
        if value.is_none() && status == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        if status != ERROR_SUCCESS {
            return Err(format!("Write registry value: {status:?}"));
        }
        Ok(())
    }

    fn may_write(&mut self, key: &str) -> bool {
        // A key that is missing is made below the nearest one that exists.
        let mut path = format!("{}{key}", self.start);
        let mut access = KEY_SET_VALUE;
        loop {
            let mut handle = HKEY::default();
            let name = HSTRING::from(&path);
            let status = unsafe { RegOpenKeyExW(self.root, &name, None, access, &mut handle) };
            if status == ERROR_SUCCESS {
                drop(Key(handle));
                return true;
            }
            let missing = status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND;
            if !missing || path.is_empty() {
                return false;
            }
            // Above the first part of the path is `root`, which has no name.
            path.truncate(path.rfind('\\').unwrap_or(0));
            access = KEY_CREATE_SUB_KEY;
        }
    }

    fn flush(&mut self) -> Result<(), String> {
        // Any key stands for all settings of the account.
        let mut handle = HKEY::default();
        let start = HSTRING::from(self.start.trim_end_matches('\\'));
        let status =
            unsafe { RegOpenKeyExW(self.root, &start, None, KEY_QUERY_VALUE, &mut handle) };
        if status != ERROR_SUCCESS {
            return Err(format!("Open the settings: {status:?}"));
        }
        let _guard = Key(handle);
        let status = unsafe { RegFlushKey(handle) };
        if status != ERROR_SUCCESS {
            return Err(format!("Flush the settings: {status:?}"));
        }
        Ok(())
    }
}

struct Key(windows::Win32::System::Registry::HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        let _ = unsafe { windows::Win32::System::Registry::RegCloseKey(self.0) };
    }
}

pub(super) fn engage(elevated: bool) -> Result<RegistryLockdown, String> {
    let _lock = LOCK
        .lock()
        .map_err(|_| "Registry transaction lock poisoned")?;
    engage_for_privilege_with(
        &mut WindowsRegistry::own(),
        &mut FileStorage::local()?,
        elevated,
    )
}

pub(super) fn restore() -> Result<(), String> {
    let _lock = LOCK
        .lock()
        .map_err(|_| "Registry transaction lock poisoned")?;
    restore_with(&mut WindowsRegistry::own(), &mut FileStorage::local()?).map(drop)
}

/// What came of putting back the settings of every account. The numbers are the
/// exit code of the program, which an installer writes to its log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    Restored = 0,
    /// No account that is signed in had anything to put back.
    NothingToDo = 3,
    SomeKept = 4,
    NoAccounts = 11,
    Failed = 12,
}

/// The settings of everybody who is signed in to this computer, as far as this
/// process may: an uninstaller can run as somebody else than the candidate, or
/// as the system. The second value says whether the folder in LOCALAPPDATA is
/// that of another account.
pub(super) fn restore_all_accounts() -> (Outcome, bool) {
    let Ok(_lock) = LOCK.lock() else {
        return (Outcome::Failed, false);
    };
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let own = own_account().unwrap_or_default();
    restore_accounts(&own, &accounts(), local, |sid| {
        if sid == own {
            Some(WindowsRegistry::own())
        } else {
            WindowsRegistry::of_account(sid)
        }
    })
}

const THE_SYSTEM: &str = "S-1-5-18";

/// Each account by its own folder. Windows Installer starts a program as the
/// system with the environment of whoever removes the app: the journal found
/// through LOCALAPPDATA is then that of the candidate, but the settings of this
/// process are those of the system. Put together, every setting of the candidate
/// looked as if somebody had changed it, and the journal was gone.
fn restore_accounts<R: Registry>(
    own: &str,
    accounts: &[(String, PathBuf)],
    local_app_data: Option<PathBuf>,
    mut open: impl FnMut(&str) -> Option<R>,
) -> (Outcome, bool) {
    let mut places: Vec<(&str, PathBuf)> = accounts
        .iter()
        .map(|(sid, profile)| (sid.as_str(), profile.join("AppData").join("Local")))
        .collect();
    // Short names such as RUNNER~1 and a backslash at the end are the same folder.
    let full = |path: &PathBuf| {
        let path = fs::canonicalize(path).unwrap_or_else(|_| path.clone());
        path.components().collect::<PathBuf>().into_os_string()
    };
    let same = |a: &PathBuf, b: &PathBuf| full(a).eq_ignore_ascii_case(full(b));
    let mut foreign = false;
    if let Some(local) = local_app_data.filter(|path| path.is_absolute()) {
        match places.iter().find(|(_, folder)| same(folder, &local)) {
            Some((sid, _)) => foreign = *sid != own,
            // The system has no folder but its own: this is somebody's.
            None if own == THE_SYSTEM => foreign = true,
            // The own folder can be somewhere else.
            None => places.push((own, local)),
        }
    }
    let mut outcome = if accounts.is_empty() {
        Outcome::NoAccounts
    } else {
        Outcome::NothingToDo
    };
    for (sid, folder) in places {
        let Some(mut registry) = open(sid) else {
            continue;
        };
        let result = restore_with(&mut registry, &mut FileStorage::below(folder));
        outcome = match result {
            Err(error) => {
                eprintln!("AMS Access: settings of {sid} not restored: {error}");
                Outcome::Failed
            }
            Ok(_) if outcome == Outcome::Failed => outcome,
            Ok(Restored::SomeKept) => Outcome::SomeKept,
            Ok(Restored::All) if outcome != Outcome::SomeKept => Outcome::Restored,
            Ok(_) => outcome,
        };
    }
    (outcome, foreign)
}

/// The account of this process, by the name of its settings in the registry.
fn own_account() -> Option<String> {
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    let mut token = HANDLE::default();
    // Aligned for the pointer at its start, and larger than any answer.
    let mut user = [0u64; 32];
    let mut length = 0;
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        let answer = GetTokenInformation(
            token,
            TokenUser,
            Some(user.as_mut_ptr().cast()),
            std::mem::size_of_val(&user) as u32,
            &mut length,
        );
        let _ = CloseHandle(token);
        answer.ok()?;
        let mut text = windows::core::PWSTR::null();
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        ConvertSidToStringSidW(sid, &mut text).ok()?;
        let own = text.to_string().ok();
        let _ = LocalFree(Some(HLOCAL(text.0.cast())));
        own
    }
}

/// Everybody with a profile on this computer, by the name Windows gives the
/// account in the registry.
fn accounts() -> Vec<(String, PathBuf)> {
    const LIST: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList";
    let mut found = Vec::new();
    let mut list = HKEY::default();
    let path = HSTRING::from(LIST);
    let access = KEY_QUERY_VALUE | KEY_ENUMERATE_SUB_KEYS;
    if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, &path, None, access, &mut list) } != ERROR_SUCCESS
    {
        return found;
    }
    let list = Key(list);
    for index in 0.. {
        let mut name = [0u16; 256];
        if unsafe { RegEnumKeyW(list.0, index, Some(&mut name)) } != ERROR_SUCCESS {
            break;
        }
        let sid = until_zero(&name);
        // Windows fills in variables such as %SystemDrive%.
        let mut folder = [0u16; 1024];
        let mut bytes = std::mem::size_of_val(&folder) as u32;
        let status = unsafe {
            RegGetValueW(
                list.0,
                &HSTRING::from(&sid),
                windows::core::w!("ProfileImagePath"),
                RRF_RT_REG_SZ,
                None,
                Some(folder.as_mut_ptr().cast()),
                Some(&mut bytes),
            )
        };
        if status == ERROR_SUCCESS {
            found.push((sid, PathBuf::from(until_zero(&folder))));
        }
    }
    found
}

pub(super) fn until_zero(wide: &[u16]) -> String {
    let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
    String::from_utf16_lossy(&wide[..end])
}

/// Fail closed on an inaccessible journal or an unavailable app-data directory.
pub(super) fn pending() -> bool {
    let Ok(_lock) = LOCK.lock() else {
        return true;
    };
    let Ok(mut storage) = FileStorage::local() else {
        return true;
    };
    is_pending(&mut WindowsRegistry::own(), &mut storage)
}

/// Whether something is left that this process has to put back.
pub(super) fn is_pending(registry: &mut impl Registry, storage: &mut impl Storage) -> bool {
    match storage.load() {
        Ok(None) => false,
        // An exam does not wait for what only an administrator can put back.
        Ok(Some(journal)) => only_for_administrator(registry, &journal).is_none(),
        Err(_) => true,
    }
}

/// What stays switched off until the app is started with administrator rights.
pub(super) fn left_for_administrator() -> Option<String> {
    let _lock = LOCK.lock().ok()?;
    let mut storage = FileStorage::local().ok()?;
    still_switched_off(&mut WindowsRegistry::own(), &mut storage)
}

pub(super) fn still_switched_off(
    registry: &mut impl Registry,
    storage: &mut impl Storage,
) -> Option<String> {
    let journal = storage.load().ok()??;
    let left = only_for_administrator(registry, &journal)?;
    let names: Vec<_> = left.into_iter().map(in_words).collect();
    Some(format!("Still switched off: {}", names.join(", ")))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::rc::Rc;
    use std::sync::atomic::AtomicUsize;

    #[derive(Default)]
    pub(in super::super) struct Fake {
        pub values: HashMap<(String, String), RawValue>,
        pub writes: usize,
        pub fail_at: Option<usize>,
        pub fail_read: Option<String>,
        pub silent_write: bool,
        /// Keys below this one are closed to this process.
        pub closed: Option<&'static str>,
        /// The values on the disk, and how often they were put there.
        pub on_disk: HashMap<(String, String), RawValue>,
        pub flushes: usize,
        pub fail_flush: bool,
    }
    impl Registry for Fake {
        fn read(&mut self, key: &str, name: &str) -> Result<Option<RawValue>, String> {
            if self.fail_read.as_deref() == Some(name) {
                return Err("injected read failure".into());
            }
            Ok(self.values.get(&(key.into(), name.into())).cloned())
        }
        fn write(&mut self, key: &str, name: &str, value: Option<&RawValue>) -> Result<(), String> {
            self.writes += 1;
            if self.fail_at == Some(self.writes) {
                return Err("injected write failure".into());
            }
            if !self.may_write(key) {
                return Err("access denied".into());
            }
            if self.silent_write {
                return Ok(());
            }
            let slot = (key.into(), name.into());
            if let Some(value) = value {
                self.values.insert(slot, value.clone());
            } else {
                self.values.remove(&slot);
            }
            Ok(())
        }
        fn may_write(&mut self, key: &str) -> bool {
            !self.closed.is_some_and(|closed| key.starts_with(closed))
        }
        fn flush(&mut self) -> Result<(), String> {
            if self.fail_flush {
                return Err("injected flush failure".into());
            }
            self.on_disk = self.values.clone();
            self.flushes += 1;
            Ok(())
        }
    }
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    pub(in super::super) struct TestStore {
        pub storage: FileStorage,
        dir: PathBuf,
    }
    impl TestStore {
        pub fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ams-registry-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&dir).unwrap();
            Self {
                storage: FileStorage(dir.join("windows-lockdown.json")),
                dir,
            }
        }
    }
    impl Drop for TestStore {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    pub(in super::super) struct RejectPublish(pub FileStorage);
    impl Storage for RejectPublish {
        fn load(&mut self) -> Result<Option<Journal>, NoJournal> {
            self.0.load()
        }
        fn set_aside(&mut self) -> Result<(), String> {
            self.0.set_aside()
        }
        fn publish(&mut self, _: &Journal) -> Result<(), String> {
            Err("injected publish failure".into())
        }
        fn replace(&mut self, _: &Journal) -> Result<(), String> {
            Err("injected publish failure".into())
        }
        fn remove(&mut self) -> Result<(), String> {
            self.0.remove()
        }
    }

    #[test]
    fn elevated_entry_still_applies_registry_and_propagates_write_failures() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        assert_eq!(
            engage_for_privilege_with(&mut reg, &mut store.storage, true).unwrap(),
            RegistryLockdown::of(|_| Ok(()))
        );
        assert!(store.storage.load().unwrap().is_some());
        restore_with(&mut reg, &mut store.storage).unwrap();
        reg.fail_at = Some(reg.writes + 1);
        assert!(engage_for_privilege_with(&mut reg, &mut store.storage, true).is_err());
        assert!(store.storage.load().unwrap().is_some());
    }

    #[test]
    fn idle_restore_and_publish_failure_never_write_registry() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.writes, 0);
        assert!(engage_with(
            &mut reg,
            &mut RejectPublish(FileStorage(store.storage.0.clone()))
        )
        .is_err());
        assert_eq!(reg.writes, 0);
        assert!(store.storage.load().unwrap().is_none());
    }

    #[test]
    fn failed_read_and_corrupt_journal_never_mutate_registry() {
        let mut store = TestStore::new();
        let mut reg = Fake {
            fail_read: Some(SETTINGS[2].1.into()),
            ..Default::default()
        };
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, 0);
        assert!(store.storage.load().unwrap().is_none());
        fs::write(&store.storage.0, b"{}").unwrap();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, 0);
        assert_eq!(fs::read(&store.storage.0).unwrap(), b"{}");
    }

    /// A journal that looks at the disk in the moment it goes.
    struct Watched<'a> {
        files: &'a mut FileStorage,
        registry: Rc<RefCell<Fake>>,
        on_disk_then: Option<HashMap<(String, String), RawValue>>,
    }
    impl Storage for Watched<'_> {
        fn load(&mut self) -> Result<Option<Journal>, NoJournal> {
            self.files.load()
        }
        fn set_aside(&mut self) -> Result<(), String> {
            self.files.set_aside()
        }
        fn publish(&mut self, journal: &Journal) -> Result<(), String> {
            self.files.publish(journal)
        }
        fn replace(&mut self, journal: &Journal) -> Result<(), String> {
            self.files.replace(journal)
        }
        fn remove(&mut self) -> Result<(), String> {
            self.on_disk_then = Some(self.registry.borrow().on_disk.clone());
            self.files.remove()
        }
    }

    #[test]
    fn the_values_are_on_the_disk_before_the_journal_is_gone() {
        let mut store = TestStore::new();
        let mut registry = Rc::new(RefCell::new(Fake::default()));
        let (key, name, _) = SETTINGS[0];
        let original = RawValue {
            kind: 4,
            bytes: vec![0; 4],
        };
        let place = (key.to_string(), name.to_string());
        registry.borrow_mut().values.insert(place, original);
        let before = registry.borrow().values.clone();
        let mut storage = Watched {
            files: &mut store.storage,
            registry: registry.clone(),
            on_disk_then: None,
        };
        engage_with(&mut registry, &mut storage).unwrap();
        restore_with(&mut registry, &mut storage).unwrap();
        assert_eq!(storage.on_disk_then, Some(before));
        // Without a journal there is nothing to wait for.
        restore_with(&mut registry, &mut storage).unwrap();
        assert_eq!(registry.borrow().flushes, 1);
        // Where Windows cannot do it, everybody still gets out and in again.
        registry.borrow_mut().fail_flush = true;
        engage_with(&mut registry, &mut storage).unwrap();
        restore_with(&mut registry, &mut storage).unwrap();
        assert!(storage.load().unwrap().is_none());
    }

    #[test]
    fn round_trip_raw_values_and_absences() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        let (key, name, _) = SETTINGS[0];
        let original = RawValue {
            kind: 7,
            bytes: vec![0, 255, 12, 0],
        };
        reg.values
            .insert((key.into(), name.into()), original.clone());
        engage_with(&mut reg, &mut store.storage).unwrap();
        assert!(store.storage.load().unwrap().is_some());
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values.get(&(key.into(), name.into())), Some(&original));
        assert_eq!(reg.values.len(), 1);
        assert!(store.storage.load().unwrap().is_none());
        restore_with(&mut reg, &mut store.storage).unwrap();
    }

    #[test]
    fn mixed_original_values_are_restored_byte_for_byte() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        for (i, raw) in [
            applied(0),
            applied(1),
            RawValue {
                kind: 7,
                bytes: vec![0, 255, 12, 0],
            },
        ]
        .into_iter()
        .enumerate()
        {
            let (key, name, _) = SETTINGS[i];
            reg.values.insert((key.into(), name.into()), raw);
        }
        let before = reg.values.clone();
        engage_with(&mut reg, &mut store.storage).unwrap();
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert_eq!(reg.values, before);
    }

    #[test]
    fn silent_engagement_write_is_detected_and_journal_retained() {
        let mut store = TestStore::new();
        let mut reg = Fake {
            silent_write: true,
            ..Default::default()
        };
        assert!(engage_with(&mut reg, &mut store.storage)
            .unwrap_err()
            .contains("verification"));
        assert_eq!(reg.writes, 1);
        assert!(store.storage.load().unwrap().is_some());
    }

    #[test]
    fn partial_failure_recovers_and_existing_journal_cannot_be_replaced() {
        let mut store = TestStore::new();
        let mut reg = Fake {
            fail_at: Some(3),
            ..Default::default()
        };
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert!(store.storage.load().unwrap().is_some());
        reg.fail_at = None;
        engage_with(&mut reg, &mut store.storage).unwrap();
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert!(reg.values.is_empty());
    }

    /// The settings stay as they are, and the next exam says so in its record.
    #[test]
    fn corruption_preserves_the_journal() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        engage_with(&mut reg, &mut store.storage).unwrap();
        fs::write(&store.storage.0, b"broken").unwrap();
        let (writes, values) = (reg.writes, reg.values.clone());
        restore_with(&mut reg, &mut store.storage).unwrap();
        assert!(!store.storage.0.exists());
        assert_eq!(fs::read(aside(&store.storage.0, 1)).unwrap(), b"broken");
        assert_eq!((reg.writes, &reg.values), (writes, &values));
        assert!(take_unreadable());
        // The first ones stay as they are, and there are never more than a few.
        for number in 2..=ASIDE + 2 {
            fs::write(&store.storage.0, format!("broken {number}")).unwrap();
            restore_with(&mut reg, &mut store.storage).unwrap();
            let last = aside(&store.storage.0, number.min(ASIDE));
            assert_eq!(
                fs::read_to_string(last).unwrap(),
                format!("broken {number}")
            );
        }
        assert_eq!(fs::read(aside(&store.storage.0, 1)).unwrap(), b"broken");
        assert_eq!(fs::read_dir(&store.dir).unwrap().count(), ASIDE);
        // Where it cannot be moved it refuses as before.
        fs::write(&store.storage.0, b"broken").unwrap();
        let last = aside(&store.storage.0, ASIDE);
        fs::remove_file(&last).unwrap();
        fs::create_dir_all(last.join("in the way")).unwrap();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, writes);
        assert!(store.storage.0.exists());
    }

    /// The refusal stays while a value is still ours, and somebody else's
    /// choice beside it is not touched.
    #[test]
    fn external_edit_is_never_overwritten_and_restore_can_retry() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        engage_with(&mut reg, &mut store.storage).unwrap();
        let (key, name, _) = SETTINGS[3];
        reg.values.insert((key.into(), name.into()), applied(98));
        reg.fail_at = Some(reg.writes + 1);
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert!(store.storage.load().unwrap().is_some());
        assert!(engage_for_privilege_with(
            &mut Fake {
                fail_at: Some(1),
                values: reg.values.clone(),
                ..Default::default()
            },
            &mut store.storage,
            true
        )
        .is_err());
        reg.fail_at = None;
        restore_with(&mut reg, &mut store.storage).unwrap();
        let chosen = HashMap::from([((key.into(), name.into()), applied(98))]);
        assert_eq!(reg.values, chosen);
        assert!(store.storage.load().unwrap().is_none());
    }

    #[test]
    fn everybody_with_a_profile_is_found_and_only_loaded_settings_are_opened() {
        let accounts = accounts();
        for (sid, profile) in &accounts {
            assert!(sid.starts_with("S-1-"), "{sid}");
            assert!(profile.is_absolute(), "{profile:?}");
        }
        // With the folder this account really has.
        let own = own_account().unwrap();
        let (_, profile) = accounts.iter().find(|(sid, _)| *sid == own).unwrap();
        let real = std::env::var("USERPROFILE").unwrap();
        assert!(
            profile.as_os_str().eq_ignore_ascii_case(&real),
            "{accounts:?}"
        );
        assert!(WindowsRegistry::of_account(&own).is_some());
        assert!(WindowsRegistry::of_account("S-1-5-21-1-2-3-4").is_none());
        // Exists on every Windows, for the system itself.
        let mut system = WindowsRegistry::of_account(".DEFAULT").unwrap();
        assert_eq!(system.read("Software\\AMS-no-such-key", "x"), Ok(None));
    }

    /// The settings of two accounts, and the profile folder of the candidate with
    /// what an exam that crashed has left.
    struct TwoAccounts {
        system: Rc<RefCell<Fake>>,
        candidate: Rc<RefCell<Fake>>,
        store: TestStore,
        accounts: Vec<(String, PathBuf)>,
    }
    impl Registry for Rc<RefCell<Fake>> {
        fn read(&mut self, key: &str, name: &str) -> Result<Option<RawValue>, String> {
            self.borrow_mut().read(key, name)
        }
        fn write(&mut self, key: &str, name: &str, value: Option<&RawValue>) -> Result<(), String> {
            self.borrow_mut().write(key, name, value)
        }
        fn may_write(&mut self, key: &str) -> bool {
            self.borrow_mut().may_write(key)
        }
        fn flush(&mut self) -> Result<(), String> {
            self.borrow_mut().flush()
        }
    }
    impl TwoAccounts {
        fn after_a_crash() -> Self {
            let store = TestStore::new();
            let folder = |name: &str| store.dir.join(name);
            let accounts = vec![
                ("S-1-5-18".to_owned(), folder("system")),
                ("S-1-5-21-1".to_owned(), folder("candidate")),
            ];
            let mut candidate = Rc::new(RefCell::new(Fake::default()));
            let mut storage = FileStorage::below(accounts[1].1.join("AppData").join("Local"));
            engage_with(&mut candidate, &mut storage).unwrap();
            assert_eq!(candidate.borrow().values.len(), SETTINGS.len());
            Self {
                system: Rc::default(),
                candidate,
                store,
                accounts,
            }
        }
        fn restore(&self, own: &str, local: &str) -> (Outcome, bool) {
            let local = self.store.dir.join(local).join("AppData").join("Local");
            restore_accounts(own, &self.accounts, Some(local), |sid| match sid {
                "S-1-5-18" => Some(self.system.clone()),
                "S-1-5-21-1" => Some(self.candidate.clone()),
                _ => None,
            })
        }
        fn journal(&self) -> bool {
            let mut storage = FileStorage::below(self.accounts[1].1.join("AppData").join("Local"));
            storage.load().unwrap().is_some()
        }
    }

    /// Whoever removes the app, and whichever folder the environment names.
    #[test]
    fn every_account_is_restored_with_its_own_journal() {
        for (own, local, foreign) in [
            ("S-1-5-18", "candidate", true),
            ("S-1-5-18", "candidate\\.", true),
            ("S-1-5-18", "CANDIDATE", true),
            ("S-1-5-18", "system", false),
            ("S-1-5-18", "moved elsewhere", true),
            ("S-1-5-21-1", "candidate", false),
            ("S-1-5-21-1", "moved elsewhere", false),
        ] {
            let test = TwoAccounts::after_a_crash();
            let result = test.restore(own, local);
            assert_eq!(result, (Outcome::Restored, foreign), "{own} {local}");
            assert!(test.candidate.borrow().values.is_empty(), "{own} {local}");
            assert_eq!(test.system.borrow().writes, 0, "{own} {local}");
            assert!(!test.journal());
            assert_eq!(test.restore(own, local).0, Outcome::NothingToDo);
        }
    }

    #[test]
    fn what_was_not_restored_has_a_number_of_its_own() {
        let test = TwoAccounts::after_a_crash();
        test.candidate.borrow_mut().silent_write = true;
        assert_eq!(
            test.restore("S-1-5-18", "candidate"),
            (Outcome::Failed, true)
        );
        assert!(test.journal(), "the next start has to try again");
        test.candidate.borrow_mut().silent_write = false;
        let (key, name, _) = SETTINGS[0];
        let chosen = (key.to_owned(), name.to_owned());
        test.candidate
            .borrow_mut()
            .values
            .insert(chosen, applied(9));
        assert_eq!(test.restore("S-1-5-18", "candidate").0, Outcome::SomeKept);
        let nobody = restore_accounts("S-1-5-18", &[], None, |_| None::<Fake>);
        assert_eq!(nobody, (Outcome::NoAccounts, false));
    }

    #[test]
    fn journal_symlink_is_not_followed() {
        use std::os::windows::fs::symlink_file;

        let mut store = TestStore::new();
        let target = store.dir.join("other.json");
        fs::write(&target, b"outside journal").unwrap();
        // Creating symlinks requires Developer Mode or a privilege on some
        // Windows machines. Only skip when the OS refuses to create one.
        if let Err(error) = symlink_file(&target, &store.storage.0) {
            assert!(
                error.kind() == std::io::ErrorKind::PermissionDenied
                    || error.raw_os_error() == Some(1314), // ERROR_PRIVILEGE_NOT_HELD
                "unexpected symlink creation failure: {error}"
            );
            return;
        }
        let mut reg = Fake::default();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, 0);
        assert_eq!(fs::read(&target).unwrap(), b"outside journal");
    }

    #[test]
    fn valid_journal_publication_never_clobbers_existing_bytes() {
        let mut store = TestStore::new();
        let journal = Journal {
            version: 1,
            entries: SETTINGS
                .iter()
                .map(|&(key, name, desired)| Entry {
                    key: key.into(),
                    name: name.into(),
                    applied: desired,
                    original: None,
                })
                .collect(),
        };
        store.storage.publish(&journal).unwrap();
        let bytes = fs::read(&store.storage.0).unwrap();
        assert!(store.storage.publish(&journal).is_err());
        assert_eq!(fs::read(&store.storage.0).unwrap(), bytes);
    }

    #[test]
    fn reject_invalid_journals_and_no_clobber_publication() {
        let mut store = TestStore::new();
        let mut reg = Fake::default();
        let bad = Journal {
            version: 1,
            entries: vec![Entry {
                key: "NoWinKeys".into(),
                name: "NoWinKeys".into(),
                applied: 1,
                original: None,
            }],
        };
        fs::write(&store.storage.0, serde_json::to_vec(&bad).unwrap()).unwrap();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert!(engage_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, 0);
        assert!(store.storage.publish(&bad).is_err());
        assert!(store.storage.0.exists());
        fs::remove_file(&store.storage.0).unwrap();
        let mut entries = SETTINGS
            .iter()
            .map(|&(key, name, desired)| Entry {
                key: key.into(),
                name: name.into(),
                applied: desired,
                original: None,
            })
            .collect::<Vec<_>>();
        entries[0].applied = 0;
        let wrong = Journal {
            version: 1,
            entries,
        };
        fs::write(&store.storage.0, serde_json::to_vec(&wrong).unwrap()).unwrap();
        assert!(restore_with(&mut reg, &mut store.storage).is_err());
        assert_eq!(reg.writes, 0);
    }
}
