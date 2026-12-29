//! The one server that gets a candidate's token, code and events.
//!
//! The page tells the app where the exam server is. A command that sends
//! something of the candidate there asks this module first, so that a mistake
//! in the page can never send it anywhere else.
const HOST: &str = "api.amsaccess.com";

/// `address` as the exam server's own, or `None` for every other one.
pub(crate) fn origin(address: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(address.trim()).ok()?;
    let ours = url.scheme() == "https" && url.host_str() == Some(HOST) && url.port().is_none();
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    (plain && (ours || for_development(&url))).then_some(url)
}

/// A server on this computer, and the names of tests, which lead nowhere.
#[cfg(debug_assertions)]
fn for_development(url: &reqwest::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|host| {
            matches!(host, "localhost" | "127.0.0.1") || host.ends_with(".invalid")
        })
}

#[cfg(not(debug_assertions))]
fn for_development(_: &reqwest::Url) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exam_server_is_the_exam_server() {
        for ours in ["https://api.amsaccess.com", " https://api.amsaccess.com/ "] {
            assert!(origin(ours).is_some(), "{ours}");
        }
        for other in [
            "",
            "api.amsaccess.com",
            "http://api.amsaccess.com",
            "https://api.amsaccess.com:8443",
            "https://api.amsaccess.com.example.org",
            "https://example.org/api.amsaccess.com",
            "https://api.amsaccess.com@example.org",
            "https://user@api.amsaccess.com",
            "https://api.amsaccess.com/other",
            "https://api.amsaccess.com?x=1",
            "https://api.amsaccess.com#x",
            "https://amsaccess.com",
            "file:///etc/passwd",
        ] {
            assert!(origin(other).is_none(), "{other}");
        }
    }

    /// A new command that sends the token has to ask this module as well, in
    /// whatever file it stands.
    #[test]
    fn every_token_is_sent_by_a_place_that_asks_first() {
        let mut found = 0;
        for file in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/src")).unwrap() {
            let path = file.unwrap().path();
            if path.ends_with("exam_server.rs") || path.extension().is_none_or(|end| end != "rs") {
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            // By hand it would not be found below.
            assert!(!source.contains("AUTHORIZATION"), "{path:?}");
            assert!(!source.contains("\"Authorization\""), "{path:?}");
            for (at, _) in source.match_indices(".bearer_auth(") {
                let function = source[..at]
                    .rfind("\nasync fn ")
                    .max(source[..at].rfind("\nfn "));
                let body = &source[function.unwrap()..at];
                let name = body.trim_start().lines().next().unwrap();
                assert!(body.contains("exam_server::origin("), "{path:?}: {name}");
                found += 1;
            }
        }
        assert!(found >= 2, "the search finds the places there are");
    }
}
