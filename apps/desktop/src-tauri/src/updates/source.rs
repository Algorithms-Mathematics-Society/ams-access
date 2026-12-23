//! Where updates come from, and every request the updater makes.
//!
//! The app asks its own server which version is current, builds the address of
//! that release itself, and reads two files from it. No address ever comes from
//! the web page. Each request has a limit on time and on size.
use super::manifest::Offer;
use super::status::{Kind, Reason};
use super::test_build::{TestBuild, TEST_BUILD};
use super::version::Release;
use serde::Deserialize;
use std::future::Future;
use std::time::Duration;
use tauri::Url;

const SERVER_ANSWER: &str = "https://api.amsaccess.com/client/version";
const RELEASES: &str =
    "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download/";
/// GitHub answers a release address with a redirect to its file store.
const FILE_STORES: [&str; 2] = [
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 5;
/// The server's answer and the list of files are a few kilobytes.
const LARGEST_ANSWER: u64 = 256 * 1024;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub connect: Duration,
    /// Without a single byte.
    pub stall: Duration,
    /// For a small answer as a whole.
    pub answer: Duration,
    /// For a package as a whole, a second attempt included.
    pub package: Duration,
}

/// A full lecture hall behind one line needs about 40 minutes for the largest
/// package, so the total is generous and the stall limit catches a dead line.
const LIMITS: Limits = Limits {
    connect: Duration::from_secs(15),
    stall: Duration::from_secs(30),
    answer: Duration::from_secs(30),
    package: Duration::from_secs(60 * 60),
};

#[derive(Clone)]
pub(crate) struct Source {
    server_answer: Url,
    /// Ends in a slash: the folder that holds one folder for each tag.
    releases: Url,
    limits: Limits,
}

impl Source {
    /// The real addresses, or those of a test build.
    pub fn of_this_build() -> Self {
        match TEST_BUILD {
            None => Self::new(SERVER_ANSWER, RELEASES, LIMITS),
            Some(TestBuild { server, .. }) => {
                assert!(
                    server.starts_with("http://127.0.0.1:"),
                    "a test build may only ask this computer"
                );
                Self::new(
                    &format!("{server}/client/version"),
                    &format!("{server}/releases/download/"),
                    LIMITS,
                )
            }
        }
    }

    pub(super) fn new(server_answer: &str, releases: &str, limits: Limits) -> Self {
        let address = |text: &str| text.parse().expect("a fixed address is valid");
        Self {
            server_answer: address(server_answer),
            releases: address(releases),
            limits,
        }
    }

    /// The version the server names as current. `None` when it names none.
    pub async fn current_release(&self) -> Result<Option<Release>, Reason> {
        #[derive(Deserialize)]
        struct Answer {
            latest: String,
        }
        // The answer of a network that wants a sign-in first is not ours.
        let body = self
            .answer(&self.server_answer)
            .await?
            .ok_or(Reason::Network)?;
        let answer: Answer = serde_json::from_slice(&body).map_err(|_| Reason::Network)?;
        match answer.latest.trim() {
            "" => Ok(None),
            named => Release::parse(named).map(Some).ok_or(Reason::NotPublished),
        }
    }

    /// What release `version` offers for `kind`.
    pub async fn offer(&self, version: Release, kind: Kind) -> Result<Offer, Reason> {
        let files = self
            .releases
            .join(&format!("v{version}/"))
            .map_err(|_| Reason::NotPublished)?;
        let list = files
            .join("latest.json")
            .map_err(|_| Reason::NotPublished)?;
        let list = self.answer(&list).await?.ok_or(Reason::NotPublished)?;
        Offer::read(&list, version, kind, &files)
    }

    /// The file of `offer`, held in memory. `progress` gets the bytes received
    /// so far. The caller still has to check the signature.
    pub async fn package(
        &self,
        offer: &Offer,
        mut progress: impl FnMut(u64),
    ) -> Result<Vec<u8>, Reason> {
        let attempts = async {
            match self.package_once(offer, &mut progress).await {
                // A line that breaks is common on a shared network. Once more,
                // from the start, and no more than that.
                Err(Reason::Network) => self.package_once(offer, &mut progress).await,
                result => result,
            }
        };
        within(self.limits.package, attempts).await
    }

    async fn package_once(
        &self,
        offer: &Offer,
        progress: impl FnMut(u64),
    ) -> Result<Vec<u8>, Reason> {
        use sha2::{Digest, Sha256};
        let response = self.get(&offer.url).await?.ok_or(Reason::NotPublished)?;
        let file = read(response, offer.size, progress).await?;
        // Shorter than announced: the line broke in a way that looked like an end.
        if (file.len() as u64) < offer.size {
            return Err(Reason::Network);
        }
        if Sha256::digest(&file).as_slice() != offer.sha256 {
            return Err(Reason::BadFile);
        }
        Ok(file)
    }

    /// A small answer, or `None` when there is nothing at that address.
    async fn answer(&self, address: &Url) -> Result<Option<Vec<u8>>, Reason> {
        within(self.limits.answer, async {
            match self.get(address).await? {
                Some(response) => read(response, LARGEST_ANSWER, |_| ()).await.map(Some),
                None => Ok(None),
            }
        })
        .await
    }

    async fn get(&self, address: &Url) -> Result<Option<reqwest::Response>, Reason> {
        let response = self
            .client()?
            .get(address.clone())
            .send()
            .await
            .map_err(reason)?;
        match response.status() {
            reqwest::StatusCode::OK => Ok(Some(response)),
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            _ => Err(Reason::Network),
        }
    }

    fn client(&self) -> Result<reqwest::Client, Reason> {
        let https = self.releases.scheme() == "https";
        crate::platform_http_client_builder()
            .https_only(https)
            .connect_timeout(self.limits.connect)
            .read_timeout(self.limits.stall)
            .user_agent("AMS-Access-Updater")
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() > MAX_REDIRECTS || !is_file_store(attempt.url()) {
                    attempt.error("redirected away from the release files")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|_| Reason::Network)
    }
}

fn is_file_store(address: &Url) -> bool {
    address.scheme() == "https"
        && address.port().is_none()
        && address
            .host_str()
            .is_some_and(|host| FILE_STORES.contains(&host))
}

async fn within<T>(
    limit: Duration,
    work: impl Future<Output = Result<T, Reason>>,
) -> Result<T, Reason> {
    tokio::time::timeout(limit, work)
        .await
        .unwrap_or(Err(Reason::Timeout))
}

/// The body, refused as soon as it is known to be longer than `limit`.
async fn read(
    mut response: reqwest::Response,
    limit: u64,
    mut progress: impl FnMut(u64),
) -> Result<Vec<u8>, Reason> {
    let announced = response.content_length().unwrap_or(0);
    if announced > limit {
        return Err(Reason::BadFile);
    }
    let mut body = Vec::with_capacity(announced as usize);
    while let Some(chunk) = response.chunk().await.map_err(reason)? {
        if (body.len() + chunk.len()) as u64 > limit {
            return Err(Reason::BadFile);
        }
        body.extend_from_slice(&chunk);
        progress(body.len() as u64);
    }
    Ok(body)
}

fn reason(error: reqwest::Error) -> Reason {
    if error.is_timeout() {
        Reason::Timeout
    } else if error.is_redirect() {
        Reason::BadFile
    } else {
        Reason::Network
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{Reply, Server, TEST_LIMITS};
    use super::*;
    use std::net::TcpListener;
    use std::time::Instant;

    const VERSION: &str = "6.1.0";

    fn release() -> Release {
        Release::parse(VERSION).unwrap()
    }

    fn run<T>(work: impl Future<Output = T>) -> T {
        tauri::async_runtime::block_on(work)
    }

    #[test]
    fn the_real_addresses_are_ours_and_https() {
        let source = Source::new(SERVER_ANSWER, RELEASES, LIMITS);
        assert_eq!(
            source.server_answer.as_str(),
            "https://api.amsaccess.com/client/version"
        );
        assert_eq!(
            source.releases.join("v6.1.0/").unwrap().as_str(),
            "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download/v6.1.0/"
        );
        #[cfg(not(feature = "updater-test-server"))]
        assert_eq!(Source::of_this_build().releases, source.releases);
    }

    #[test]
    fn a_redirect_may_only_lead_to_the_file_store() {
        let allowed = |address: &str| is_file_store(&address.parse().unwrap());
        assert!(allowed(
            "https://release-assets.githubusercontent.com/x/y?sig=z"
        ));
        assert!(allowed("https://objects.githubusercontent.com/x"));
        for address in [
            "http://release-assets.githubusercontent.com/x",
            "https://release-assets.githubusercontent.com:8443/x",
            "https://release-assets.githubusercontent.com.example.com/x",
            "https://raw.githubusercontent.com/x",
            "https://example.com/release-assets.githubusercontent.com",
        ] {
            assert!(!allowed(address), "{address}");
        }
    }

    #[test]
    fn the_server_names_one_strict_version_or_none() {
        let answer = |body: &str| {
            let server = Server::start();
            server.put("/client/version", Reply::body(body));
            run(server.source().current_release())
        };
        assert_eq!(
            answer(r#"{"minimum":"6.0.0","latest":" 6.1.0 ","download_url":"x"}"#),
            Ok(Some(release()))
        );
        assert_eq!(answer(r#"{"latest":""}"#), Ok(None));
        for latest in ["6.1", "v6.1.0", "6.1.0/../../x", "latest"] {
            assert_eq!(
                answer(&format!(r#"{{"latest":"{latest}"}}"#)),
                Err(Reason::NotPublished),
                "{latest}"
            );
        }
        for body in ["<html>Please sign in</html>", "{}", r#"{"latest":7}"#, ""] {
            assert_eq!(answer(body), Err(Reason::Network), "{body}");
        }
    }

    #[test]
    fn a_missing_or_unreadable_release_list_is_not_an_update() {
        let server = Server::start();
        let offer = || run(server.source().offer(release(), Kind::AppImage));
        assert_eq!(offer().unwrap_err(), Reason::NotPublished);
        server.put_list(VERSION, "<!DOCTYPE html><html></html>");
        assert_eq!(offer().unwrap_err(), Reason::NotPublished);
        server.put_list(VERSION, Reply::status(503));
        assert_eq!(offer().unwrap_err(), Reason::Network);
        server.put_list(VERSION, Reply::redirect("http://127.0.0.1:9/elsewhere"));
        assert_eq!(offer().unwrap_err(), Reason::BadFile);
    }

    #[test]
    fn endless_and_silent_answers_end() {
        let server = Server::start();
        server.put("/client/version", Reply::Endless);
        assert_eq!(run(server.source().current_release()), Err(Reason::BadFile));
        server.put("/client/version", Reply::Silent);
        let started = Instant::now();
        assert_eq!(run(server.source().current_release()), Err(Reason::Timeout));
        assert!(started.elapsed() < TEST_LIMITS.answer + Duration::from_secs(5));
    }

    #[test]
    fn a_whole_package_arrives_with_its_progress() {
        let server = Server::start();
        let file = vec![7u8; 300_000];
        let offer = server.put_package(VERSION, &file);
        let mut seen = Vec::new();
        let received = run(server.source().package(&offer, |bytes| seen.push(bytes))).unwrap();
        assert_eq!(received, file);
        assert!(seen.is_sorted());
        assert_eq!(seen.last(), Some(&300_000));
    }

    #[test]
    fn a_changed_or_longer_package_is_refused() {
        let server = Server::start();
        let file = vec![7u8; 300_000];
        let offer = server.put_package(VERSION, &file);
        let path = offer.url.path().to_owned();
        let package = |reply: Reply| {
            server.put(&path, reply);
            run(server.source().package(&offer, |_| ()))
        };
        let mut changed = file.clone();
        changed[1000] ^= 1;
        assert_eq!(package(Reply::body(changed)), Err(Reason::BadFile));
        let longer = [file.as_slice(), b"!"].concat();
        assert_eq!(package(Reply::body(longer)), Err(Reason::BadFile));
        // Without a length in front, so only counting can stop it.
        assert_eq!(package(Reply::Endless), Err(Reason::BadFile));
        assert_eq!(package(Reply::status(404)), Err(Reason::NotPublished));
    }

    #[test]
    fn a_cut_download_is_tried_once_more_and_then_given_up() {
        let server = Server::start();
        let file = vec![7u8; 300_000];
        let offer = server.put_package(VERSION, &file);
        let path = offer.url.path().to_owned();
        server.put(&path, Reply::cut(&file, 100_000));
        assert_eq!(
            run(server.source().package(&offer, |_| ())),
            Err(Reason::Network)
        );
        assert_eq!(server.requests(&path), 2);

        server.put_first(&path, Reply::cut(&file, 100_000));
        server.put(&path, Reply::body(file.clone()));
        assert_eq!(run(server.source().package(&offer, |_| ())), Ok(file));
        assert_eq!(server.requests(&path), 4);
    }

    #[test]
    fn a_stalled_and_a_crawling_download_both_time_out() {
        let server = Server::start();
        let file = vec![7u8; 300_000];
        let offer = server.put_package(VERSION, &file);
        let path = offer.url.path().to_owned();
        for reply in [Reply::stall(&file, 1000), Reply::Crawl(file.clone())] {
            server.put(&path, reply);
            let started = Instant::now();
            assert_eq!(
                run(server.source().package(&offer, |_| ())),
                Err(Reason::Timeout)
            );
            assert!(started.elapsed() < TEST_LIMITS.package + Duration::from_secs(5));
        }
    }

    #[test]
    fn a_server_that_hangs_up_is_a_network_error() {
        // Not a closed port: some Windows computers never answer on one, and
        // that is rightly a timeout.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/", listener.local_addr().unwrap());
        std::thread::spawn(move || listener.incoming().for_each(drop));
        let source = Source::new(&format!("{address}client/version"), &address, TEST_LIMITS);
        assert_eq!(run(source.current_release()), Err(Reason::Network));
    }
}
