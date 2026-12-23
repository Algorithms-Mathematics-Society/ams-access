//! What the tests of the updater share: a small server on this computer, which
//! can answer well and in all the ways a bad line or a bad server does, and a
//! signer with a key that exists only while a test runs.
use super::manifest::{MinimumSystem, Offer};
use super::source::{Limits, Source};
use super::status::Kind;
use super::version::Release;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// Short, but long enough for a computer that is busy with other tests.
pub(super) const TEST_LIMITS: Limits = Limits {
    connect: Duration::from_secs(5),
    stall: Duration::from_secs(2),
    answer: Duration::from_secs(3),
    package: Duration::from_secs(5),
};

pub(super) const PACKAGE_NAME: &str = "AMS.Access_amd64.AppImage";

#[derive(Clone)]
pub(super) enum Reply {
    Answer {
        status: u16,
        location: Option<String>,
        body: Vec<u8>,
    },
    /// Announces all of `body`, sends `sent` bytes, then closes the line or
    /// leaves it open and silent.
    Part {
        body: Vec<u8>,
        sent: usize,
        close: bool,
    },
    /// Never stops sending, and never says how much there is.
    Endless,
    /// Accepts the request and says nothing.
    Silent,
    /// One byte now and then: never silent for long, never done in time.
    Crawl(Vec<u8>),
}

impl Reply {
    pub fn body(body: impl Into<Vec<u8>>) -> Self {
        Self::Answer {
            status: 200,
            location: None,
            body: body.into(),
        }
    }
    pub fn status(status: u16) -> Self {
        Self::Answer {
            status,
            location: None,
            body: Vec::new(),
        }
    }
    pub fn redirect(to: &str) -> Self {
        Self::Answer {
            status: 302,
            location: Some(to.into()),
            body: Vec::new(),
        }
    }
    pub fn cut(body: &[u8], sent: usize) -> Self {
        Self::Part {
            body: body.into(),
            sent,
            close: true,
        }
    }
    pub fn stall(body: &[u8], sent: usize) -> Self {
        Self::Part {
            body: body.into(),
            sent,
            close: false,
        }
    }

    fn send(self, mut line: TcpStream) -> std::io::Result<()> {
        let head = |length: usize| format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n");
        let hold = || std::thread::sleep(2 * TEST_LIMITS.package);
        match self {
            Self::Answer {
                status,
                location,
                body,
            } => {
                let location = location.map_or(String::new(), |to| format!("Location: {to}\r\n"));
                write!(
                    line,
                    "HTTP/1.1 {status} X\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )?;
                line.write_all(&body)
            }
            Self::Part { body, sent, close } => {
                line.write_all(head(body.len()).as_bytes())?;
                line.write_all(&body[..sent])?;
                if !close {
                    hold();
                }
                Ok(())
            }
            Self::Endless => {
                line.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")?;
                loop {
                    line.write_all(&[0; 65536])?;
                }
            }
            Self::Silent => {
                hold();
                Ok(())
            }
            Self::Crawl(body) => {
                line.write_all(head(body.len()).as_bytes())?;
                for byte in body {
                    line.write_all(&[byte])?;
                    std::thread::sleep(Duration::from_millis(100));
                }
                Ok(())
            }
        }
    }
}

#[derive(Default)]
struct Site {
    replies: HashMap<String, Reply>,
    /// Sent once, before the reply above.
    first: HashMap<String, Reply>,
    requests: HashMap<String, usize>,
}

pub(super) struct Server {
    address: SocketAddr,
    site: Arc<Mutex<Site>>,
}

impl Server {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let site = Arc::<Mutex<Site>>::default();
        let served = Arc::clone(&site);
        std::thread::spawn(move || {
            for line in listener.incoming().flatten() {
                let site = Arc::clone(&served);
                std::thread::spawn(move || {
                    let _ = serve(line, &site);
                });
            }
        });
        Self { address, site }
    }

    fn site(&self) -> MutexGuard<'_, Site> {
        self.site.lock().unwrap()
    }

    pub fn source(&self) -> Source {
        let origin = format!("http://{}", self.address);
        Source::new(
            &format!("{origin}/client/version"),
            &format!("{origin}/releases/download/"),
            TEST_LIMITS,
        )
    }

    /// The address of a file of release `version`.
    pub fn file(&self, version: &str, name: &str) -> String {
        format!(
            "http://{}/releases/download/v{version}/{name}",
            self.address
        )
    }

    pub fn put(&self, path: &str, reply: Reply) {
        self.site().replies.insert(path.into(), reply);
    }

    pub fn put_first(&self, path: &str, reply: Reply) {
        self.site().first.insert(path.into(), reply);
    }

    pub fn put_list(&self, version: &str, reply: impl Into<Reply>) {
        self.put(
            &format!("/releases/download/v{version}/latest.json"),
            reply.into(),
        );
    }

    pub fn put_package(&self, version: &str, file: &[u8]) -> Offer {
        let url = self.file(version, PACKAGE_NAME);
        self.put(
            &format!("/releases/download/v{version}/{PACKAGE_NAME}"),
            Reply::body(file),
        );
        Offer {
            version: Release::parse(version).unwrap(),
            kind: Kind::AppImage,
            url: url.parse().unwrap(),
            signature: String::new(),
            size: file.len() as u64,
            sha256: Sha256::digest(file).into(),
            minimum_system: MinimumSystem {
                kind: "glibc".into(),
                version: "2.17".into(),
            },
        }
    }

    /// A release with `file`: the server's answer, the list and the file.
    pub fn offer(&self, version: &str, file: &[u8]) {
        let list = self.list(version, file, "");
        self.put_list(version, Reply::body(list.to_string()));
    }

    /// The same, but the list is only returned.
    pub fn list(&self, version: &str, file: &[u8], signature: &str) -> serde_json::Value {
        let offer = self.put_package(version, file);
        self.put(
            "/client/version",
            Reply::body(format!(r#"{{"latest":"{version}"}}"#)),
        );
        serde_json::json!({
            "version": version,
            "platforms": {
                (offer.kind.key()): {
                    "url": offer.url,
                    "signature": signature,
                    "size": offer.size,
                    "sha256": hex::encode(offer.sha256),
                    "minimum_system": { "kind": "glibc", "version": "2.17" },
                }
            }
        })
    }

    pub fn requests(&self, path: &str) -> usize {
        self.site().requests.get(path).copied().unwrap_or(0)
    }
}

impl From<&str> for Reply {
    fn from(body: &str) -> Self {
        Self::body(body)
    }
}

fn serve(line: TcpStream, site: &Mutex<Site>) -> std::io::Result<()> {
    let mut lines = BufReader::new(line.try_clone()?).lines();
    let request = lines.next().transpose()?.unwrap_or_default();
    // The rest of the request, so that closing the line does not reset it.
    while lines
        .next()
        .transpose()?
        .is_some_and(|line| !line.is_empty())
    {}
    let path = request.split(' ').nth(1).unwrap_or_default().to_owned();
    let reply = {
        let mut site = site.lock().unwrap();
        *site.requests.entry(path.clone()).or_default() += 1;
        let first = site.first.remove(&path);
        first.or_else(|| site.replies.get(&path).cloned())
    };
    reply.unwrap_or(Reply::status(404)).send(line)
}

/// Signs like `tauri signer sign`, with a key made for this one test.
pub(super) struct Signer(Ed25519KeyPair);

impl Signer {
    const KEY_ID: [u8; 8] = *b"for test";

    pub fn new() -> Self {
        let random = ring::rand::SystemRandom::new();
        let key = Ed25519KeyPair::generate_pkcs8(&random).unwrap();
        Self(Ed25519KeyPair::from_pkcs8(key.as_ref()).unwrap())
    }

    /// In the form of `plugins.updater.pubkey`.
    pub fn public_key(&self) -> String {
        let key = [b"Ed", &Self::KEY_ID[..], self.0.public_key().as_ref()].concat();
        STANDARD.encode(format!(
            "untrusted comment: key of a test\n{}\n",
            STANDARD.encode(key)
        ))
    }

    /// `version` is the one the signature is bound to, if any.
    pub fn sign(&self, file: &[u8], version: Option<&str>) -> String {
        let version = version.map_or(String::new(), |version| format!("\tversion:{version}"));
        let comment = format!("timestamp:1700000000\tfile:{PACKAGE_NAME}{version}");
        let signature = self.0.sign(file);
        let bound = [signature.as_ref(), comment.as_bytes()].concat();
        STANDARD.encode(format!(
            "untrusted comment: signature of a test\n{}\ntrusted comment: {comment}\n{}\n",
            STANDARD.encode([b"Ed", &Self::KEY_ID[..], signature.as_ref()].concat()),
            STANDARD.encode(self.0.sign(&bound)),
        ))
    }
}
