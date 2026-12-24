//! Whose program a process is: its file, the names written into it, and who
//! signed it. Reading a file costs a few milliseconds, so each one is read once;
//! checking a signature reads all of it and is only done for a program that is
//! about to be named in a record.

use super::overlay_rules::{is_system_folder, standing, Owner, Signature, Standing};
use crate::program_watch::access::{self, Access, Proof, Signer};
use crate::program_watch::list::{Named, System};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct FileIdentity {
    pub path: PathBuf,
    /// In lower case.
    pub file: String,
    pub original: Option<String>,
    pub product: Option<String>,
    pub description: Option<String>,
    /// As written in the file, which anybody can do.
    pub company: Option<String>,
    /// The name in the signature. Not checked, see `signature`.
    pub signer: Option<String>,
}

/// The program file of a process. None for some of the system's own.
pub(super) fn path_of(pid: u32) -> Option<PathBuf> {
    use windows::core::PWSTR;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    let answer = unsafe {
        let path = PWSTR(path.as_mut_ptr());
        QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, path, &mut length)
    };
    let _ = unsafe { CloseHandle(process) };
    answer.ok()?;
    let path = String::from_utf16_lossy(&path[..length as usize]);
    (!path.is_empty()).then(|| PathBuf::from(path))
}

pub(super) fn in_system_folder(path: &Path) -> bool {
    use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
    static FOLDER: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let folder = FOLDER.get_or_init(|| {
        let mut folder = [0u16; 260];
        let length = unsafe { GetSystemWindowsDirectoryW(Some(&mut folder)) } as usize;
        String::from_utf16_lossy(&folder[..length.min(folder.len())]).to_lowercase()
    });
    is_system_folder(folder, &path.to_string_lossy().to_lowercase())
}

type Known = HashMap<PathBuf, (Option<SystemTime>, Arc<FileIdentity>)>;
static KNOWN: Mutex<Option<Known>> = Mutex::new(None);

/// Reads new files only until `until`. After that a file that was not read
/// before gives None: the next look goes on with it.
pub(super) fn identity(path: &Path, until: Instant) -> Option<Arc<FileIdentity>> {
    let changed = std::fs::metadata(path)
        .and_then(|data| data.modified())
        .ok();
    {
        let known = KNOWN.lock().unwrap_or_else(|error| error.into_inner());
        if let Some((then, found)) = known.as_ref().and_then(|known| known.get(path)) {
            if *then == changed {
                return Some(found.clone());
            }
        }
    }
    if Instant::now() >= until {
        return None;
    }
    let found = Arc::new(read(path));
    let mut known = KNOWN.lock().unwrap_or_else(|error| error.into_inner());
    let known = known.get_or_insert_default();
    // Far more programs than a computer runs in an exam.
    if known.len() >= 2_000 {
        known.clear();
    }
    known.insert(path.to_owned(), (changed, found.clone()));
    Some(found)
}

fn read(path: &Path) -> FileIdentity {
    let file = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut found = FileIdentity {
        path: path.to_owned(),
        file,
        ..Default::default()
    };
    let name = HSTRING::from(path.as_os_str());
    found.signer = signer(&name);
    if let Some(version) = Version::of(&name) {
        found.original = version.text("OriginalFilename");
        found.product = version.text("ProductName");
        found.description = version.text("FileDescription");
        found.company = version.text("CompanyName");
    }
    found
}

/// The texts about a program that its maker put into the file.
struct Version {
    block: Vec<u64>,
    languages: Vec<(u16, u16)>,
}

impl Version {
    fn of(path: &HSTRING) -> Option<Self> {
        use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW};
        let bytes = unsafe { GetFileVersionInfoSizeW(path, None) };
        if bytes == 0 || bytes > 1 << 20 {
            return None;
        }
        let mut block = vec![0u64; (bytes as usize).div_ceil(8)];
        unsafe { GetFileVersionInfoW(path, None, bytes, block.as_mut_ptr().cast()) }.ok()?;
        let mut version = Self {
            block,
            languages: Vec::new(),
        };
        let listed = version.value::<(u16, u16)>(r"\VarFileInfo\Translation", 4);
        version.languages = listed.unwrap_or_default();
        // Files that name no language, or a wrong one.
        version
            .languages
            .extend([(0x0409, 1200), (0x0409, 1252), (0, 1200)]);
        version.languages.truncate(8);
        Some(version)
    }

    /// `size` is that of one unit in which Windows counts the length.
    fn value<T: Copy>(&self, place: &str, size: usize) -> Option<Vec<T>> {
        use windows::Win32::Storage::FileSystem::VerQueryValueW;
        let mut start = std::ptr::null_mut();
        let mut length = 0;
        let place = HSTRING::from(place);
        let found =
            unsafe { VerQueryValueW(self.block.as_ptr().cast(), &place, &mut start, &mut length) };
        if !found.as_bool() || start.is_null() || length == 0 {
            return None;
        }
        // Only what lies inside the block.
        let whole = std::mem::size_of_val(&self.block[..]);
        let offset = (start as usize).checked_sub(self.block.as_ptr() as usize)?;
        let count =
            (length as usize / size.max(1)).min(whole.checked_sub(offset)? / size_of::<T>());
        Some(
            (0..count)
                .map(|index| unsafe { start.cast::<T>().add(index).read_unaligned() })
                .collect(),
        )
    }

    fn text(&self, name: &str) -> Option<String> {
        self.languages.iter().find_map(|(language, page)| {
            let place = format!(r"\StringFileInfo\{language:04x}{page:04x}\{name}");
            let text = super::registry_recovery::until_zero(&self.value::<u16>(&place, 1)?);
            // A borrowed name is known by the space at its end, so it stays.
            (!text.trim().is_empty()).then(|| text.chars().take(200).collect())
        })
    }
}

/// The name in the signature inside a file, or in a list of signatures.
fn signer(path: &HSTRING) -> Option<String> {
    use windows::Win32::Security::Cryptography::{
        CertCloseStore, CertFindCertificateInStore, CertFreeCertificateContext, CertGetNameStringW,
        CryptMsgClose, CryptMsgGetParam, CryptQueryObject, CERT_FIND_SUBJECT_CERT, CERT_INFO,
        CERT_NAME_SIMPLE_DISPLAY_TYPE, CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED,
        CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED, CERT_QUERY_CONTENT_TYPE_FLAGS,
        CERT_QUERY_FORMAT_FLAG_BINARY, CERT_QUERY_OBJECT_FILE, CMSG_SIGNER_INFO,
        CMSG_SIGNER_INFO_PARAM, HCERTSTORE, PKCS_7_ASN_ENCODING, X509_ASN_ENCODING,
    };
    let encoding = X509_ASN_ENCODING | PKCS_7_ASN_ENCODING;
    let mut store = HCERTSTORE::default();
    let mut message = std::ptr::null_mut();
    unsafe {
        CryptQueryObject(
            CERT_QUERY_OBJECT_FILE,
            PCWSTR(path.as_ptr()).0.cast(),
            CERT_QUERY_CONTENT_TYPE_FLAGS(
                CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED.0
                    | CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED.0,
            ),
            CERT_QUERY_FORMAT_FLAG_BINARY,
            0,
            None,
            None,
            None,
            Some(&mut store),
            Some(&mut message),
            None,
        )
        .ok()?;
        let mut length = 0;
        let mut name = None;
        if CryptMsgGetParam(message, CMSG_SIGNER_INFO_PARAM, 0, None, &mut length).is_ok()
            && (size_of::<CMSG_SIGNER_INFO>()..1 << 20).contains(&(length as usize))
        {
            let mut info = vec![0u64; (length as usize).div_ceil(8)];
            let start = info.as_mut_ptr();
            if CryptMsgGetParam(
                message,
                CMSG_SIGNER_INFO_PARAM,
                0,
                Some(start.cast()),
                &mut length,
            )
            .is_ok()
            {
                let info = &*start.cast::<CMSG_SIGNER_INFO>();
                let wanted = CERT_INFO {
                    Issuer: info.Issuer,
                    SerialNumber: info.SerialNumber,
                    ..Default::default()
                };
                let certificate = CertFindCertificateInStore(
                    store,
                    encoding,
                    0,
                    CERT_FIND_SUBJECT_CERT,
                    Some((&raw const wanted).cast()),
                    None,
                );
                if !certificate.is_null() {
                    let mut text = [0u16; 256];
                    CertGetNameStringW(
                        certificate,
                        CERT_NAME_SIMPLE_DISPLAY_TYPE,
                        0,
                        None,
                        Some(&mut text),
                    );
                    let text = super::registry_recovery::until_zero(&text);
                    name = (!text.is_empty()).then_some(text);
                    let _ = CertFreeCertificateContext(Some(certificate));
                }
            }
        }
        let _ = CryptMsgClose(Some(message));
        let _ = CertCloseStore(Some(store), 0);
        name
    }
}

/// Asks Windows whether the signature of a file holds: the one inside it, or for
/// parts of Windows the one in a list. Reads the whole file, and never the
/// network.
pub(super) fn signature(path: &Path) -> Signature {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Security::WinTrust::{WINTRUST_FILE_INFO, WTD_CHOICE_FILE};
    // Shared with everybody: the program is running.
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(7)
        .open(path)
    else {
        return Signature::Unknown;
    };
    let name = HSTRING::from(path.as_os_str());
    let handle = HANDLE(file.as_raw_handle());
    let mut subject = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(name.as_ptr()),
        hFile: handle,
        ..Default::default()
    };
    match holds(WTD_CHOICE_FILE, (&raw mut subject).cast()) {
        Holds::Yes => signer(&name).map_or(Signature::Unknown, Signature::Valid),
        Holds::No => Signature::Broken,
        Holds::NoSignature => in_a_list(&name, handle),
        Holds::Unknown => Signature::Unknown,
    }
}

enum Holds {
    Yes,
    No,
    NoSignature,
    Unknown,
}

fn holds(
    choice: windows::Win32::Security::WinTrust::WINTRUST_DATA_UNION_CHOICE,
    subject: *mut core::ffi::c_void,
) -> Holds {
    use windows::Win32::Foundation::{
        CERT_E_CHAINING, CERT_E_EXPIRED, CERT_E_REVOKED, CERT_E_UNTRUSTEDROOT, TRUST_E_BAD_DIGEST,
        TRUST_E_EXPLICIT_DISTRUST, TRUST_E_NOSIGNATURE, TRUST_E_SUBJECT_FORM_UNKNOWN,
        TRUST_E_SUBJECT_NOT_TRUSTED,
    };
    use windows::Win32::Security::WinTrust::{
        WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0,
        WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE,
        WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: choice,
        // All members of the union are pointers.
        Anonymous: WINTRUST_DATA_0 {
            pFile: subject.cast::<WINTRUST_FILE_INFO>(),
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let nobody = HWND(-1isize as *mut _);
    let answer = unsafe { WinVerifyTrust(nobody, &mut action, (&raw mut data).cast()) };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe { WinVerifyTrust(nobody, &mut action, (&raw mut data).cast()) };
    let answer = windows::core::HRESULT(answer);
    if answer.is_ok() {
        Holds::Yes
    } else if answer == TRUST_E_NOSIGNATURE || answer == TRUST_E_SUBJECT_FORM_UNKNOWN {
        Holds::NoSignature
    } else if [
        TRUST_E_BAD_DIGEST,
        TRUST_E_EXPLICIT_DISTRUST,
        TRUST_E_SUBJECT_NOT_TRUSTED,
        CERT_E_UNTRUSTEDROOT,
        CERT_E_REVOKED,
        CERT_E_CHAINING,
        CERT_E_EXPIRED,
    ]
    .contains(&answer)
    {
        Holds::No
    } else {
        Holds::Unknown
    }
}

/// Most parts of Windows are signed in a list for many files.
fn in_a_list(path: &HSTRING, file: HANDLE) -> Signature {
    use windows::Win32::Security::Cryptography::Catalog::{
        CryptCATAdminAcquireContext2, CryptCATAdminCalcHashFromFileHandle2,
        CryptCATAdminEnumCatalogFromHash, CryptCATAdminReleaseCatalogContext,
        CryptCATAdminReleaseContext, CryptCATCatalogInfoFromContext, CATALOG_INFO,
    };
    use windows::Win32::Security::WinTrust::{WINTRUST_CATALOG_INFO, WTD_CHOICE_CATALOG};
    let mut admin = 0;
    let sha256 = windows::core::w!("SHA256");
    if unsafe { CryptCATAdminAcquireContext2(&mut admin, None, sha256, None, None) }.is_err() {
        return Signature::Unknown;
    }
    let result = (|| {
        let mut hash = [0u8; 64];
        let mut length = hash.len() as u32;
        let hashed = unsafe {
            CryptCATAdminCalcHashFromFileHandle2(
                admin,
                file,
                &mut length,
                Some(hash.as_mut_ptr()),
                None,
            )
        };
        if hashed.is_err() || length == 0 || length as usize > hash.len() {
            return Signature::Unknown;
        }
        let hash = &mut hash[..length as usize];
        let list = unsafe { CryptCATAdminEnumCatalogFromHash(admin, hash, None, None) };
        if list == 0 {
            return Signature::None;
        }
        let mut info = CATALOG_INFO {
            cbStruct: size_of::<CATALOG_INFO>() as u32,
            ..Default::default()
        };
        let known = unsafe { CryptCATCatalogInfoFromContext(list, &mut info, 0) };
        let answer = if known.is_err() {
            Signature::Unknown
        } else {
            let tag: String = hash.iter().map(|byte| format!("{byte:02X}")).collect();
            let tag = HSTRING::from(tag);
            let mut subject = WINTRUST_CATALOG_INFO {
                cbStruct: size_of::<WINTRUST_CATALOG_INFO>() as u32,
                pcwszCatalogFilePath: PCWSTR(info.wszCatalogFile.as_ptr()),
                pcwszMemberTag: PCWSTR(tag.as_ptr()),
                pcwszMemberFilePath: PCWSTR(path.as_ptr()),
                hMemberFile: file,
                pbCalculatedFileHash: hash.as_mut_ptr(),
                cbCalculatedFileHash: hash.len() as u32,
                hCatAdmin: admin,
                ..Default::default()
            };
            let list = super::registry_recovery::until_zero(&info.wszCatalogFile);
            match holds(WTD_CHOICE_CATALOG, (&raw mut subject).cast()) {
                Holds::Yes => {
                    signer(&HSTRING::from(list)).map_or(Signature::Unknown, Signature::Valid)
                }
                Holds::No => Signature::Broken,
                Holds::NoSignature => Signature::None,
                Holds::Unknown => Signature::Unknown,
            }
        };
        let _ = unsafe { CryptCATAdminReleaseCatalogContext(admin, list, 0) };
        answer
    })();
    let _ = unsafe { CryptCATAdminReleaseContext(admin, 0) };
    result
}

/// Whether it could be an accessibility tool, without the time a check of its
/// signature takes.
pub(super) fn may_be_a_helper(path: &Path) -> bool {
    let until = Instant::now() + std::time::Duration::from_millis(200);
    let Some(program) = identity(path, until) else {
        return false;
    };
    let signature = match &program.signer {
        Some(signer) => Signature::Valid(signer.clone()),
        None => Signature::Unknown,
    };
    program.access(&signature) != Access::No
}

impl FileIdentity {
    fn owner(&self, signature: Signature) -> Owner<'_> {
        Owner {
            file: &self.file,
            says: [&self.product, &self.description]
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect(),
            in_system_folder: in_system_folder(&self.path),
            signature,
        }
    }

    pub fn standing(&self, signature: Signature) -> Standing {
        match self.access(&signature) {
            // In doubt it stays visible, and staff do not learn its name.
            Access::Yes | Access::Perhaps => Standing::Helper,
            Access::No | Access::False => standing(&self.owner(signature)),
        }
    }

    /// Whether it helps people to see, hear, read, type or point.
    pub fn access(&self, signature: &Signature) -> Access {
        let named = Named {
            names: self.names().collect(),
            ..Named::default()
        };
        let signer = match signature {
            Signature::Valid(signer) => Signer::By(signer),
            Signature::None => Signer::Nobody,
            Signature::Broken => Signer::Broken,
            Signature::Unknown => Signer::Unknown,
        };
        let path = self.path.to_string_lossy();
        let proof = Proof {
            signer,
            path: Some(&path),
        };
        access::check(System::Windows, &named, proof)
    }

    /// Every name it has besides that of the running file.
    pub fn names(&self) -> impl Iterator<Item = &str> {
        let told = [&self.original, &self.product, &self.description];
        std::iter::once(self.file.as_str()).chain(told.into_iter().flatten().map(String::as_str))
    }

    /// It says that it is a part of Windows and lies somewhere else. Whether that is
    /// false only the signature tells.
    pub fn looks_false(&self) -> bool {
        let owner = self.owner(Signature::Unknown);
        !owner.in_system_folder && owner.claims_windows()
    }
}
