//! Per-document checks shared by `lint` and `index`: one pass yields the
//! contract metadata, the edges to store, and every issue found.

use crate::chunk::{ChunkDraft, chunk_sections};
use crate::model::{Clearance, DocMeta, EdgeKind, Lifecycle, PodKind, QuarantineReason};
use crate::patterns::{DOC_TYPE, SCOPE, UUIDV7, find_personal_path, find_raw_secret};
use crate::pod_uri::{PodKinds, PodUri};
use crate::time_fmt::normalize_date;
use crate::vault::{Doc, Resolver};
use regex::Regex;
use serde::Serialize;
use serde_yaml::Value;
use std::sync::LazyLock;

pub const MAX_DOCUMENT_BYTES: usize = 262_144;
pub const MAX_CHUNK_BYTES: usize = 32_768;
pub const APPEND_LOG_BYTES: usize = 15 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Issue {
    pub path: String,
    pub line: usize,
    pub severity: Severity,
    pub code: &'static str,
    pub message: String,
    #[serde(skip)]
    pub blocks: Option<QuarantineReason>,
}

#[derive(Debug, Clone)]
pub struct Analysis {
    pub meta: Option<DocMeta>,
    pub chunks: Vec<ChunkDraft>,
    pub edges: Vec<(EdgeKind, String)>,
    /// Resolver indexes this document links to (wikilinks and edges).
    pub outbound: Vec<usize>,
    pub issues: Vec<Issue>,
}

impl Analysis {
    /// The first blocking reason in contract order, if any.
    pub fn quarantine(&self) -> Option<(QuarantineReason, String)> {
        QuarantineReason::ALL.iter().find_map(|r| {
            self.issues
                .iter()
                .find(|i| i.blocks == Some(*r))
                .map(|i| (*r, format!("{}: {}", i.code, i.message)))
        })
    }
}

static ZOMBIE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?im)^[ \t>*_]*(status[ \t]*:[ \t]*\**[ \t]*)?(superseded|deprecated|obsolete)\b|\b(this|the)[ \t]+(page|doc|document|decision|policy|note|runbook|spec|adr)[ \t]+(is|has[ \t]+been|was)[ \t]+(now[ \t]+)?(superseded|deprecated|retired|obsolete|replaced)\b",
    )
    .unwrap()
});
static DATED_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^#{1,6}[ \t]+[^\n]*\b\d{4}-\d{2}-\d{2}\b").unwrap());
static FIRST_H1: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^#[ \t]+(.+?)[ \t#]*\r?$").unwrap());

struct Ctx<'a> {
    doc: &'a Doc,
    issues: Vec<Issue>,
}

impl Ctx<'_> {
    fn push(
        &mut self,
        line: usize,
        severity: Severity,
        code: &'static str,
        message: String,
        blocks: Option<QuarantineReason>,
    ) {
        self.issues.push(Issue {
            path: self.doc.rel.clone(),
            line,
            severity,
            code,
            message,
            blocks,
        });
    }
    fn err(&mut self, code: &'static str, message: String, blocks: Option<QuarantineReason>) {
        self.push(1, Severity::Error, code, message, blocks);
    }
    fn schema(&mut self, message: String) {
        self.err("schema", message, Some(QuarantineReason::Malformed));
    }
}

fn str_field(front: &serde_yaml::Mapping, key: &str) -> Result<Option<String>, String> {
    match front.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(Value::Number(n)) => Ok(Some(n.to_string())),
        Some(Value::Bool(b)) => Ok(Some(b.to_string())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn list_field(front: &serde_yaml::Mapping, key: &str) -> Result<Vec<String>, String> {
    match front.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(s)) => Ok(vec![s.clone()]),
        Some(Value::Sequence(items)) => items
            .iter()
            .map(|v| match v {
                Value::String(s) => Ok(s.clone()),
                Value::Number(n) => Ok(n.to_string()),
                _ => Err(format!("{key} must be a list of strings")),
            })
            .collect(),
        Some(_) => Err(format!("{key} must be a list of strings")),
    }
}

fn strip_link(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix("[[")
        .and_then(|x| x.strip_suffix("]]"))
        .map_or(s, |inner| {
            let end = inner.find(['|', '#']).unwrap_or(inner.len());
            inner[..end].trim_end_matches('\\')
        })
}

/// `kinds` are the hub's pod kinds (see [`crate::config::Config::pod_kinds`]); they decide `pod_boundary`.
pub fn analyze(doc: &Doc, org_id: &str, resolver: &Resolver, kinds: &PodKinds) -> Analysis {
    let mut cx = Ctx {
        doc,
        issues: Vec::new(),
    };
    let mut edges: Vec<(EdgeKind, String)> = Vec::new();
    let mut outbound = Vec::new();
    let src_uri = doc.uri();
    let body = doc.body();

    if doc.lane.is_none() {
        cx.err(
            "path_invalid",
            "file is not under law/ or evidence/".into(),
            Some(QuarantineReason::Malformed),
        );
    } else if src_uri.is_none() {
        cx.err(
            "path_invalid",
            format!("path {:?} is not a lowercase kb path", doc.path),
            Some(QuarantineReason::Malformed),
        );
    }
    if let Some(e) = &doc.front_error {
        cx.err(
            "frontmatter_invalid",
            e.clone(),
            Some(QuarantineReason::Malformed),
        );
    }

    let chunks = chunk_sections(body);
    if body.len() > MAX_DOCUMENT_BYTES {
        cx.err(
            "oversized",
            format!(
                "document is {} bytes; limit is {MAX_DOCUMENT_BYTES}",
                body.len()
            ),
            Some(QuarantineReason::Oversized),
        );
    }
    if let Some(c) = chunks.iter().find(|c| c.body.len() > MAX_CHUNK_BYTES) {
        cx.err(
            "oversized",
            format!("section {} exceeds {MAX_CHUNK_BYTES} bytes", c.ord),
            Some(QuarantineReason::Oversized),
        );
    }
    if chunks.is_empty() {
        cx.schema("document has no body text".into());
    }
    if let Some(kind) = find_raw_secret(&doc.text) {
        cx.err(
            "raw_secret",
            format!("found a {kind}; value withheld"),
            Some(QuarantineReason::RawSecret),
        );
    }
    if find_personal_path(&doc.text) {
        cx.err(
            "personal_path",
            "found a home-directory path".into(),
            Some(QuarantineReason::PersonalPath),
        );
    }

    let check_link = |cx: &mut Ctx, dst_pod: &str, line: usize, what: &str| -> bool {
        if kinds.link_allowed(&doc.pod, dst_pod) {
            return true;
        }
        cx.push(
            line,
            Severity::Error,
            "pod_boundary",
            format!("{what} crosses from {} to {dst_pod}", doc.pod),
            Some(QuarantineReason::PodBoundary),
        );
        false
    };

    // Wikilinks.
    for l in &doc.links {
        match resolver.resolve(&doc.pod, doc.lane, &l.target) {
            None => cx.push(
                l.line,
                Severity::Error,
                "broken_link",
                format!("[[{}]] does not resolve", l.target),
                None,
            ),
            Some(r) => {
                if r.ambiguous {
                    cx.push(
                        l.line,
                        Severity::Warning,
                        "ambiguous_link",
                        format!("[[{}]] matches several documents", l.target),
                        None,
                    );
                }
                let dst = &resolver.entries[r.idx];
                if check_link(&mut cx, &dst.pod, l.line, "wikilink") {
                    outbound.push(r.idx);
                    if !l.in_frontmatter
                        && let Some(u) = dst.uri()
                    {
                        edges.push((EdgeKind::Cites, u));
                    }
                }
            }
        }
    }

    // Frontmatter `edges:`.
    if let Some(v) = doc.front.get("edges") {
        let items = v.as_sequence().cloned().unwrap_or_default();
        if !v.is_sequence() && !v.is_null() {
            cx.schema("edges must be a list of {kind, to}".into());
        }
        let mut seen = std::collections::HashSet::new();
        for it in items {
            let (Some(kind_raw), Some(to_raw)) = (
                it.get("kind").and_then(Value::as_str),
                it.get("to").and_then(Value::as_str),
            ) else {
                cx.schema("each edge needs string kind and to".into());
                continue;
            };
            let Some(kind) = EdgeKind::parse(&kind_raw.trim().to_lowercase()) else {
                cx.schema(format!(
                    "edge kind {kind_raw:?} is not one of cites|supersedes|governs|evidence|related"
                ));
                continue;
            };
            let target = strip_link(to_raw);
            let canonical = canonical_ref(to_raw);
            if kind_raw != kind.as_str() || to_raw != canonical {
                cx.push(
                    1,
                    Severity::Warning,
                    "edge_unnormalized",
                    format!("edge {kind_raw}: {to_raw:?} should be {kind}: {canonical:?}"),
                    None,
                );
            }
            let dst = match resolver.resolve(&doc.pod, doc.lane, target) {
                Some(r) => {
                    let e = &resolver.entries[r.idx];
                    if !check_link(&mut cx, &e.pod, 1, "edge") {
                        continue;
                    }
                    outbound.push(r.idx);
                    e.uri()
                }
                None => match PodUri::parse(target) {
                    Some(u) => {
                        cx.push(
                            1,
                            Severity::Warning,
                            "unresolved_uri",
                            format!("edge target {target} is not in this vault"),
                            None,
                        );
                        if !check_link(&mut cx, &u.pod, 1, "edge") {
                            continue;
                        }
                        Some(u.to_string())
                    }
                    None => {
                        cx.push(
                            1,
                            Severity::Error,
                            "broken_link",
                            format!("edge target {target:?} does not resolve"),
                            None,
                        );
                        None
                    }
                },
            };
            if let Some(d) = dst {
                if !seen.insert((kind, d.clone())) {
                    cx.push(
                        1,
                        Severity::Warning,
                        "edge_duplicate",
                        format!("duplicate edge {kind} -> {d}"),
                        None,
                    );
                }
                edges.push((kind, d));
            }
        }
    }

    let meta = build_meta(&mut cx, org_id, resolver, kinds, &mut edges, &mut outbound);

    if let Some(m) = &meta
        && m.lifecycle == Lifecycle::Active
    {
        let code = crate::links::code_ranges(body);
        if let Some(z) = ZOMBIE
            .find_iter(body)
            .find(|z| !code.iter().any(|r| r.contains(&z.start())))
        {
            let line = crate::frontmatter::line_of(&doc.text, doc.split.body.start + z.start());
            cx.push(
                line,
                Severity::Error,
                "zombie_active",
                "lifecycle is active but the body says it is superseded or deprecated".into(),
                None,
            );
        }
    }
    let dated = DATED_HEADER.find_iter(body).count();
    if dated >= 2 && doc.text.len() > APPEND_LOG_BYTES {
        cx.push(
            1,
            Severity::Warning,
            "append_log_bloat",
            format!(
                "{dated} dated headers in {} bytes; split the log",
                doc.text.len()
            ),
            None,
        );
    }

    edges.sort();
    edges.dedup();
    if let Some(src) = &src_uri {
        edges.retain(|(_, d)| d != src);
    }
    outbound.sort_unstable();
    outbound.dedup();
    let meta = if cx.issues.iter().any(|i| i.blocks.is_some()) {
        None
    } else {
        meta
    };
    Analysis {
        meta,
        chunks,
        edges,
        outbound,
        issues: cx.issues,
    }
}

/// `(dated headers, supersession phrases outside code)` in a document body.
pub fn gap_counts(doc: &Doc) -> (usize, usize) {
    let body = doc.body();
    let code = crate::links::code_ranges(body);
    let zombie = ZOMBIE
        .find_iter(body)
        .filter(|z| !code.iter().any(|r| r.contains(&z.start())))
        .count();
    (DATED_HEADER.find_iter(body).count(), zombie)
}

/// `[[stem]]` / `pod://…` canonical spelling of an edge target.
pub fn canonical_ref(raw: &str) -> String {
    let t = raw.trim();
    if t.starts_with("pod://") {
        return t.to_lowercase();
    }
    let inner = strip_link(t).trim().to_lowercase();
    let inner = inner.strip_suffix(".md").unwrap_or(&inner).to_string();
    format!("[[{inner}]]")
}

fn build_meta(
    cx: &mut Ctx,
    org_id: &str,
    resolver: &Resolver,
    kinds: &PodKinds,
    edges: &mut Vec<(EdgeKind, String)>,
    outbound: &mut Vec<usize>,
) -> Option<DocMeta> {
    let doc = cx.doc;
    let f = &doc.front;
    let mut ok = true;
    let mut get = |cx: &mut Ctx, key: &str| match str_field(f, key) {
        Ok(v) => v.map(|s| s.trim().to_string()),
        Err(e) => {
            cx.schema(e);
            ok = false;
            None
        }
    };
    let id_raw = get(cx, "id");
    let title = get(cx, "title");
    let tldr = get(cx, "tldr").unwrap_or_default();
    let doc_type = get(cx, "type");
    let lifecycle_raw = get(cx, "lifecycle");
    let lane_raw = get(cx, "lane");
    let authority = get(cx, "authority");
    let scope = get(cx, "scope").unwrap_or_else(|| "company".into());
    let clearance_raw = get(cx, "clearance");
    let valid_from_raw = get(cx, "valid_from");
    let valid_until_raw = get(cx, "valid_until");
    let supersedes_raw = get(cx, "supersedes");
    let superseded_by_raw = get(cx, "superseded_by");
    let mut lists =
        |cx: &mut Ctx, key: &str, max_items: usize, max_len: usize| match list_field(f, key) {
            Ok(v) => {
                let v: Vec<String> = v.into_iter().map(|s| s.trim().to_string()).collect();
                if v.len() > max_items
                    || v.iter()
                        .any(|s| s.is_empty() || s.chars().count() > max_len)
                {
                    cx.schema(format!(
                        "{key}: at most {max_items} items of 1..{max_len} characters"
                    ));
                    ok = false;
                }
                v
            }
            Err(e) => {
                cx.schema(e);
                ok = false;
                Vec::new()
            }
        };
    let answers = lists(cx, "answers", 50, 500);
    let aliases = lists(cx, "aliases", 50, 200);
    let governs_contracts = lists(cx, "governs_contracts", 100, 200);
    let governs_symbols = lists(cx, "governs_symbols", 100, 200);
    let evidence_refs = lists(cx, "evidence_refs", 100, 600);

    if let Some(id) = &id_raw
        && !UUIDV7.is_match(&id.to_lowercase())
    {
        cx.schema("id must be a UUIDv7".into());
        ok = false;
    }
    let title = title
        .or_else(|| {
            FIRST_H1
                .captures(doc.body())
                .map(|c| c[1].trim().to_string())
        })
        .unwrap_or_else(|| crate::vault::stem_of(&doc.path).to_string());
    if title.is_empty() || title.chars().count() > 300 {
        cx.schema("title must be 1..300 characters".into());
        ok = false;
    }
    if tldr.chars().count() > 500 {
        cx.schema("tldr is longer than 500 characters".into());
        ok = false;
    }
    let doc_type = match doc_type {
        Some(t) if DOC_TYPE.is_match(&t) => t,
        Some(t) => {
            cx.schema(format!(
                "type {t:?} must match {}",
                crate::patterns::DOC_TYPE_RE
            ));
            ok = false;
            t
        }
        None => {
            cx.schema("type is required".into());
            ok = false;
            String::new()
        }
    };
    let lifecycle = match lifecycle_raw.as_deref() {
        None => Lifecycle::Draft,
        Some(s) => Lifecycle::parse(s).unwrap_or_else(|| {
            cx.schema(format!(
                "lifecycle {s:?} is not draft|proposed|active|superseded|retired"
            ));
            ok = false;
            Lifecycle::Draft
        }),
    };
    if let (Some(l), Some(dir)) = (lane_raw.as_deref(), doc.lane)
        && l != dir.as_str()
    {
        cx.schema(format!("lane {l:?} disagrees with the {dir}/ directory"));
        ok = false;
    }
    let authority = authority.unwrap_or_default();
    if authority.is_empty() || authority.chars().count() > 128 {
        cx.schema("authority is required (1..128 characters)".into());
        ok = false;
    }
    if !SCOPE.is_match(&scope) {
        cx.schema(format!(
            "scope {scope:?} must be company, team:<id> or personal:<id>"
        ));
        ok = false;
    } else if scope.starts_with("personal:") && kinds.of(&doc.pod) != PodKind::Personal {
        cx.err(
            "pod_boundary",
            "personal scope outside a personal pod".into(),
            Some(QuarantineReason::PodBoundary),
        );
    }
    let clearance = match clearance_raw.as_deref() {
        None => Clearance::General,
        Some(s) => Clearance::parse(s).unwrap_or_else(|| {
            cx.schema(format!(
                "clearance {s:?} is not general|confidential|restricted"
            ));
            ok = false;
            Clearance::General
        }),
    };
    let mut date = |cx: &mut Ctx, key: &str, raw: Option<String>| {
        raw.and_then(|s| {
            normalize_date(&s).or_else(|| {
                cx.schema(format!("{key} {s:?} is not an ISO date or datetime"));
                ok = false;
                None
            })
        })
    };
    let valid_from = date(cx, "valid_from", valid_from_raw);
    let valid_until = date(cx, "valid_until", valid_until_raw);
    if let (Some(a), Some(b)) = (&valid_from, &valid_until)
        && b <= a
    {
        cx.schema("valid_until must be after valid_from".into());
        ok = false;
    }
    for r in &evidence_refs {
        match PodUri::parse(r) {
            None => {
                cx.schema(format!("evidence_refs entry {r:?} is not a pod:// URI"));
                ok = false;
            }
            Some(u) => {
                if !kinds.link_allowed(&doc.pod, &u.pod) {
                    cx.err(
                        "pod_boundary",
                        "evidence_refs link across a forbidden pod boundary".into(),
                        Some(QuarantineReason::PodBoundary),
                    );
                } else {
                    edges.push((EdgeKind::Evidence, u.to_string()));
                }
            }
        }
    }

    let mut supersession =
        |cx: &mut Ctx, key: &'static str, raw: Option<String>| -> Option<String> {
            let raw = raw?;
            let target = strip_link(&raw).to_string();
            match resolver.resolve(&doc.pod, doc.lane, &target) {
                Some(r) => {
                    let e = &resolver.entries[r.idx];
                    if !kinds.link_allowed(&doc.pod, &e.pod) {
                        cx.err(
                            "pod_boundary",
                            format!("{key} crosses from {} to {}", doc.pod, e.pod),
                            Some(QuarantineReason::PodBoundary),
                        );
                        return None;
                    }
                    outbound.push(r.idx);
                    if key == "supersedes"
                        && let Some(u) = e.uri()
                    {
                        edges.push((EdgeKind::Supersedes, u));
                    }
                    Some(e.id.clone())
                }
                None => {
                    cx.err(
                        "supersession_unresolved",
                        format!("{key} {raw:?} does not resolve to a document"),
                        Some(QuarantineReason::Malformed),
                    );
                    None
                }
            }
        };
    let supersedes = supersession(cx, "supersedes", supersedes_raw);
    let superseded_by = supersession(cx, "superseded_by", superseded_by_raw);

    if (lifecycle == Lifecycle::Superseded) != superseded_by.is_some()
        && !cx
            .issues
            .iter()
            .any(|i| i.code == "supersession_unresolved")
    {
        cx.err(
            "lifecycle_conflict",
            "lifecycle must be superseded exactly when superseded_by is set".into(),
            Some(QuarantineReason::Malformed),
        );
    }
    if supersedes.as_deref() == Some(&doc.id) || superseded_by.as_deref() == Some(&doc.id) {
        cx.schema("a document cannot supersede itself".into());
        ok = false;
    }
    let lane = doc.lane?;
    if !ok || !doc.path_ok() {
        return None;
    }
    Some(DocMeta {
        id: doc.id.clone(),
        pod_id: crate::ids::pod_id(org_id, &doc.pod),
        path: doc.path.clone(),
        title,
        tldr,
        answers,
        aliases,
        doc_type,
        lifecycle,
        lane,
        authority,
        scope,
        clearance,
        valid_from,
        valid_until,
        supersedes,
        superseded_by,
        governs_contracts,
        governs_symbols,
        evidence_refs,
    })
}
