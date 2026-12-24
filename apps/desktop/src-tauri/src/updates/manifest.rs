//! Reads `latest.json`, the list of update files of one release.
//!
//! The list is not signed. Nothing in it is trusted to be true: it can only
//! name a file of the release we asked for, and whether that file is installed
//! is decided by its signature. Sizes, hashes and the minimum system give an
//! early and clear answer, no protection.
use super::status::{Kind, Reason};
use super::version::Release;
use serde::Deserialize;
use std::collections::BTreeMap;
use tauri::Url;

/// More than four times the largest package so far. A constant of the app, so
/// no list can ask for more memory than this.
const LARGEST_APP_IMAGE: u64 = 400 * 1024 * 1024;
const LARGEST_OTHER: u64 = 150 * 1024 * 1024;

impl Kind {
    /// The name of this package in the list, for the processor we run on.
    pub(super) fn key(self) -> String {
        let (system, kind) = match self {
            Self::Nsis => ("windows", "nsis"),
            Self::Msi => ("windows", "msi"),
            Self::App => ("darwin", "app"),
            Self::AppImage => ("linux", "appimage"),
        };
        format!("{system}-{}-{kind}", std::env::consts::ARCH)
    }

    /// Whether this package is one for the system we run on.
    pub fn belongs_here(self) -> bool {
        match self {
            Self::Nsis | Self::Msi => cfg!(windows),
            Self::App => cfg!(target_os = "macos"),
            Self::AppImage => cfg!(target_os = "linux"),
        }
    }

    fn largest(self) -> u64 {
        match self {
            Self::AppImage => LARGEST_APP_IMAGE,
            Self::Nsis | Self::Msi | Self::App => LARGEST_OTHER,
        }
    }

    /// Whether `file` starts like a package of this kind. The signature says
    /// that the file is ours, not that it is the right one of ours.
    pub fn fits(self, file: &[u8]) -> bool {
        match self {
            Self::Nsis => file.starts_with(b"MZ"),
            Self::Msi => file.starts_with(&[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
            Self::App => file.starts_with(&[0x1f, 0x8b]),
            Self::AppImage => file.starts_with(b"\x7fELF") && file.get(8..11) == Some(b"AI\x02"),
        }
    }
}

/// Keys without a package kind would also match builds that must never replace
/// themselves. A list with one of them is refused as a whole. Kinds we do not
/// know are passed over, so a later release may add some.
fn names_a_kind(key: &str) -> bool {
    key.split('-').filter(|part| !part.is_empty()).count() == 3
}

#[derive(Deserialize)]
struct List {
    version: String,
    platforms: BTreeMap<String, serde_json::Value>,
}

#[derive(Deserialize)]
struct Entry {
    url: String,
    signature: String,
    size: u64,
    sha256: String,
    minimum_system: MinimumSystem,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub(crate) struct MinimumSystem {
    pub kind: String,
    pub version: String,
}

/// One update, for the package this copy was installed from.
#[derive(Clone, Debug)]
pub(crate) struct Offer {
    pub version: Release,
    pub kind: Kind,
    pub url: Url,
    pub signature: String,
    pub size: u64,
    pub sha256: [u8; 32],
    pub minimum_system: MinimumSystem,
}

impl Offer {
    /// The entry for `kind` in the list of release `version`. `files` is the
    /// folder all files of that release must be in.
    pub fn read(list: &[u8], version: Release, kind: Kind, files: &Url) -> Result<Self, Reason> {
        let list: List = serde_json::from_slice(list).map_err(|_| Reason::NotPublished)?;
        if Release::parse(&list.version) != Some(version) {
            return Err(Reason::NotPublished);
        }
        if !list.platforms.keys().all(|key| names_a_kind(key)) {
            return Err(Reason::BadFile);
        }
        let entry = list
            .platforms
            .get(&kind.key())
            .ok_or(Reason::NotPublished)?;
        let entry = Entry::deserialize(entry).map_err(|_| Reason::BadFile)?;
        let mut sha256 = [0; 32];
        hex::decode_to_slice(&entry.sha256, &mut sha256).map_err(|_| Reason::BadFile)?;
        if entry.size == 0 || entry.size > kind.largest() {
            return Err(Reason::BadFile);
        }
        Ok(Self {
            version,
            kind,
            url: file_in(files, &entry.url).ok_or(Reason::BadFile)?,
            signature: entry.signature,
            size: entry.size,
            sha256,
            minimum_system: entry.minimum_system,
        })
    }
}

/// `address` when it is a plain file name directly in the folder `files`.
/// Compared as text before anything reads it as an address, so there is no
/// other spelling of a different host or folder that could pass.
fn file_in(files: &Url, address: &str) -> Option<Url> {
    let name = address.strip_prefix(files.as_str())?;
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"._-".contains(&byte);
    if name.is_empty() || name.starts_with('.') || !name.bytes().all(plain) {
        return None;
    }
    files.join(name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const FILES: &str =
        "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download/v6.1.0/";

    fn entry(name: &str) -> Value {
        json!({
            "url": format!("{FILES}{name}"),
            "signature": "c2lnbmF0dXJl",
            "size": 1000,
            "sha256": "ab".repeat(32),
            "minimum_system": { "kind": "glibc", "version": "2.35" },
        })
    }

    fn list() -> Value {
        json!({
            "version": "6.1.0",
            "platforms": {
                Kind::Nsis.key(): entry("AMS.Access_6.1.0_x64-setup.exe"),
                Kind::Msi.key(): entry("AMS.Access_6.1.0_x64_en-US.msi"),
                Kind::App.key(): entry("AMS.Access_6.1.0_aarch64.app.tar.gz"),
                Kind::AppImage.key(): entry("AMS.Access_6.1.0_amd64.AppImage"),
            }
        })
    }

    fn read(list: &Value) -> Result<Offer, Reason> {
        Offer::read(
            list.to_string().as_bytes(),
            Release::new(6, 1, 0),
            Kind::AppImage,
            &FILES.parse().unwrap(),
        )
    }

    /// The good list with one field of our entry replaced.
    fn read_with(field: &str, value: Value) -> Result<Offer, Reason> {
        let mut list = list();
        list["platforms"][Kind::AppImage.key()][field] = value;
        read(&list)
    }

    #[test]
    fn a_good_list_gives_the_entry_for_our_package() {
        let offer = read(&list()).unwrap();
        assert_eq!(
            offer.url.as_str(),
            format!("{FILES}AMS.Access_6.1.0_amd64.AppImage")
        );
        assert_eq!((offer.size, offer.sha256), (1000, [0xab; 32]));
        assert_eq!(offer.minimum_system.kind, "glibc");
    }

    #[test]
    fn the_keys_are_those_the_release_writes() {
        let arch = std::env::consts::ARCH;
        assert_eq!(Kind::Nsis.key(), format!("windows-{arch}-nsis"));
        assert_eq!(Kind::Msi.key(), format!("windows-{arch}-msi"));
        assert_eq!(Kind::App.key(), format!("darwin-{arch}-app"));
        assert_eq!(Kind::AppImage.key(), format!("linux-{arch}-appimage"));
    }

    #[test]
    fn an_address_outside_the_release_is_refused() {
        let name = "AMS.Access_6.1.0_amd64.AppImage";
        let repository = "Algorithms-Mathematics-Society/ams-access/releases/download";
        for address in [
            // http
            format!("http://github.com/{repository}/v6.1.0/{name}"),
            // another host, also one that only looks like ours
            format!("https://example.com/{repository}/v6.1.0/{name}"),
            format!("https://github.com.example.com/{repository}/v6.1.0/{name}"),
            format!("https://github.com@example.com/{repository}/v6.1.0/{name}"),
            format!("https://github.com:444/{repository}/v6.1.0/{name}"),
            // another repository or tag
            format!("https://github.com/other/ams-access/releases/download/v6.1.0/{name}"),
            format!("https://github.com/{repository}/v6.0.0/{name}"),
            format!("https://github.com/{repository}/latest/{name}"),
            // out of the folder again, or no file at all
            format!("{FILES}../v6.0.0/{name}"),
            format!("{FILES}%2e%2e/v6.0.0/{name}"),
            format!("{FILES}..\\v6.0.0\\{name}"),
            format!("{FILES}folder/{name}"),
            format!("{FILES}{name}?x=1"),
            format!("{FILES}{name}#x"),
            format!("{FILES}.."),
            FILES.to_owned(),
            String::new(),
        ] {
            assert_eq!(
                read_with("url", json!(address)).unwrap_err(),
                Reason::BadFile,
                "{address}"
            );
        }
    }

    #[test]
    fn a_key_without_a_package_kind_is_never_accepted() {
        // As the only key, and beside the right ones.
        let generic = format!("linux-{}", std::env::consts::ARCH);
        for mut list in [json!({ "version": "6.1.0", "platforms": {} }), list()] {
            list["platforms"][&generic] = entry("AMS.Access_6.1.0_amd64.AppImage");
            assert_eq!(read(&list).unwrap_err(), Reason::BadFile);
        }
        // The other form Tauri knows, with one file for everybody.
        let mut single = entry("AMS.Access_6.1.0_amd64.AppImage");
        single["version"] = json!("6.1.0");
        assert_eq!(read(&single).unwrap_err(), Reason::NotPublished);
    }

    #[test]
    fn a_kind_we_do_not_know_is_passed_over() {
        let mut list = list();
        list["platforms"]["linux-x86_64-deb"] = json!("something new");
        assert!(read(&list).is_ok());
    }

    #[test]
    fn a_list_of_another_version_or_without_our_package_is_not_an_update() {
        for version in ["6.0.0", "6.1.1", "v6.1.0", "6.1", ""] {
            let mut list = list();
            list["version"] = json!(version);
            assert_eq!(
                read(&list).unwrap_err(),
                Reason::NotPublished,
                "{version:?}"
            );
        }
        let mut list = list();
        list["platforms"]
            .as_object_mut()
            .unwrap()
            .remove(&Kind::AppImage.key());
        assert_eq!(read(&list).unwrap_err(), Reason::NotPublished);
    }

    #[test]
    fn what_is_not_a_list_is_not_an_update() {
        for body in ["<!DOCTYPE html><html></html>", "", "[]", "{}", "null"] {
            let result = Offer::read(
                body.as_bytes(),
                Release::new(6, 1, 0),
                Kind::AppImage,
                &FILES.parse().unwrap(),
            );
            assert_eq!(result.unwrap_err(), Reason::NotPublished, "{body:?}");
        }
    }

    #[test]
    fn a_missing_or_impossible_field_is_refused() {
        for field in ["url", "signature", "size", "sha256", "minimum_system"] {
            let mut list = list();
            list["platforms"][Kind::AppImage.key()]
                .as_object_mut()
                .unwrap()
                .remove(field);
            assert_eq!(read(&list).unwrap_err(), Reason::BadFile, "{field}");
        }
        for (field, value) in [
            ("size", json!(0)),
            ("size", json!(-1)),
            ("size", json!("1000")),
            ("size", json!(LARGEST_APP_IMAGE + 1)),
            ("sha256", json!("ab")),
            ("sha256", json!("zz".repeat(32))),
            ("minimum_system", json!({ "kind": "glibc" })),
        ] {
            assert_eq!(
                read_with(field, value.clone()).unwrap_err(),
                Reason::BadFile,
                "{field} {value}"
            );
        }
        assert!(read_with("size", json!(LARGEST_APP_IMAGE)).is_ok());
    }

    #[test]
    fn a_file_is_recognised_by_how_it_starts() {
        let elf = |mark: &[u8]| [b"\x7fELF\x02\x01\x01\0".as_slice(), mark, b"\0\0"].concat();
        assert!(Kind::AppImage.fits(&elf(b"AI\x02")));
        assert!(!Kind::AppImage.fits(&elf(b"\0\0\0")));
        assert!(!Kind::AppImage.fits(b"\x7fELF"));
        assert!(Kind::Nsis.fits(b"MZ\x90"));
        assert!(!Kind::Msi.fits(b"MZ\x90"));
        assert!(!Kind::Nsis.fits(&[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
        assert!(Kind::App.fits(&[0x1f, 0x8b, 8]));
        for kind in [Kind::Nsis, Kind::Msi, Kind::App, Kind::AppImage] {
            assert!(!kind.fits(b""));
        }
    }
}
