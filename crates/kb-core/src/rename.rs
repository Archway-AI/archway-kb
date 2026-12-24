//! Atomic rename: move one document and rewrite every reference whose
//! resolution the move would change (wikilinks, `edges:`, `supersedes:`,
//! `superseded_by:`, pod:// URIs). Plan in memory, back up, write, roll back on failure.

use crate::model::Lane;
use crate::patterns::{POD_SLUG, UUIDV7};
use crate::vault::{Entry, RelError, Resolved, Resolver, Vault, stem_of, symlink_in};
use serde::Serialize;
use std::ops::Range;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct FileEdit {
    /// Vault-relative path before the rename.
    pub rel: String,
    /// Vault-relative path after (differs only for the moved file).
    pub new_rel: String,
    #[serde(skip)]
    pub before: String,
    #[serde(skip)]
    pub after: String,
    pub rewrites: usize,
    /// Byte ranges of `before` and their replacement text, in file order.
    #[serde(skip)]
    pub spans: Vec<(Range<usize>, String)>,
}

/// Why a rename was refused. Nothing is written in any case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenameError {
    /// A component of this vault-relative path is a symlink.
    Symlink(String),
    NotADocument(String),
    Exists(String),
    /// The destination is not a lowercase kb path under a pod lane ending in `.md`.
    InvalidTarget(String),
    /// After the move, `file` would link from pod `src` into pod `dst`.
    PodBoundary {
        file: String,
        src: String,
        dst: String,
    },
    /// `file` links to the moved document and no spelling resolves after the move.
    Inexpressible {
        file: String,
        target: String,
    },
    /// The move would write into this pod, which is attached `read_only`.
    ReadOnly(String),
}

impl std::fmt::Display for RenameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Symlink(link) => write!(
                f,
                "{link} is a symlink; rename never reads or writes through symlinks"
            ),
            Self::NotADocument(rel) => write!(f, "{rel} is not a document in this vault"),
            Self::Exists(rel) => write!(f, "{rel} already exists"),
            Self::InvalidTarget(m) => f.write_str(m),
            Self::PodBoundary { file, src, dst } => write!(
                f,
                "pod_boundary: after the move {file} would link from {src} to {dst}; nothing written"
            ),
            Self::Inexpressible { file, target } => write!(
                f,
                "{file}: cannot express a link to {target} after the move"
            ),
            Self::ReadOnly(pod) => write!(f, "pod {pod} is attached read-only; nothing written"),
        }
    }
}

impl std::error::Error for RenameError {}

#[derive(Debug, Clone, Serialize)]
pub struct RenamePlan {
    pub from: String,
    pub to: String,
    /// True when `from` is gone and `to` exists: the rename already happened.
    pub noop: bool,
    pub edits: Vec<FileEdit>,
}

#[derive(Debug, Serialize)]
pub struct RenameReport {
    pub from: String,
    pub to: String,
    pub noop: bool,
    pub files_changed: usize,
    pub links_rewritten: usize,
    pub backup: Option<String>,
}

fn to_rel(vault: &Vault, s: &str) -> String {
    match crate::pod_uri::PodUri::parse(s) {
        Some(u) if vault.config.pod.is_some() => format!("{}/{}", u.lane, u.path),
        Some(u) => format!("{}/{}/{}", u.pod, u.lane, u.path),
        None => s.trim().trim_start_matches("./").to_string(),
    }
}

fn no_symlink(root: &Path, rel: &str) -> Result<(), RenameError> {
    match symlink_in(root, rel) {
        Some(link) => Err(RenameError::Symlink(link)),
        None => Ok(()),
    }
}

/// Where `rel` lives on disk, `None` outside every pod mount, refusing symlinks.
fn on_disk(vault: &Vault, rel: &str) -> Result<Option<PathBuf>, RenameError> {
    match vault.resolve_rel(rel) {
        Ok((_, p)) => Ok(Some(p)),
        Err(RelError::Symlink(link)) => Err(RenameError::Symlink(link)),
        Err(RelError::OutsidePods(_)) => Ok(None),
    }
}

fn writable(vault: &Vault, pod: &str) -> Result<(), RenameError> {
    if vault.is_read_only(pod) {
        return Err(RenameError::ReadOnly(pod.to_string()));
    }
    Ok(())
}

pub fn plan(vault: &Vault, from: &str, to: &str) -> Result<RenamePlan, RenameError> {
    let (from, to) = (to_rel(vault, from), to_rel(vault, to));
    on_disk(vault, &from)?;
    let to_path = on_disk(vault, &to)?;
    let find = |rel: &str| vault.docs.iter().position(|d| d.rel == rel);
    let (src, dst) = (find(&from), find(&to));
    let dst_on_disk = to_path.as_ref().is_some_and(|p| p.exists());
    match (src, dst.is_some() || dst_on_disk) {
        (None, true) => {
            return Ok(RenamePlan {
                from,
                to,
                noop: true,
                edits: Vec::new(),
            });
        }
        (None, false) => return Err(RenameError::NotADocument(from)),
        (Some(_), true) if from != to => return Err(RenameError::Exists(to)),
        _ => {}
    }
    let idx = src.unwrap();
    if from == to {
        return Ok(RenamePlan {
            from,
            to,
            noop: true,
            edits: Vec::new(),
        });
    }
    let (pod, lane, path) = vault
        .locate(&to)
        .filter(|_| to_path.is_some())
        .ok_or_else(|| RenameError::InvalidTarget(format!("{to} is not inside a pod")))?;
    let lane = lane.ok_or_else(|| {
        RenameError::InvalidTarget(format!("{to} is not under law/ or evidence/"))
    })?;
    let moved = Entry {
        pod,
        lane: Some(lane),
        path,
        id: vault.docs[idx].id.clone(),
    };
    if moved
        .uri()
        .is_none_or(|u| crate::pod_uri::PodUri::parse(&u).is_none())
        || !crate::vault::is_markdown(Path::new(&to))
    {
        return Err(RenameError::InvalidTarget(format!(
            "{to} is not a valid lowercase kb path ending in .md"
        )));
    }

    writable(vault, &vault.docs[idx].pod)?;
    writable(vault, &moved.pod)?;

    let before = vault.resolver();
    let mut entries = before.entries.clone();
    entries[idx] = moved.clone();
    let after = Resolver::new(entries);

    let cross_pod = vault.docs[idx].pod != moved.pod;
    let kinds = vault.pod_kinds();
    let mut edits = Vec::new();
    for (i, d) in vault.docs.iter().enumerate() {
        let ctx0 = (d.pod.as_str(), d.lane);
        let ctx1 = if i == idx {
            (moved.pod.as_str(), moved.lane)
        } else {
            ctx0
        };
        let mut reps: Vec<(Range<usize>, String)> = Vec::new();
        let refs = d
            .links
            .iter()
            .map(|l| (l.target.as_str(), l.target_range.clone()))
            .chain(
                d.fm_refs
                    .iter()
                    .map(|r| (r.value.as_str(), r.range.clone())),
            );
        for (target, range) in refs {
            if reps.iter().any(|(r, _)| r.start == range.start) {
                continue;
            }
            let Some(was) = before.resolve(ctx0.0, ctx0.1, target) else {
                continue;
            };
            if cross_pod && (i == idx || was.idx == idx) {
                let dst = &after.entries[was.idx].pod;
                if kinds.link_allowed(ctx0.0, &before.entries[was.idx].pod)
                    && !kinds.link_allowed(ctx1.0, dst)
                {
                    return Err(RenameError::PodBoundary {
                        file: d.rel.clone(),
                        src: ctx1.0.to_string(),
                        dst: dst.clone(),
                    });
                }
            }
            if UUIDV7.is_match(target.trim()) {
                continue;
            }
            let now = after.resolve(ctx1.0, ctx1.1, target);
            if now
                == Some(Resolved {
                    idx: was.idx,
                    ambiguous: was.ambiguous,
                })
            {
                continue;
            }
            let new_target = rewrite(target, was.idx, ctx1, &after).ok_or_else(|| {
                RenameError::Inexpressible {
                    file: d.rel.clone(),
                    target: after.entries[was.idx].path.clone(),
                }
            })?;
            reps.push((range, new_target));
        }
        let mut text = d.text.clone();
        reps.sort_by_key(|(r, _)| r.start);
        for (r, s) in reps.iter().rev() {
            text.replace_range(r.clone(), s);
        }
        if i == idx && !d.front.contains_key("id") {
            text = pin_id(&text, &d.id, d.split.yaml.is_some());
        }
        if i == idx || !reps.is_empty() {
            writable(vault, &d.pod)?;
            edits.push(FileEdit {
                rel: d.rel.clone(),
                new_rel: if i == idx { to.clone() } else { d.rel.clone() },
                before: d.text.clone(),
                after: text,
                rewrites: reps.len(),
                spans: reps,
            });
        }
    }
    Ok(RenamePlan {
        from,
        to,
        noop: false,
        edits,
    })
}

/// Keep the document's identity across the move by writing its id into frontmatter.
fn pin_id(text: &str, id: &str, has_front: bool) -> String {
    if has_front {
        let nl = text.find('\n').unwrap();
        format!("{}id: {id}\n{}", &text[..=nl], &text[nl + 1..])
    } else {
        format!("---\nid: {id}\n---\n{text}")
    }
}

#[derive(PartialEq)]
enum Style {
    Uri,
    VaultRel,
    LaneRel,
    InLane,
    Stem,
}

fn style_of(t: &str) -> Style {
    let t = t.trim();
    if t.starts_with("pod://") {
        return Style::Uri;
    }
    match t.split_once('/') {
        None => Style::Stem,
        Some(("law" | "evidence", _)) => Style::LaneRel,
        Some((first, rest))
            if POD_SLUG.is_match(first)
                && (rest.starts_with("law/") || rest.starts_with("evidence/")) =>
        {
            Style::VaultRel
        }
        Some(_) => Style::InLane,
    }
}

/// The new spelling for a link to `want`, in the old link's style when that still resolves.
fn rewrite(old: &str, want: usize, ctx: (&str, Option<Lane>), r: &Resolver) -> Option<String> {
    let e = &r.entries[want];
    let lane = e.lane?;
    let ext = old.trim().ends_with(".md");
    let p = if ext {
        e.path.clone()
    } else {
        e.path.strip_suffix(".md").unwrap_or(&e.path).to_string()
    };
    let stem = stem_of(&e.path).to_string();
    let stem = if ext { format!("{stem}.md") } else { stem };
    let lane_rel = format!("{lane}/{p}");
    let vault_rel = format!("{}/{lane}/{p}", e.pod);
    let uri = e.uri()?;
    let in_lane = (ctx.1 == Some(lane) && e.pod == ctx.0).then(|| p.clone());
    let preferred = match style_of(old) {
        Style::Uri => Some(uri.clone()),
        Style::VaultRel => Some(vault_rel.clone()),
        Style::LaneRel => Some(lane_rel.clone()),
        Style::InLane => in_lane.clone().or_else(|| Some(lane_rel.clone())),
        Style::Stem => Some(stem.clone()),
    };
    let ok = |c: &String| {
        r.resolve(ctx.0, ctx.1, c)
            == Some(Resolved {
                idx: want,
                ambiguous: false,
            })
    };
    preferred
        .into_iter()
        .chain(
            [Some(stem), Some(lane_rel), Some(vault_rel), Some(uri)]
                .into_iter()
                .flatten(),
        )
        .find(ok)
}

pub fn unified_diff(plan: &RenamePlan) -> String {
    let mut out = String::new();
    for e in &plan.edits {
        let d = similar::TextDiff::from_lines(&e.before, &e.after);
        out.push_str(&format!("--- a/{}\n+++ b/{}\n", e.rel, e.new_rel));
        out.push_str(&d.unified_diff().context_radius(1).to_string());
    }
    out
}

fn tmp_beside(p: &Path) -> PathBuf {
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    p.with_file_name(format!(".{name}.kb-tmp"))
}

fn write_atomic(p: &Path, content: &str) -> std::io::Result<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = tmp_beside(p);
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, p)
}

/// Apply a plan. Originals are copied under the hub's `.archway-kb/backups/`
/// first (never inside an attached pod); any failure restores them and removes
/// the new file, leaving the vault as it was.
pub fn apply(vault: &Vault, plan: &RenamePlan) -> Result<RenameReport, String> {
    let mut report = RenameReport {
        from: plan.from.clone(),
        to: plan.to.clone(),
        noop: plan.noop,
        files_changed: plan.edits.len(),
        links_rewritten: plan.edits.iter().map(|e| e.rewrites).sum(),
        backup: None,
    };
    if plan.noop {
        return Ok(report);
    }
    let root = &vault.root;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let backup_rel = format!(".archway-kb/backups/rename-{stamp}");
    let backup = root.join(&backup_rel);
    // (edit, source file, destination file), resolved and checked before any write.
    let mut files: Vec<(&FileEdit, PathBuf, PathBuf)> = Vec::new();
    for e in &plan.edits {
        no_symlink(root, &format!("{backup_rel}/{}", e.rel)).map_err(|err| err.to_string())?;
        let (m0, src) = vault.resolve_rel(&e.rel).map_err(|err| err.to_string())?;
        let (m1, dst) = vault
            .resolve_rel(&e.new_rel)
            .map_err(|err| err.to_string())?;
        for m in [&m0, &m1] {
            if m.read_only {
                return Err(RenameError::ReadOnly(m.slug.clone()).to_string());
            }
        }
        files.push((e, src, dst));
    }
    for (e, src, _) in &files {
        let current = std::fs::read_to_string(src).map_err(|err| format!("{}: {err}", e.rel))?;
        if current != e.before {
            return Err(format!(
                "{} changed since the plan was made; nothing written",
                e.rel
            ));
        }
        write_atomic(&backup.join(&e.rel), &e.before)
            .map_err(|err| format!("backup {}: {err}", e.rel))?;
    }
    let mut done: Vec<&(&FileEdit, PathBuf, PathBuf)> = Vec::new();
    let result = (|| -> std::io::Result<()> {
        for f in &files {
            let (e, src, dst) = f;
            done.push(f);
            write_atomic(dst, &e.after)?;
            if e.new_rel != e.rel {
                std::fs::remove_file(src)?;
            }
        }
        Ok(())
    })();
    if let Err(err) = result {
        for (e, src, dst) in done {
            let _ = write_atomic(src, &e.before);
            if e.new_rel != e.rel {
                let _ = std::fs::remove_file(dst);
            }
        }
        return Err(format!("rename failed and was rolled back: {err}"));
    }
    report.backup = Some(backup_rel);
    Ok(report)
}
