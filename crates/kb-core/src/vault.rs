use crate::config::Config;
pub use crate::config::PodMount;
use crate::frontmatter::{self, Split};
use crate::links::{self, FmRef, WikiLink};
use crate::model::{Lane, PodKind};
use crate::patterns::{KB_PATH, KB_PATH_MAX, POD_SLUG, UUIDV7};
use crate::pod_uri::PodKinds;
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// One Markdown file under `<pod>/<law|evidence>/`.
#[derive(Debug, Clone)]
pub struct Doc {
    /// Vault-relative path with `/` separators.
    pub rel: String,
    pub pod: String,
    pub lane: Option<Lane>,
    /// Path inside the lane, as it appears in the `pod://` URI.
    pub path: String,
    pub text: String,
    pub split: Split,
    pub front: serde_yaml::Mapping,
    pub front_error: Option<String>,
    pub links: Vec<WikiLink>,
    pub fm_refs: Vec<FmRef>,
    pub sha256: String,
    pub id: String,
}

impl Doc {
    pub fn parse(
        rel: String,
        pod: String,
        lane: Option<Lane>,
        path: String,
        text: String,
        org_id: &str,
    ) -> Self {
        let split = frontmatter::split(&text);
        let (front, front_error) = match &split.yaml {
            None => (serde_yaml::Mapping::new(), None),
            Some(r) => match serde_yaml::from_str::<serde_yaml::Value>(&text[r.clone()]) {
                Ok(serde_yaml::Value::Mapping(m)) => (m, None),
                Ok(serde_yaml::Value::Null) => (serde_yaml::Mapping::new(), None),
                Ok(_) => (
                    serde_yaml::Mapping::new(),
                    Some("frontmatter is not a mapping".to_string()),
                ),
                Err(e) => (
                    serde_yaml::Mapping::new(),
                    Some(format!(
                        "frontmatter YAML: {}",
                        e.to_string().lines().next().unwrap_or("")
                    )),
                ),
            },
        };
        let mut links = links::wikilinks(&text, split.body.clone(), false);
        let mut fm_refs = Vec::new();
        if let Some(y) = &split.yaml {
            links.extend(links::wikilinks(&text, y.clone(), true));
            fm_refs = links::fm_refs(&text, y.clone());
        }
        let sha256 = crate::ids::sha256_hex(text.as_bytes());
        let lane_s = lane.map_or("", |l| l.as_str());
        let id = front
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .filter(|s| UUIDV7.is_match(s))
            .unwrap_or_else(|| crate::ids::doc_id(org_id, &pod, lane_s, &path));
        Doc {
            rel,
            pod,
            lane,
            path,
            text,
            split,
            front,
            front_error,
            links,
            fm_refs,
            sha256,
            id,
        }
    }

    pub fn body(&self) -> &str {
        &self.text[self.split.body.clone()]
    }

    pub fn path_ok(&self) -> bool {
        self.lane.is_some() && self.path.len() <= KB_PATH_MAX && KB_PATH.is_match(&self.path)
    }

    pub fn uri(&self) -> Option<String> {
        self.path_ok()
            .then(|| format!("pod://{}/{}/{}", self.pod, self.lane.unwrap(), self.path))
    }

    pub fn entry(&self) -> Entry {
        Entry {
            pod: self.pod.clone(),
            lane: self.lane,
            path: self.path.clone(),
            id: self.id.clone(),
        }
    }
}

/// Where a document lives, for link resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub pod: String,
    pub lane: Option<Lane>,
    pub path: String,
    pub id: String,
}

impl Entry {
    pub fn uri(&self) -> Option<String> {
        self.lane
            .map(|l| format!("pod://{}/{}/{}", self.pod, l, self.path))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resolved {
    pub idx: usize,
    pub ambiguous: bool,
}

pub struct Resolver {
    pub entries: Vec<Entry>,
    pod_rel: HashMap<(String, String), usize>,
    stems: HashMap<String, Vec<usize>>,
    ids: HashMap<String, usize>,
}

fn strip_md(s: &str) -> &str {
    s.strip_suffix(".md")
        .or_else(|| s.strip_suffix(".mdx"))
        .unwrap_or(s)
}

pub fn stem_of(path: &str) -> &str {
    strip_md(path.rsplit('/').next().unwrap_or(path))
}

impl Resolver {
    pub fn new(entries: Vec<Entry>) -> Self {
        let mut pod_rel = HashMap::with_capacity(entries.len() * 2);
        let mut stems: HashMap<String, Vec<usize>> = HashMap::with_capacity(entries.len());
        let mut ids = HashMap::with_capacity(entries.len());
        for (i, e) in entries.iter().enumerate() {
            ids.insert(e.id.clone(), i);
            let Some(lane) = e.lane else { continue };
            let full = format!("{lane}/{}", e.path);
            pod_rel
                .entry((e.pod.clone(), strip_md(&full).to_string()))
                .or_insert(i);
            pod_rel.entry((e.pod.clone(), full)).or_insert(i);
            stems
                .entry(stem_of(&e.path).to_lowercase())
                .or_default()
                .push(i);
        }
        for v in stems.values_mut() {
            v.sort_by(|a, b| {
                entries[*a]
                    .path
                    .cmp(&entries[*b].path)
                    .then(entries[*a].pod.cmp(&entries[*b].pod))
            });
        }
        Resolver {
            entries,
            pod_rel,
            stems,
            ids,
        }
    }

    pub fn by_id(&self, id: &str) -> Option<usize> {
        self.ids.get(id).copied()
    }

    fn pod_rel(&self, pod: &str, rel: &str) -> Option<usize> {
        self.pod_rel
            .get(&(pod.to_string(), rel.to_string()))
            .copied()
    }

    pub fn resolve(&self, ctx_pod: &str, ctx_lane: Option<Lane>, raw: &str) -> Option<Resolved> {
        let t = raw
            .trim()
            .trim_start_matches("./")
            .trim_start_matches('/')
            .to_lowercase();
        if t.is_empty() {
            return None;
        }
        let one = |idx| {
            Some(Resolved {
                idx,
                ambiguous: false,
            })
        };
        if UUIDV7.is_match(&t) {
            return self.by_id(&t).and_then(one);
        }
        if let Some(rest) = t.strip_prefix("pod://") {
            let (pod, rel) = rest.split_once('/')?;
            return self.pod_rel(pod, rel).and_then(one);
        }
        if t.contains('/') {
            let (first, rest) = t.split_once('/').unwrap();
            if POD_SLUG.is_match(first)
                && (rest.starts_with("law/") || rest.starts_with("evidence/"))
                && let Some(i) = self.pod_rel(first, rest)
            {
                return one(i);
            }
            if first == "law" || first == "evidence" {
                return self.pod_rel(ctx_pod, &t).and_then(one);
            }
            let lane = ctx_lane?;
            return self.pod_rel(ctx_pod, &format!("{lane}/{t}")).and_then(one);
        }
        let cands = self.stems.get(strip_md(&t))?;
        let same: Vec<usize> = cands
            .iter()
            .copied()
            .filter(|&i| self.entries[i].pod == ctx_pod)
            .collect();
        let pick = if same.is_empty() {
            cands.as_slice()
        } else {
            same.as_slice()
        };
        Some(Resolved {
            idx: pick[0],
            ambiguous: pick.len() > 1,
        })
    }
}

/// A loaded vault: every Markdown file under each pod mount, read in parallel.
pub struct Vault {
    pub root: PathBuf,
    pub config: Config,
    pub org_id: String,
    /// Every pod directory, local or attached, from [`Config::validate`].
    pub mounts: Vec<PodMount>,
    pub docs: Vec<Doc>,
    /// Vault-relative symlinks found at the vault root or inside pod mounts. Never followed; lint reports them.
    pub symlinks: Vec<String>,
}

/// Why a vault-relative path names no place inside a pod mount.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelError {
    /// Not under a mounted pod, or not a clean relative path.
    OutsidePods(String),
    /// This vault-relative prefix is a symlink.
    Symlink(String),
}

impl std::fmt::Display for RelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OutsidePods(rel) => write!(f, "{rel} is not inside a mounted pod"),
            Self::Symlink(rel) => write!(f, "{rel} is a symlink; it is never followed"),
        }
    }
}

impl std::error::Error for RelError {}

/// The first component of `rel` under `root` that is a symlink (or `..`), if any.
/// Components that do not exist yet are fine; `root` itself is trusted.
pub fn symlink_in(root: &Path, rel: &str) -> Option<String> {
    let mut at = root.to_path_buf();
    let mut shown = String::new();
    for c in Path::new(rel).components() {
        let part = match c {
            Component::Normal(p) => p,
            Component::CurDir => continue,
            _ => return Some(rel.to_string()),
        };
        at.push(part);
        if !shown.is_empty() {
            shown.push('/');
        }
        shown.push_str(&part.to_string_lossy());
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return Some(shown),
            Ok(_) => {}
            Err(_) => return None,
        }
    }
    None
}

/// Relative, `/`-separated, and only normal segments: no empty, `.` or `..`
/// segment, no root or prefix.
pub fn clean_rel(rel: &str) -> bool {
    !rel.is_empty()
        && rel
            .split(['/', '\\'])
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
        && Path::new(rel)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}

/// The mount a vault-relative path belongs to, and the path inside that mount.
/// Single-pod mode has one mount and no pod prefix.
fn split_rel<'a, 'r>(
    mounts: &'a [PodMount],
    single: bool,
    rel: &'r str,
) -> Option<(&'a PodMount, &'r str)> {
    if single {
        return mounts.first().map(|m| (m, rel));
    }
    let (pod, rest) = rel.split_once('/')?;
    mounts.iter().find(|m| m.slug == pod).map(|m| (m, rest))
}

/// The file a vault-relative path names: `<mount.root>/<rest>`. `rest` must be
/// normal components only, none of them a symlink. The file need not exist.
pub fn resolve_in(
    mounts: &[PodMount],
    single: bool,
    rel: &str,
) -> Result<(PodMount, PathBuf), RelError> {
    let outside = || RelError::OutsidePods(rel.to_string());
    let (m, rest) = split_rel(mounts, single, rel).ok_or_else(outside)?;
    if !clean_rel(rest) {
        return Err(outside());
    }
    if let Some(link) = symlink_in(&m.root, rest) {
        return Err(RelError::Symlink(if single {
            link
        } else {
            format!("{}/{link}", m.slug)
        }));
    }
    Ok((m.clone(), m.root.join(rest)))
}

/// [`resolve_in`] for callers holding a config rather than a loaded vault.
pub fn resolve_rel(root: &Path, config: &Config, rel: &str) -> Result<(PodMount, PathBuf), String> {
    let mounts = config.validate(root)?;
    resolve_in(&mounts, config.pod.is_some(), rel).map_err(|e| e.to_string())
}

/// Where a vault-relative file sits: `(pod, lane, path-in-lane)`, or `None` outside any pod.
pub fn locate_in(
    mounts: &[PodMount],
    single: bool,
    rel: &str,
) -> Option<(String, Option<Lane>, String)> {
    let (m, in_pod) = split_rel(mounts, single, rel)?;
    let (lane, path) = lane_path(in_pod);
    Some((m.slug.clone(), lane, path))
}

fn lane_path(in_pod: &str) -> (Option<Lane>, String) {
    match in_pod.split_once('/') {
        Some((l, path)) if Lane::parse(l).is_some() => (Lane::parse(l), path.to_string()),
        _ => (None, in_pod.to_string()),
    }
}

/// Markdown files under `dir`. Symlinks are collected separately and never followed.
fn walk(dir: &Path, out: &mut Vec<PathBuf>, links: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let ft = e.file_type()?;
        if ft.is_symlink() {
            links.push(e.path());
        } else if ft.is_dir() {
            walk(&e.path(), out, links)?;
        } else if ft.is_file() && is_markdown(&e.path()) {
            out.push(e.path());
        }
    }
    Ok(())
}

pub fn is_markdown(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|x| x.to_str()),
        Some("md") | Some("mdx")
    )
}

pub fn rel_of(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}

/// Every Markdown document under one mount plus the symlinks found there, both
/// as vault-relative paths (`<pod>/...`, or bare in single-pod mode).
pub fn read_mount(
    m: &PodMount,
    single: bool,
    org_id: &str,
) -> Result<(Vec<Doc>, Vec<String>), String> {
    let (mut files, mut links) = (Vec::new(), Vec::new());
    walk(&m.root, &mut files, &mut links).map_err(|e| format!("{}: {e}", m.slug))?;
    files.sort();
    let shown = |in_pod: &str| {
        if single {
            in_pod.to_string()
        } else {
            format!("{}/{in_pod}", m.slug)
        }
    };
    let docs = files
        .par_iter()
        .filter_map(|p| {
            let in_pod = rel_of(&m.root, p);
            let (lane, path) = lane_path(&in_pod);
            let text = std::fs::read_to_string(p).ok()?;
            Some(Doc::parse(
                shown(&in_pod),
                m.slug.clone(),
                lane,
                path,
                text,
                org_id,
            ))
        })
        .collect();
    let links = links.iter().map(|p| shown(&rel_of(&m.root, p))).collect();
    Ok((docs, links))
}

impl Vault {
    pub fn load(root: &Path) -> Result<Self, String> {
        Self::load_with(root, Config::load(root)?)
    }

    /// Load with an already-parsed config, e.g. the one `serve` started with.
    pub fn load_with(root: &Path, config: Config) -> Result<Self, String> {
        let org_id = config.org_id();
        let (mounts, top_links) = config.mounts_and_links(root)?;
        let single = config.pod.is_some();
        let mut docs = Vec::new();
        let mut symlinks: Vec<String> = top_links.iter().map(|p| rel_of(root, p)).collect();
        for m in &mounts {
            let (d, l) = read_mount(m, single, &org_id)?;
            docs.extend(d);
            symlinks.extend(l);
        }
        symlinks.sort();
        Ok(Vault {
            root: root.to_path_buf(),
            config,
            org_id,
            mounts,
            docs,
            symlinks,
        })
    }

    fn single(&self) -> bool {
        self.config.pod.is_some()
    }

    /// See [`resolve_in`].
    pub fn resolve_rel(&self, rel: &str) -> Result<(PodMount, PathBuf), RelError> {
        resolve_in(&self.mounts, self.single(), rel)
    }

    /// See [`locate_in`].
    pub fn locate(&self, rel: &str) -> Option<(String, Option<Lane>, String)> {
        locate_in(&self.mounts, self.single(), rel)
    }

    pub fn is_read_only(&self, pod: &str) -> bool {
        self.mounts.iter().any(|m| m.slug == pod && m.read_only)
    }

    /// See [`Config::pod_kind`].
    pub fn pod_kind(&self, pod: &str) -> PodKind {
        self.config.pod_kind(pod, &self.mounts)
    }

    /// See [`Config::pod_kinds`].
    pub fn pod_kinds(&self) -> PodKinds {
        self.config.pod_kinds(&self.mounts)
    }

    pub fn resolver(&self) -> Resolver {
        Resolver::new(self.docs.iter().map(Doc::entry).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(pod: &str, lane: Lane, path: &str) -> Entry {
        Entry {
            pod: pod.into(),
            lane: Some(lane),
            path: path.into(),
            id: crate::ids::doc_id("o", pod, lane.as_str(), path),
        }
    }

    #[test]
    fn resolves_stems_paths_and_uris() {
        let r = Resolver::new(vec![
            e("archway", Lane::Law, "policies/refunds.md"),
            e("archway", Lane::Evidence, "tickets/t-1.md"),
            e("client-acme", Lane::Law, "refunds.md"),
        ]);
        let at = |t: &str| {
            r.resolve("archway", Some(Lane::Law), t)
                .map(|x| (x.idx, x.ambiguous))
        };
        assert_eq!(at("refunds"), Some((0, false)));
        assert_eq!(at("Refunds.md"), Some((0, false)));
        assert_eq!(at("policies/refunds"), Some((0, false)));
        assert_eq!(at("evidence/tickets/t-1"), Some((1, false)));
        assert_eq!(at("pod://client-acme/law/refunds.md"), Some((2, false)));
        assert_eq!(at("client-acme/law/refunds"), Some((2, false)));
        assert_eq!(at("missing"), None);
        assert_eq!(
            r.resolve("client-acme", Some(Lane::Law), "refunds")
                .map(|x| x.idx),
            Some(2)
        );
        assert_eq!(
            r.resolve("client-other", Some(Lane::Law), "refunds")
                .map(|x| x.ambiguous),
            Some(true)
        );
    }
}
