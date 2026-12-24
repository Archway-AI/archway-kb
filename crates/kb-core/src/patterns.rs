//! Regex sources copied from `packages/kb-contract/src/patterns.ts`. The Rust
//! `regex` crate runs in linear time, so no input can trigger backtracking.

use regex::Regex;
use std::sync::LazyLock;

pub const UUIDV7_RE: &str = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
pub const KB_PATH_RE: &str = "^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$";
pub const SCOPE_RE: &str =
    "^(company|team:[a-z0-9][a-z0-9-]{0,62}|personal:[a-z0-9][a-z0-9-]{0,62})$";
pub const DOC_TYPE_RE: &str = "^[a-z][a-z0-9_-]{0,63}$";
pub const POD_SLUG_RE: &str = "^[a-z][a-z0-9]*(-[a-z0-9]+)*$";
/// Captures: 1 pod slug, 3 lane, 4 path.
pub const POD_URI_RE: &str = "^pod://([a-z][a-z0-9]*(-[a-z0-9]+)*)/(law|evidence)/([a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*)$";

pub const POD_SLUG_MAX: usize = 64;
pub const KB_PATH_MAX: usize = 512;
pub const POD_URI_MAX: usize = 600;

const L: &str = "(^|[^A-Za-z0-9_])";

fn re(src: &str) -> Regex {
    Regex::new(src).expect("contract regex compiles")
}

pub static UUIDV7: LazyLock<Regex> = LazyLock::new(|| re(UUIDV7_RE));
pub static POD_SLUG: LazyLock<Regex> = LazyLock::new(|| re(POD_SLUG_RE));
/// A pod slug: [`POD_SLUG_RE`] and at most [`POD_SLUG_MAX`] bytes.
pub fn is_pod_slug(s: &str) -> bool {
    s.len() <= POD_SLUG_MAX && POD_SLUG.is_match(s)
}
pub static KB_PATH: LazyLock<Regex> = LazyLock::new(|| re(KB_PATH_RE));
pub static POD_URI: LazyLock<Regex> = LazyLock::new(|| re(POD_URI_RE));
pub static SCOPE: LazyLock<Regex> = LazyLock::new(|| re(SCOPE_RE));
pub static DOC_TYPE: LazyLock<Regex> = LazyLock::new(|| re(DOC_TYPE_RE));

/// Ordered: the first match names the violation. Kinds are reported, values never are.
pub static RAW_SECRETS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        (
            "private_key",
            "-----BEGIN ([A-Z]+ )*PRIVATE KEY-----".to_string(),
        ),
        (
            "github_token",
            format!("{L}(gh[pousr]_[A-Za-z0-9]{{36}}|github_pat_[A-Za-z0-9_]{{60,}})"),
        ),
        ("aws_access_key", format!("{L}(AKIA|ASIA)[A-Z0-9]{{16}}")),
        ("slack_token", format!("{L}xox[abprs]-[A-Za-z0-9-]{{10,}}")),
        ("stripe_key", format!("{L}[rs]k_live_[A-Za-z0-9]{{16,}}")),
        ("api_key", format!("{L}sk-[A-Za-z0-9_-]{{20,}}")),
        (
            "jwt",
            format!("{L}eyJ[A-Za-z0-9_-]{{10,}}[.]eyJ[A-Za-z0-9_-]{{10,}}[.][A-Za-z0-9_-]{{10,}}"),
        ),
        (
            "url_credentials",
            "[a-z][a-z0-9+.-]*://[^/:@ \\t\\r\\n]+:[^/@ \\t\\r\\n]+@".to_string(),
        ),
    ]
    .into_iter()
    .map(|(k, s)| (k, re(&s)))
    .collect()
});

/// Home-directory paths leak a person's machine layout and usually their name.
pub static PERSONAL_PATHS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        "(^|[^A-Za-z0-9_.-])/Users/[^/ \\t\\r\\n]+",
        "(^|[^A-Za-z0-9_.-])/home/[^/ \\t\\r\\n]+",
        "[A-Za-z]:\\\\Users\\\\",
        "(^|[ \\t\\r\\n])~/",
    ]
    .into_iter()
    .map(re)
    .collect()
});

/// JavaScript `RegExp.test` without the `m` flag: `^` anchors at the start of the text only.
pub fn find_raw_secret(text: &str) -> Option<&'static str> {
    RAW_SECRETS
        .iter()
        .find(|(_, r)| r.is_match(text))
        .map(|(k, _)| *k)
}

pub fn find_personal_path(text: &str) -> bool {
    PERSONAL_PATHS.iter().any(|r| r.is_match(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_named_by_kind() {
        let fake_aws = format!("key {}{}", "AKIA", "ABCDEFGHIJKLMNOP");
        assert_eq!(find_raw_secret(&fake_aws), Some("aws_access_key"));
        assert_eq!(
            find_raw_secret("postgres://user:pw@host/db"),
            Some("url_credentials")
        );
        assert_eq!(
            find_raw_secret(&format!("x{}", "-----BEGIN RSA PRIVATE KEY-----")),
            Some("private_key")
        );
        assert_eq!(find_raw_secret("an ordinary sentence about skis"), None);
    }

    #[test]
    fn personal_paths() {
        assert!(find_personal_path("see /Users/someone/notes"));
        assert!(find_personal_path("cd ~/x"));
        assert!(!find_personal_path("pod://archway/law/users/a.md"));
    }

    #[test]
    fn linear_time_on_pathological_input() {
        let evil = format!("{}!", "a".repeat(200_000));
        let t = std::time::Instant::now();
        assert!(find_raw_secret(&evil).is_none());
        assert!(t.elapsed().as_millis() < 500);
    }
}
