//! A hub vault with three independent git repositories attached as pods:
//! `archway`, `client-northstar`, and `client-globex` (pod under `kb/`, read-only).
//! Shared by every crate's tests via `#[path]`; std and tempfile only.
#![allow(dead_code)]

use std::path::{Path, PathBuf};

pub struct Hub {
    _dir: tempfile::TempDir,
    pub hub: PathBuf,
    pub archway: PathBuf,
    pub northstar: PathBuf,
    /// The repository; the pod itself is `globex_repo/kb`.
    pub globex_repo: PathBuf,
}

pub fn write(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

pub fn read(root: &Path, rel: &str) -> String {
    std::fs::read_to_string(root.join(rel)).unwrap()
}

pub fn doc(title: &str, body: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: policy\nauthority: ops\nlifecycle: active\n---\n# {title}\n{body}\n"
    )
}

pub fn git(root: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {out:?}");
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn repo(root: &Path, files: &[(&str, String)]) {
    for (rel, body) in files {
        write(root, rel, body);
    }
    git(root, &["init", "-q"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "init"]);
}

/// Every file under `root` except `.git`, with its bytes.
pub fn tree(root: &Path) -> Vec<(String, Vec<u8>)> {
    fn go(base: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let e = e.unwrap();
            if e.file_name() == ".git" {
                continue;
            }
            let ft = e.file_type().unwrap();
            let rel = e
                .path()
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .to_string();
            if ft.is_dir() {
                go(base, &e.path(), out);
            } else if ft.is_symlink() {
                out.push((rel, b"<symlink>".to_vec()));
            } else {
                out.push((rel, std::fs::read(e.path()).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    go(root, root, &mut out);
    out.sort();
    out
}

pub const PRINCIPALS: &str = r#"default_principal = "ops"

[embedder]
kind = "none"

[[principals]]
name = "ops"
pods = ["*"]
scopes = ["company"]
clearance = "general"
can_decide = true
"#;

impl Hub {
    /// `archway-kb.toml` mounting all three pods: `archway` by hub-relative
    /// path, the clients by absolute path. `extra` is appended verbatim.
    pub fn toml(&self, read_only_archway: bool) -> String {
        format!(
            "{PRINCIPALS}
[pods.archway]
title = \"Archway\"
kind = \"primary\"
path = \"../repos/archway\"
read_only = {read_only_archway}

[pods.client-northstar]
title = \"Northstar\"
path = {:?}

[pods.client-globex]
title = \"Globex\"
path = {:?}
subdir = \"kb\"
read_only = true
",
            self.northstar.display().to_string(),
            self.globex_repo.display().to_string()
        )
    }

    pub fn set_toml(&self, text: &str) {
        std::fs::write(self.hub.join("archway-kb.toml"), text).unwrap();
    }

    /// Every attached repository's files, to prove nothing was written there.
    pub fn repos(&self) -> Vec<(String, Vec<u8>)> {
        [&self.archway, &self.northstar, &self.globex_repo]
            .iter()
            .flat_map(|r| {
                let name = r.file_name().unwrap().to_string_lossy().to_string();
                tree(r)
                    .into_iter()
                    .map(move |(p, b)| (format!("{name}/{p}"), b))
            })
            .collect()
    }
}

pub const HANDBOOK: &str = "archway/law/handbook.md";
pub const TEAM: &str = "archway/law/team.md";
pub const REFUNDS: &str = "client-northstar/law/refunds.md";
pub const ESCALATION: &str = "client-northstar/law/escalation.md";
pub const RETURNS: &str = "client-globex/law/returns.md";

pub fn hub() -> Hub {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let hub = base.join("hub");
    let archway = base.join("repos/archway");
    let northstar = base.join("repos/client-northstar");
    let globex_repo = base.join("repos/client-globex");
    repo(
        &archway,
        &[
            (
                "law/handbook.md",
                doc(
                    "Handbook",
                    "Refunds follow [[pod://client-northstar/law/refunds.md]].\nReturns follow [[pod://client-globex/law/returns.md]].\nOwned by the [[team]].",
                ),
            ),
            (
                "law/team.md",
                doc("Team", "The ops team keeps the [[handbook]] current."),
            ),
        ],
    );
    repo(
        &northstar,
        &[
            (
                "law/refunds.md",
                doc(
                    "Refunds",
                    "Timeshare refunds escalate to the resort desk within ten days.",
                ),
            ),
            (
                "law/escalation.md",
                doc("Escalation", "Escalate per [[refunds]]."),
            ),
        ],
    );
    repo(
        &globex_repo,
        &[
            ("README.md", "# Globex site\nNot part of the pod.\n".into()),
            ("docs/notes.md", "# Notes\nOutside the pod subdir.\n".into()),
            (
                "kb/law/returns.md",
                doc(
                    "Returns",
                    "Globex returns need a receipt within fourteen days.",
                ),
            ),
        ],
    );
    std::fs::create_dir_all(&hub).unwrap();
    let h = Hub {
        _dir: dir,
        hub,
        archway,
        northstar,
        globex_repo,
    };
    h.set_toml(&h.toml(false));
    h
}
