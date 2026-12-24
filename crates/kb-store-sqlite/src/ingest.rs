//! Index a vault into the eight tables. Full, git-incremental, or explicit
//! paths; one-strike quarantine; supersession targets checked before commit.

use crate::Store;
use kb_core::analyze::{Analysis, analyze};
use kb_core::chunk::context_prefix;
use kb_core::config::{Config, PodMount};
use kb_core::embed::Embedder;
use kb_core::ids;
use kb_core::model::{EdgeKind, Lane, PodKind, QuarantineReason};
use kb_core::pod_uri::infer_pod_kind;
use kb_core::vault::{Doc, Entry, RelError, Resolver, locate_in, read_mount, rel_of, resolve_in};
use rayon::prelude::*;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone)]
pub enum IndexMode {
    Full,
    Incremental,
    Paths(Vec<String>),
}

#[derive(Debug, Default, Serialize)]
pub struct IndexReport {
    pub mode: String,
    pub scanned: usize,
    pub indexed: usize,
    pub unchanged: usize,
    pub removed: usize,
    pub quarantined: usize,
    pub skipped_quarantined: usize,
    pub chunks: usize,
    pub embedded: usize,
    pub git_head: Option<String>,
    /// How each pod was read: `full`, `incremental`, `unchanged` or `detached`.
    /// Empty for `--paths` runs.
    pub pods: BTreeMap<String, PodReport>,
}

#[derive(Debug, Default, Serialize)]
pub struct PodReport {
    pub mode: &'static str,
    pub scanned: usize,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct State {
    /// Before pod mounts the whole vault was one repository; still read so an
    /// upgraded index stays incremental for pods inside the vault.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    git_head: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    dirty: Vec<String>,
    #[serde(default)]
    pods: BTreeMap<String, PodGitState>,
}

/// Where a pod was read from and the git position it was read at.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PodGitState {
    /// Canonical mount root; a different root means a different pod checkout.
    root: String,
    git_head: Option<String>,
    /// Paths relative to `root` that were dirty when indexed.
    #[serde(default)]
    dirty: Vec<String>,
}

impl State {
    /// The recorded state for `m`, upgrading a pre-mount state file for local pods.
    fn pod(&self, m: &PodMount, single: bool) -> Option<PodGitState> {
        if let Some(p) = self.pods.get(&m.slug) {
            return Some(p.clone());
        }
        if !self.pods.is_empty() || m.external {
            return None;
        }
        let dirty = self
            .dirty
            .iter()
            .filter_map(|r| {
                if single {
                    Some(r.clone())
                } else {
                    r.strip_prefix(&format!("{}/", m.slug)).map(str::to_string)
                }
            })
            .collect();
        Some(PodGitState {
            root: m.root.to_string_lossy().to_string(),
            git_head: Some(self.git_head.clone()?),
            dirty,
        })
    }
}

/// How one pod is read this run: every file, or only these vault-relative paths.
enum Scan {
    Full,
    Changed(Vec<String>),
}

/// The documents to (re)write, the index rows they replace, and links to resolve against.
struct Batch {
    docs: Vec<Doc>,
    removed: Vec<(String, String)>,
    resolver: Resolver,
}

fn git(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn git_line(root: &Path, args: &[&str]) -> Option<String> {
    git(root, args)
        .map(|b| String::from_utf8_lossy(&b).trim().to_string())
        .filter(|s| !s.is_empty())
}

/// `root`-relative paths git reports as changed since `since` (when given) plus
/// anything dirty now, and the current HEAD.
fn git_changes(
    root: &Path,
    since: Option<&str>,
) -> Option<(String, BTreeSet<String>, Vec<String>)> {
    let both = git_line(root, &["rev-parse", "--show-toplevel", "HEAD"])?;
    let (top, head) = both.split_once('\n')?;
    let head = head.trim().to_string();
    let top = PathBuf::from(top.trim()).canonicalize().ok()?;
    let root_c = root.canonicalize().ok()?;
    let to_rel = |p: &str| {
        top.join(p)
            .strip_prefix(&root_c)
            .ok()
            .map(|r| r.to_string_lossy().replace('\\', "/"))
    };
    let mut changed = BTreeSet::new();
    if let Some(since) = since.filter(|s| *s != head) {
        let diff = git(
            root,
            &["diff", "--name-only", "--no-renames", "-z", since, &head],
        )?;
        for p in diff.split(|b| *b == 0).filter(|p| !p.is_empty()) {
            changed.extend(to_rel(&String::from_utf8_lossy(p)));
        }
    }
    let status = git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--no-renames",
        ],
    )?;
    let mut dirty = Vec::new();
    for rec in status.split(|b| *b == 0).filter(|p| p.len() > 3) {
        if let Some(r) = to_rel(&String::from_utf8_lossy(&rec[3..])) {
            dirty.push(r.clone());
            changed.insert(r);
        }
    }
    Some((head, changed, dirty))
}

pub fn state_path(db: &Path) -> PathBuf {
    let mut s = db.as_os_str().to_owned();
    s.push(".state.json");
    PathBuf::from(s)
}

struct Planned {
    doc: Doc,
    analysis: Analysis,
    source_uri: String,
    qsha: String,
}

impl Store {
    fn db_entries(&self) -> rusqlite::Result<Vec<Entry>> {
        let mut st = self.conn.prepare(
            "SELECT p.slug, d.lane, d.path, d.id FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id",
        )?;
        st.query_map([], |r| {
            Ok(Entry {
                pod: r.get(0)?,
                lane: Lane::parse(&r.get::<_, String>(1)?),
                path: r.get(2)?,
                id: r.get(3)?,
            })
        })?
        .collect()
    }

    pub fn index(
        &mut self,
        root: &Path,
        config: &Config,
        mode: IndexMode,
        embedder: Option<&dyn Embedder>,
        state_file: Option<&Path>,
    ) -> Result<IndexReport, String> {
        let s = |e: rusqlite::Error| e.to_string();
        let state: State = state_file
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        let mut report = IndexReport::default();
        let org = self.org_id.clone();
        let mounts = config.validate(root)?;
        let single = config.pod.is_some();
        let kinds = config.pod_kinds(&mounts);
        // A pod whose kind changed moves the boundary for every document that
        // links to or from it, so every pod is re-read and re-checked.
        let indexed_kinds = self.pod_kinds().map_err(s)?;
        let kind_changed = mounts.iter().any(|m| {
            indexed_kinds
                .get(&m.slug)
                .map_or(infer_pod_kind(&m.slug), |k| *k)
                != m.kind
        });
        let mode = if kind_changed && !indexed_kinds.is_empty() {
            IndexMode::Full
        } else {
            mode
        };

        // Decide, pod by pod, which files to (re)read. Git runs per pod in parallel.
        let mut next = state.clone();
        let mut scans: BTreeMap<String, Scan> = BTreeMap::new();
        let mut detached = BTreeSet::new();
        let mut rels: Vec<String> = Vec::new();
        let full = matches!(mode, IndexMode::Full);
        match &mode {
            IndexMode::Paths(p) => {
                rels = p
                    .iter()
                    .map(|x| path_rel(root, &mounts, single, x))
                    .collect();
            }
            IndexMode::Full | IndexMode::Incremental => {
                let decided: Vec<(String, Scan, PodGitState)> = mounts
                    .par_iter()
                    .map(|m| {
                        let (scan, st) = decide(m, single, state.pod(m, single), full);
                        (m.slug.clone(), scan, st)
                    })
                    .collect();
                next.git_head = None;
                next.dirty.clear();
                next.pods.clear();
                for (slug, scan, st) in decided {
                    next.pods.insert(slug.clone(), st);
                    scans.insert(slug, scan);
                }
                for slug in self.pod_slugs().map_err(s)? {
                    if !mounts.iter().any(|m| m.slug == slug) {
                        detached.insert(slug);
                    }
                }
            }
        }
        let full_pods: BTreeSet<String> = scans
            .iter()
            .filter(|(_, v)| matches!(v, Scan::Full))
            .map(|(k, _)| k.clone())
            .collect();
        // Pruning would null an open proposal's target and turn it into a home-pod
        // proposal, so a pod with open proposals stays indexed until they are decided.
        let mut detach_blocked = BTreeSet::new();
        for slug in &detached {
            if self.open_proposals_in(slug).map_err(s)? > 0 {
                detach_blocked.insert(slug.clone());
            }
        }
        detached.retain(|slug| !detach_blocked.contains(slug));
        for scan in scans.values() {
            if let Scan::Changed(r) = scan {
                rels.extend(r.iter().cloned());
            }
        }
        // A path named twice is one file, not two documents sharing an id.
        let mut once = HashSet::new();
        rels.retain(|r| once.insert(r.clone()));
        let Batch {
            docs,
            removed,
            resolver,
        } = self.batch(&mounts, single, &full_pods, rels, &detached)?;

        report.mode = match &mode {
            IndexMode::Paths(_) => "paths",
            IndexMode::Full => "full",
            IndexMode::Incremental if full_pods.len() == mounts.len() => "full",
            IndexMode::Incremental => "incremental",
        }
        .into();
        report.scanned = docs.len();
        report.git_head = mounts
            .iter()
            .find(|m| !m.external)
            .and_then(|m| next.pods.get(&m.slug))
            .and_then(|p| p.git_head.clone());
        for (slug, scan) in &scans {
            let scanned = docs.iter().filter(|d| &d.pod == slug).count();
            let mode = match scan {
                Scan::Full => "full",
                Scan::Changed(r) if r.is_empty() => "unchanged",
                Scan::Changed(_) => "incremental",
            };
            report
                .pods
                .insert(slug.clone(), PodReport { mode, scanned });
        }
        for (slug, mode) in detached
            .iter()
            .map(|s| (s, "detached"))
            .chain(detach_blocked.iter().map(|s| (s, "detach_blocked")))
        {
            report
                .pods
                .insert(slug.clone(), PodReport { mode, scanned: 0 });
        }

        // id -> (content sha, where it is indexed now).
        #[allow(clippy::type_complexity)]
        let indexed: HashMap<String, (String, (String, Option<Lane>, String))> = {
            let mut st = self
                .conn
                .prepare(
                    "SELECT d.id, d.content_sha256, p.slug, d.lane, d.path
                     FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id",
                )
                .map_err(s)?;
            st.query_map([], |r| {
                let lane: String = r.get(3)?;
                Ok((
                    r.get(0)?,
                    (r.get(1)?, (r.get(2)?, Lane::parse(&lane), r.get(4)?)),
                ))
            })
            .map_err(s)?
            .collect::<Result<_, _>>()
            .map_err(s)?
        };
        let existing: HashMap<&String, &String> =
            indexed.iter().map(|(id, (sha, _))| (id, sha)).collect();

        // Analyze in parallel.
        let mut planned: Vec<Planned> = docs
            .into_par_iter()
            .map(|doc| {
                let analysis = analyze(&doc, &org, &resolver, &kinds);
                let source_uri = doc.uri().unwrap_or_else(|| format!("file:{}", doc.rel));
                let qsha = ids::sha256_hex(format!("{source_uri}\n{}", doc.text).as_bytes());
                Planned {
                    doc,
                    analysis,
                    source_uri,
                    qsha,
                }
            })
            .collect();

        // One id per document.
        let mut seen = HashSet::new();
        for p in &mut planned {
            if p.analysis.meta.is_some() && !seen.insert(p.doc.id.clone()) {
                p.analysis.meta = None;
                p.analysis.issues.push(blocking(
                    &p.doc,
                    "duplicate_id",
                    "another document already uses this id",
                ));
            }
        }

        // ...including against documents indexed earlier and not re-read now: a
        // rescanned or newly attached pod must not take over another document's id.
        let removed_ids: HashSet<String> = removed.iter().map(|(_, id)| id.clone()).collect();
        let reread: HashSet<(String, Option<Lane>, String)> = planned
            .iter()
            .map(|p| (p.doc.pod.clone(), p.doc.lane, p.doc.path.clone()))
            .collect();
        for p in &mut planned {
            let Some((_, at)) = indexed.get(&p.doc.id) else {
                continue;
            };
            let here = (p.doc.pod.clone(), p.doc.lane, p.doc.path.clone());
            if p.analysis.meta.is_some()
                && *at != here
                && !removed_ids.contains(&p.doc.id)
                && !reread.contains(at)
            {
                p.analysis.meta = None;
                p.analysis.issues.push(blocking(
                    &p.doc,
                    "duplicate_id",
                    "another indexed document already uses this id",
                ));
            }
        }

        // Supersession targets must exist once this batch commits.
        let mut known: HashSet<String> = existing
            .keys()
            .filter(|k| !removed_ids.contains(**k))
            .map(|k| (*k).clone())
            .collect();
        for p in &planned {
            if p.analysis.meta.is_none() {
                known.remove(&p.doc.id);
            } else {
                known.insert(p.doc.id.clone());
            }
        }
        loop {
            let mut changed = false;
            for p in &mut planned {
                let Some(m) = &p.analysis.meta else { continue };
                let dangling = [&m.supersedes, &m.superseded_by]
                    .into_iter()
                    .flatten()
                    .any(|t| !known.contains(t));
                if dangling {
                    known.remove(&p.doc.id);
                    p.analysis.meta = None;
                    p.analysis.issues.push(blocking(
                        &p.doc,
                        "supersession_unresolved",
                        "supersession target is not indexed",
                    ));
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        let tx = self.conn.transaction().map_err(s)?;
        tx.pragma_update(None, "defer_foreign_keys", "ON")
            .map_err(s)?;
        for m in &mounts {
            ensure_pod(&tx, &org, m).map_err(s)?;
        }
        for (_, id) in &removed {
            delete_doc(&tx, id).map_err(s)?;
            report.removed += 1;
        }
        let mut to_embed: Vec<(i64, String)> = Vec::new();
        // A rejected file drops the row at its own location only, never the
        // document that already holds its id elsewhere or was written in this batch.
        let mut written: HashSet<String> = HashSet::new();
        let owns = |written: &HashSet<String>, d: &Doc| {
            !written.contains(&d.id)
                && indexed
                    .get(&d.id)
                    .is_none_or(|(_, at)| *at == (d.pod.clone(), d.lane, d.path.clone()))
        };
        for p in &planned {
            let already = tx
                .query_row(
                    "SELECT 1 FROM kb_ingest_quarantine WHERE org_id = ?1 AND source_uri = ?2 AND content_sha256 = ?3",
                    params![org, p.source_uri, p.qsha],
                    |_| Ok(()),
                )
                .optional()
                .map_err(s)?
                .is_some();
            // `--full` re-checks a quarantined file: a duplicate id or dangling
            // supersession can be fixed elsewhere, and a file that now passes is
            // indexed, never deleted.
            if already && full && p.analysis.meta.is_some() {
                tx.execute(
                    "DELETE FROM kb_ingest_quarantine WHERE org_id = ?1 AND source_uri = ?2 AND content_sha256 = ?3",
                    params![org, p.source_uri, p.qsha],
                )
                .map_err(s)?;
            } else if already {
                report.skipped_quarantined += 1;
                if owns(&written, &p.doc) {
                    delete_doc(&tx, &p.doc.id).map_err(s)?;
                }
                continue;
            }
            let Some(meta) = &p.analysis.meta else {
                let (reason, detail) = p.analysis.quarantine().unwrap_or((
                    QuarantineReason::Malformed,
                    "document failed validation".into(),
                ));
                let detail: String = detail.chars().take(1000).collect();
                tx.execute(
                    "INSERT OR IGNORE INTO kb_ingest_quarantine (id, org_id, source_uri, content_sha256, reason, detail, byte_size)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![ids::new_id(), org, p.source_uri, p.qsha, reason.as_str(), detail, p.doc.text.len() as i64],
                )
                .map_err(s)?;
                if owns(&written, &p.doc) {
                    delete_doc(&tx, &p.doc.id).map_err(s)?;
                }
                report.quarantined += 1;
                continue;
            };
            written.insert(p.doc.id.clone());
            // A moved file keeps its id and bytes, but its old row was just deleted.
            let unchanged =
                !removed_ids.contains(&p.doc.id) && existing.get(&p.doc.id) == Some(&&p.doc.sha256);
            if unchanged && full_pods.contains(&p.doc.pod) {
                replace_edges(&tx, &org, &p.doc, &p.analysis).map_err(s)?;
                report.unchanged += 1;
                continue;
            }
            if unchanged {
                report.unchanged += 1;
                continue;
            }
            upsert_doc(&tx, &org, &p.doc, meta).map_err(s)?;
            tx.execute(
                "DELETE FROM kb_law_chunks_vec WHERE chunk_rowid IN (SELECT rowid FROM kb_law_chunks WHERE document_id = ?1)",
                [&p.doc.id],
            )
            .map_err(s)?;
            tx.execute(
                "DELETE FROM kb_law_chunks WHERE document_id = ?1",
                [&p.doc.id],
            )
            .map_err(s)?;
            let valid = validity_label(&meta.valid_from, &meta.valid_until);
            for c in &p.analysis.chunks {
                let anchor: String = c.anchor.chars().take(200).collect();
                tx.prepare_cached(
                    "INSERT INTO kb_law_chunks (id, org_id, document_id, lane, ord, heading_path, breadcrumb, anchor, body)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                )
                .and_then(|mut st| st.execute(params![
                        ids::chunk_id(&p.doc.id, c.ord),
                        org,
                        p.doc.id,
                        meta.lane.as_str(),
                        c.ord as i64,
                        serde_json::to_string(&c.heading_path).unwrap(),
                        c.breadcrumb,
                        anchor,
                        c.body
                    ]))
                .map_err(s)?;
                report.chunks += 1;
                if embedder.is_some() && meta.lane == Lane::Law {
                    let prefix = context_prefix(
                        &p.doc.pod,
                        &meta.doc_type,
                        meta.lifecycle.as_str(),
                        &valid,
                        &meta.title,
                        &c.breadcrumb,
                    );
                    to_embed.push((tx.last_insert_rowid(), format!("{prefix}\n{}", c.body)));
                }
            }
            replace_edges(&tx, &org, &p.doc, &p.analysis).map_err(s)?;
            report.indexed += 1;
        }

        if let Some(e) = embedder {
            for batch in to_embed.chunks(64) {
                let texts: Vec<String> = batch.iter().map(|(_, t)| t.clone()).collect();
                let vecs = e.embed(&texts)?;
                for ((rowid, _), v) in batch.iter().zip(vecs) {
                    tx.execute(
                        "INSERT OR REPLACE INTO kb_law_chunks_vec (chunk_rowid, embedding) VALUES (?1, ?2)",
                        params![rowid, f32_blob(&v)],
                    )
                    .map_err(s)?;
                    report.embedded += 1;
                }
            }
        }

        // Documents outside this batch whose supersession target just vanished.
        loop {
            let dangling: Vec<String> = {
                let mut st = tx
                    .prepare(
                        "SELECT d.id FROM kb_law_documents d
                         WHERE (d.supersedes IS NOT NULL AND NOT EXISTS (SELECT 1 FROM kb_law_documents t WHERE t.id = d.supersedes))
                            OR (d.superseded_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM kb_law_documents t WHERE t.id = d.superseded_by))",
                    )
                    .map_err(s)?;
                st.query_map([], |r| r.get(0))
                    .map_err(s)?
                    .collect::<Result<_, _>>()
                    .map_err(s)?
            };
            if dangling.is_empty() {
                break;
            }
            for id in dangling {
                delete_doc(&tx, &id).map_err(s)?;
                report.removed += 1;
            }
        }
        for slug in &detached {
            tx.execute(
                "DELETE FROM kb_ingest_quarantine WHERE org_id = ?1
                   AND (substr(source_uri, 1, length(?2)) = ?2 OR substr(source_uri, 1, length(?3)) = ?3)",
                params![org, format!("pod://{slug}/"), format!("file:{slug}/")],
            )
            .map_err(s)?;
            tx.execute(
                "DELETE FROM kb_pods WHERE org_id = ?1 AND slug = ?2",
                params![org, slug],
            )
            .map_err(s)?;
        }
        tx.commit().map_err(s)?;

        if let Some(p) = state_file {
            std::fs::write(p, serde_json::to_string(&next).unwrap()).map_err(|e| e.to_string())?;
        }
        Ok(report)
    }

    /// Open proposals targeting a document of pod `slug`.
    pub fn open_proposals_in(&self, slug: &str) -> rusqlite::Result<i64> {
        self.conn.query_row(
            "SELECT count(*) FROM kb_proposals pr JOIN kb_law_documents d ON d.id = pr.target_document_id
               JOIN kb_pods p ON p.id = d.pod_id WHERE p.slug = ?1 AND pr.status = 'open'",
            [slug],
            |r| r.get(0),
        )
    }

    /// Each indexed pod's stored kind.
    pub fn pod_kinds(&self) -> rusqlite::Result<BTreeMap<String, PodKind>> {
        let mut st = self.conn.prepare_cached("SELECT slug, kind FROM kb_pods")?;
        st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .map(|r| r.map(|(slug, k)| (slug, PodKind::parse(&k).unwrap_or(PodKind::Personal))))
            .collect()
    }

    fn pod_slugs(&self) -> rusqlite::Result<Vec<String>> {
        let mut st = self
            .conn
            .prepare("SELECT slug FROM kb_pods ORDER BY slug")?;
        st.query_map([], |r| r.get(0))?.collect()
    }

    /// Indexed documents per pod slug, for `pod list`.
    pub fn pod_document_counts(&self) -> rusqlite::Result<BTreeMap<String, i64>> {
        let mut st = self.conn.prepare(
            "SELECT p.slug, count(d.id) FROM kb_pods p LEFT JOIN kb_law_documents d ON d.pod_id = p.id GROUP BY p.slug",
        )?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
    }

    /// Read every file of `full_pods` plus `rels`, and work out which index rows
    /// they replace. Rows of `detached` pods all go. Unmounted or symlinked paths
    /// are never read; a symlinked path counts as gone.
    fn batch(
        &self,
        mounts: &[PodMount],
        single: bool,
        full_pods: &BTreeSet<String>,
        rels: Vec<String>,
        detached: &BTreeSet<String>,
    ) -> Result<Batch, String> {
        let mut docs = Vec::new();
        for m in mounts.iter().filter(|m| full_pods.contains(&m.slug)) {
            docs.extend(read_mount(m, single, &self.org_id)?.0);
        }
        let mut gone: HashSet<(String, Option<Lane>, String)> = HashSet::new();
        for rel in rels {
            let Some((pod, lane, path)) = locate_in(mounts, single, &rel) else {
                continue;
            };
            if full_pods.contains(&pod) || !kb_core::vault::is_markdown(Path::new(&rel)) {
                continue;
            }
            match resolve_in(mounts, single, &rel) {
                Ok((_, file)) => match std::fs::read_to_string(file) {
                    Ok(text) => docs.push(Doc::parse(rel, pod, lane, path, text, &self.org_id)),
                    Err(_) => {
                        gone.insert((pod, lane, path));
                    }
                },
                // Never follow a symlink: it could point at another pod or outside the vault.
                Err(RelError::Symlink(_)) => {
                    gone.insert((pod, lane, path));
                }
                Err(RelError::OutsidePods(_)) => {}
            }
        }
        let present: HashSet<&str> = docs.iter().map(|d| d.id.as_str()).collect();
        let touched: HashSet<(String, Option<Lane>, String)> = docs
            .iter()
            .map(|d| (d.pod.clone(), d.lane, d.path.clone()))
            .collect();
        let mut entries = Vec::new();
        let mut removed = Vec::new();
        for e in self.db_entries().map_err(|e| e.to_string())? {
            let key = (e.pod.clone(), e.lane, e.path.clone());
            let drop = detached.contains(&e.pod)
                || (full_pods.contains(&e.pod) && !present.contains(e.id.as_str()))
                || gone.contains(&key);
            if drop {
                removed.push((e.path.clone(), e.id.clone()));
            } else if !full_pods.contains(&e.pod) && !touched.contains(&key) {
                entries.push(e);
            }
        }
        entries.extend(docs.iter().map(Doc::entry));
        Ok(Batch {
            docs,
            removed,
            resolver: Resolver::new(entries),
        })
    }
}

/// A `--paths` argument as a vault-relative path. Absolute paths inside an
/// attached pod map to `<pod>/...`; anything else is relative to the vault root.
fn path_rel(root: &Path, mounts: &[PodMount], single: bool, x: &str) -> String {
    let p = Path::new(x);
    if p.is_absolute() {
        let canon = p
            .parent()
            .and_then(|d| d.canonicalize().ok())
            .zip(p.file_name())
            .map(|(d, f)| d.join(f));
        for m in mounts {
            for cand in [Some(p.to_path_buf()), canon.clone()].into_iter().flatten() {
                if let Ok(rest) = cand.strip_prefix(&m.root) {
                    let rest = rest.to_string_lossy().replace('\\', "/");
                    return if single {
                        rest
                    } else {
                        format!("{}/{rest}", m.slug)
                    };
                }
            }
        }
    }
    rel_of(root, p).trim_start_matches("./").to_string()
}

/// Read `m` in full, or only what git says changed since the recorded HEAD. A
/// pod read in full is new, moved, outside git, or forced by `--full`.
fn decide(
    m: &PodMount,
    single: bool,
    prev: Option<PodGitState>,
    force: bool,
) -> (Scan, PodGitState) {
    let root = m.root.to_string_lossy().to_string();
    let shown = |in_pod: &String| {
        if single {
            in_pod.clone()
        } else {
            format!("{}/{in_pod}", m.slug)
        }
    };
    let since = prev
        .as_ref()
        .filter(|p| !force && p.root == root)
        .and_then(|p| p.git_head.clone());
    if let Some(since) = since
        && let Some((head, mut changed, dirty)) = git_changes(&m.root, Some(&since))
    {
        changed.extend(prev.into_iter().flat_map(|p| p.dirty));
        let rels = changed.iter().map(shown).collect();
        let st = PodGitState {
            root,
            git_head: Some(head),
            dirty,
        };
        return (Scan::Changed(rels), st);
    }
    let (git_head, dirty) = match git_changes(&m.root, None) {
        Some((head, _, dirty)) => (Some(head), dirty),
        None => (None, Vec::new()),
    };
    (
        Scan::Full,
        PodGitState {
            root,
            git_head,
            dirty,
        },
    )
}

fn blocking(doc: &Doc, code: &'static str, msg: &str) -> kb_core::analyze::Issue {
    kb_core::analyze::Issue {
        path: doc.rel.clone(),
        line: 1,
        severity: kb_core::analyze::Severity::Error,
        code,
        message: msg.into(),
        blocks: Some(QuarantineReason::Malformed),
    }
}

pub fn validity_label(from: &Option<String>, until: &Option<String>) -> String {
    let d = |s: &Option<String>| s.as_deref().map(|x| x.get(..10).unwrap_or(x).to_string());
    match (d(from), d(until)) {
        (None, None) => "always".into(),
        (Some(a), None) => format!("from {a}"),
        (None, Some(b)) => format!("until {b}"),
        (Some(a), Some(b)) => format!("{a}..{b}"),
    }
}

pub fn f32_blob(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

/// Insert the pod, or bring its hub-resolved metadata up to date.
fn ensure_pod(tx: &rusqlite::Transaction, org: &str, m: &PodMount) -> rusqlite::Result<()> {
    tx.prepare_cached(
        "INSERT INTO kb_pods (id, org_id, slug, kind, title, description, pod_group) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(org_id, slug) DO UPDATE SET kind = excluded.kind, title = excluded.title,
           description = excluded.description, pod_group = excluded.pod_group",
    )?
    .execute(params![
        ids::pod_id(org, &m.slug),
        org,
        m.slug,
        m.kind.as_str(),
        m.title,
        m.description,
        m.group
    ])?;
    Ok(())
}

fn delete_doc(tx: &rusqlite::Transaction, id: &str) -> rusqlite::Result<()> {
    tx.execute("DELETE FROM kb_law_chunks_vec WHERE chunk_rowid IN (SELECT rowid FROM kb_law_chunks WHERE document_id = ?1)", [id])?;
    tx.execute("DELETE FROM kb_law_chunks WHERE document_id = ?1", [id])?;
    tx.execute("DELETE FROM kb_edges WHERE src_document_id = ?1", [id])?;
    tx.execute("DELETE FROM kb_law_documents WHERE id = ?1", [id])?;
    Ok(())
}

fn upsert_doc(
    tx: &rusqlite::Transaction,
    org: &str,
    doc: &Doc,
    m: &kb_core::model::DocMeta,
) -> rusqlite::Result<()> {
    // A different id at the same path (frontmatter id added or changed) is the old version.
    let stale: Vec<String> = {
        let mut st = tx.prepare_cached("SELECT id FROM kb_law_documents WHERE pod_id = ?1 AND lane = ?2 AND path = ?3 AND id <> ?4")?;
        st.query_map(params![m.pod_id, m.lane.as_str(), m.path, m.id], |r| {
            r.get(0)
        })?
        .collect::<Result<_, _>>()?
    };
    for id in stale {
        delete_doc(tx, &id)?;
    }
    let j = |v: &Vec<String>| serde_json::to_string(v).unwrap();
    tx.prepare_cached(
        "INSERT INTO kb_law_documents (id, org_id, pod_id, path, title, tldr, answers, aliases, type, lifecycle, lane, authority,
            scope, clearance, valid_from, valid_until, supersedes, superseded_by, governs_contracts, governs_symbols, evidence_refs, content_sha256)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
         ON CONFLICT (id) DO UPDATE SET pod_id = excluded.pod_id, path = excluded.path, title = excluded.title, tldr = excluded.tldr,
            answers = excluded.answers, aliases = excluded.aliases, type = excluded.type, lifecycle = excluded.lifecycle,
            lane = excluded.lane, authority = excluded.authority, scope = excluded.scope, clearance = excluded.clearance,
            valid_from = excluded.valid_from, valid_until = excluded.valid_until, supersedes = excluded.supersedes,
            superseded_by = excluded.superseded_by, governs_contracts = excluded.governs_contracts,
            governs_symbols = excluded.governs_symbols, evidence_refs = excluded.evidence_refs,
            content_sha256 = excluded.content_sha256, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )?
    .execute(params![
        m.id,
        org,
        m.pod_id,
        m.path,
        m.title,
        m.tldr,
        j(&m.answers),
        j(&m.aliases),
        m.doc_type,
        m.lifecycle.as_str(),
        m.lane.as_str(),
        m.authority,
        m.scope,
        m.clearance.as_str(),
        m.valid_from,
        m.valid_until,
        m.supersedes,
        m.superseded_by,
        j(&m.governs_contracts),
        j(&m.governs_symbols),
        j(&m.evidence_refs),
        doc.sha256
    ])?;
    Ok(())
}

fn replace_edges(
    tx: &rusqlite::Transaction,
    org: &str,
    doc: &Doc,
    a: &Analysis,
) -> rusqlite::Result<()> {
    tx.prepare_cached("DELETE FROM kb_edges WHERE src_document_id = ?1")?
        .execute([&doc.id])?;
    let Some(src) = doc.uri() else { return Ok(()) };
    let mut st = tx.prepare_cached(
        "INSERT OR IGNORE INTO kb_edges (id, org_id, src_document_id, src_uri, dst_uri, kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for (kind, dst) in &a.edges {
        st.execute(params![
            ids::derived_id(&["edge", &doc.id, dst, kind.as_str()]),
            org,
            doc.id,
            src,
            dst,
            kind.as_str()
        ])?;
    }
    let _ = EdgeKind::ALL;
    Ok(())
}
