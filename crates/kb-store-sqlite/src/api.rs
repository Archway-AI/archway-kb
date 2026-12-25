//! Request and response shapes from `packages/kb-contract/src/tools.ts`, field
//! for field. Unknown input fields are rejected, as with `z.strictObject`.

use kb_core::model::{
    Clearance, DeclineCode, DocMeta, EdgeKind, Intent, Lane, Lifecycle, QuarantineReason,
};
use kb_core::patterns::{DOC_TYPE, POD_SLUG, SCOPE, UUIDV7};
use kb_core::pod_uri::PodUri;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KbError {
    BadRequest(String),
    Unauthorized,
    /// Authenticated, but the principal lacks the capability (`can_decide`, `can_debug`).
    Forbidden,
    /// The write would land in a pod attached `read_only`. Answers 403 `forbidden`.
    ReadOnly(String),
    NotFound,
    Conflict(String),
    Internal(String),
    /// `pods/attach` saved and mounted the pod, but its first index failed.
    /// The mount stays; the operator re-indexes or detaches.
    AttachIndexFailed(String),
}

impl KbError {
    pub fn code(&self) -> &'static str {
        match self {
            KbError::BadRequest(_) => "invalid_request",
            KbError::Unauthorized => "unauthorized",
            KbError::Forbidden | KbError::ReadOnly(_) => "forbidden",
            KbError::NotFound => "not_found",
            KbError::Conflict(_) => "conflict",
            KbError::Internal(_) => "internal",
            KbError::AttachIndexFailed(_) => "attach_index_failed",
        }
    }
    pub fn message(&self) -> String {
        match self {
            KbError::BadRequest(m)
            | KbError::Conflict(m)
            | KbError::Internal(m)
            | KbError::ReadOnly(m)
            | KbError::AttachIndexFailed(m) => m.clone(),
            KbError::Unauthorized => "missing or invalid credentials".into(),
            KbError::Forbidden => "this principal may not do that".into(),
            KbError::NotFound => "not found".into(),
        }
    }
    /// `KbError` from the contract: `{ error: { code, message } }`.
    pub fn body(&self) -> serde_json::Value {
        serde_json::json!({ "error": { "code": self.code(), "message": self.message() } })
    }
}

impl From<rusqlite::Error> for KbError {
    fn from(e: rusqlite::Error) -> Self {
        KbError::Internal(e.to_string())
    }
}

pub type KbResult<T> = Result<T, KbError>;

fn bad<T>(m: impl Into<String>) -> KbResult<T> {
    Err(KbError::BadRequest(m.into()))
}

fn trimmed(s: &str, field: &str, min: usize, max: usize) -> KbResult<String> {
    let t = s.trim().to_string();
    let n = t.chars().count();
    if n < min || n > max {
        return bad(format!("{field} must be {min}..{max} characters"));
    }
    Ok(t)
}

fn as_of_ok(a: &Option<String>) -> KbResult<()> {
    match a {
        Some(s) if kb_core::time_fmt::parse_iso(s).is_none() => {
            bad("as_of must be an ISO 8601 datetime with offset")
        }
        _ => Ok(()),
    }
}

/// `DocRef`: a UUIDv7 (any case) or a pod:// URI.
pub fn doc_ref_ok(r: &str) -> KbResult<String> {
    let l = r.trim().to_lowercase();
    if UUIDV7.is_match(&l) {
        return Ok(l);
    }
    if PodUri::parse(r).is_some() {
        return Ok(r.to_string());
    }
    bad("ref must be a UUIDv7 or pod:// URI")
}

fn d_both() -> Intent {
    Intent::Both
}
fn d_law() -> Intent {
    Intent::Law
}
fn d_limit() -> u32 {
    10
}
fn d_budget() -> u32 {
    4000
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KbSearchInput {
    pub query: String,
    #[serde(default = "d_both")]
    pub intent: Intent,
    pub as_of: Option<String>,
    pub pods: Option<Vec<String>>,
    pub types: Option<Vec<String>>,
    #[serde(default = "d_limit")]
    pub limit: u32,
}

impl KbSearchInput {
    pub fn validate(mut self) -> KbResult<Self> {
        self.query = trimmed(&self.query, "query", 1, 1000)?;
        as_of_ok(&self.as_of)?;
        if !(1..=50).contains(&self.limit) {
            return bad("limit must be 1..50");
        }
        if let Some(p) = &self.pods
            && (p.len() > 20 || p.iter().any(|s| s.len() > 64 || !POD_SLUG.is_match(s)))
        {
            return bad("pods must be up to 20 pod slugs");
        }
        if let Some(t) = &self.types
            && (t.len() > 20 || t.iter().any(|s| !DOC_TYPE.is_match(s)))
        {
            return bad("types must be up to 20 document types");
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct KbSearchHit {
    pub document_id: String,
    pub chunk_id: String,
    pub uri: String,
    pub title: String,
    pub breadcrumb: String,
    pub anchor: String,
    pub snippet: String,
    pub lane: Lane,
    pub lifecycle: Lifecycle,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbSearchOutput {
    pub contract: &'static str,
    pub as_of: String,
    pub hits: Vec<KbSearchHit>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KbReadInput {
    #[serde(rename = "ref")]
    pub doc_ref: String,
    pub as_of: Option<String>,
    pub anchor: Option<String>,
}

impl KbReadInput {
    pub fn validate(mut self) -> KbResult<Self> {
        self.doc_ref = doc_ref_ok(&self.doc_ref)?;
        as_of_ok(&self.as_of)?;
        if self
            .anchor
            .as_ref()
            .is_some_and(|a| a.chars().count() > 200)
        {
            return bad("anchor must be at most 200 characters");
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct KbSection {
    pub chunk_id: String,
    pub ord: i64,
    pub breadcrumb: String,
    pub anchor: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbReadOutput {
    pub contract: &'static str,
    pub uri: String,
    pub document: DocMeta,
    pub sections: Vec<KbSection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KbContextInput {
    pub task: String,
    #[serde(default = "d_law")]
    pub intent: Intent,
    pub as_of: Option<String>,
    #[serde(default = "d_budget")]
    pub token_budget: u32,
    pub governs_contracts: Option<Vec<String>>,
    pub governs_symbols: Option<Vec<String>>,
}

impl KbContextInput {
    pub fn validate(mut self) -> KbResult<Self> {
        self.task = trimmed(&self.task, "task", 1, 4000)?;
        as_of_ok(&self.as_of)?;
        if !(256..=32_000).contains(&self.token_budget) {
            return bad("token_budget must be 256..32000");
        }
        for (name, l) in [
            ("governs_contracts", &self.governs_contracts),
            ("governs_symbols", &self.governs_symbols),
        ] {
            if l.as_ref().is_some_and(|v| {
                v.len() > 50 || v.iter().any(|s| s.is_empty() || s.chars().count() > 200)
            }) {
                return bad(format!(
                    "{name} must be up to 50 strings of 1..200 characters"
                ));
            }
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    GovernsContract,
    GovernsSymbol,
    Search,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbContextItem {
    pub document_id: String,
    pub chunk_id: String,
    pub uri: String,
    pub breadcrumb: String,
    pub lane: Lane,
    pub text: String,
    pub why: Why,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbContextOutput {
    pub contract: &'static str,
    pub hydration_id: String,
    pub as_of: String,
    pub token_budget: u32,
    pub tokens_used: u32,
    pub items: Vec<KbContextItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KbProposeUpdateInput {
    pub target: Option<String>,
    pub title: Option<String>,
    pub proposed_markdown: String,
    pub rationale: String,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
}

impl KbProposeUpdateInput {
    pub fn validate(mut self) -> KbResult<Self> {
        if let Some(t) = &self.target {
            self.target = Some(doc_ref_ok(t)?);
        }
        if let Some(t) = &self.title {
            self.title = Some(trimmed(t, "title", 1, 300)?);
        }
        if self.proposed_markdown.is_empty() || self.proposed_markdown.chars().count() > 262_144 {
            return bad("proposed_markdown must be 1..262144 characters");
        }
        self.rationale = trimmed(&self.rationale, "rationale", 1, 4000)?;
        if self.evidence_refs.len() > 100
            || self
                .evidence_refs
                .iter()
                .any(|r| PodUri::parse(r).is_none())
        {
            return bad("evidence_refs must be up to 100 pod:// URIs");
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    Open,
    Accepted,
    Declined,
    Withdrawn,
}

impl ProposalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ProposalStatus::Open => "open",
            ProposalStatus::Accepted => "accepted",
            ProposalStatus::Declined => "declined",
            ProposalStatus::Withdrawn => "withdrawn",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(s.into())).ok()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct KbProposeUpdateOutput {
    pub contract: &'static str,
    pub proposal_id: String,
    pub status: ProposalStatus,
    pub decline_code: Option<DeclineCode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PrincipalLens {
    pub principal: String,
    pub scopes: Vec<String>,
    pub clearance: Clearance,
}

impl PrincipalLens {
    pub fn validate(&self) -> KbResult<()> {
        if self.principal.is_empty() || self.principal.chars().count() > 200 {
            return bad("lens.principal must be 1..200 characters");
        }
        if self.scopes.is_empty()
            || self.scopes.len() > 50
            || self.scopes.iter().any(|s| !SCOPE.is_match(s))
        {
            return bad("lens.scopes must be 1..50 scopes");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DebugSearchRequest {
    pub query: String,
    #[serde(default = "d_both")]
    pub intent: Intent,
    pub as_of: Option<String>,
    pub pods: Option<Vec<String>>,
    pub types: Option<Vec<String>>,
    #[serde(default = "d_limit")]
    pub limit: u32,
    pub lens: Option<PrincipalLens>,
}

impl DebugSearchRequest {
    pub fn split(self) -> KbResult<(KbSearchInput, Option<PrincipalLens>)> {
        if let Some(l) = &self.lens {
            l.validate()?;
        }
        let input = KbSearchInput {
            query: self.query,
            intent: self.intent,
            as_of: self.as_of,
            pods: self.pods,
            types: self.types,
            limit: self.limit,
        }
        .validate()?;
        Ok((input, self.lens))
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct StageScore {
    pub rank: u32,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Stages {
    pub bm25: Option<StageScore>,
    pub trigram: Option<StageScore>,
    pub dense: Option<StageScore>,
    pub rrf: StageScore,
    pub rerank: Option<StageScore>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DebugSearchHit {
    #[serde(flatten)]
    pub hit: KbSearchHit,
    pub stages: Stages,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct Filtered {
    pub clearance: u32,
    pub scope: u32,
    pub lifecycle: u32,
    pub validity: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct DebugSearchResponse {
    pub contract: &'static str,
    pub as_of: String,
    pub lens: PrincipalLens,
    pub hits: Vec<DebugSearchHit>,
    pub filtered: Filtered,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbBase {
    pub id: String,
    pub slug: String,
    pub kind: kb_core::model::PodKind,
    pub title: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub document_count: u32,
}

/// One row of `GET /v1/kb/docs`: metadata plus the gap counts Studio ranks on.
#[derive(Debug, Clone, Serialize)]
pub struct KbDocSummary {
    pub uri: String,
    pub document: DocMeta,
    pub size_bytes: u64,
    pub dated_headers: u32,
    pub supersession_phrases: u32,
    pub broken_links: u32,
    pub unnormalized_edges: u32,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbDocList {
    pub contract: &'static str,
    pub docs: Vec<KbDocSummary>,
}

/// `GET /v1/kb/docs/{id}/raw`: the source file exactly as it was indexed.
#[derive(Debug, Clone, Serialize)]
pub struct KbRawDocument {
    pub contract: &'static str,
    pub id: String,
    pub uri: String,
    pub content_sha256: String,
    pub markdown: String,
}

/// `POST /v1/kb/rename/preview` body.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KbRenamePreviewInput {
    pub from_uri: String,
    pub to_uri: String,
}

/// One rewritten line in a referring document the caller may see.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KbRenameChange {
    pub uri: String,
    pub title: String,
    /// 1-based line in the file as it is now.
    pub line: u32,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbRenamePreview {
    pub contract: &'static str,
    pub from_uri: String,
    pub to_uri: String,
    pub total_rewrites: u32,
    pub affected_files: u32,
    pub changes: Vec<KbRenameChange>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbBasesResponse {
    pub contract: &'static str,
    pub bases: Vec<KbBase>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbGraphNode {
    pub id: String,
    pub uri: String,
    pub title: String,
    pub lane: Lane,
    pub lifecycle: Lifecycle,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbGraphEdge {
    pub src_document_id: String,
    pub src_uri: String,
    pub dst_uri: String,
    pub kind: EdgeKind,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbGraphResponse {
    pub contract: &'static str,
    pub root: String,
    pub nodes: Vec<KbGraphNode>,
    pub edges: Vec<KbGraphEdge>,
}

/// One document in `GET /v1/kb/graph`, with its degree over the visible edges.
#[derive(Debug, Clone, Serialize)]
pub struct KbVaultGraphNode {
    pub id: String,
    pub uri: String,
    pub pod: String,
    pub title: String,
    pub lane: Lane,
    pub lifecycle: Lifecycle,
    pub doc_type: String,
    pub inbound_count: u32,
    pub outbound_count: u32,
}

/// `GET /v1/kb/graph`: every document the lens may see (up to `limit`, highest
/// degree first) and only the edges between returned documents.
#[derive(Debug, Clone, Serialize)]
pub struct KbVaultGraphResponse {
    pub contract: &'static str,
    pub total_nodes: u32,
    pub truncated: bool,
    pub nodes: Vec<KbVaultGraphNode>,
    pub edges: Vec<KbGraphEdge>,
    /// Present only for `include_unresolved=1`, so the default body is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved: Option<Vec<KbUnresolvedLink>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved_truncated: Option<bool>,
}

/// Why a link from a returned document has no visible target. A caller without
/// the operator capability only ever gets `Unresolved`, so a target outside its
/// lens reads exactly like one that does not exist.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnresolvedReason {
    Unresolved,
    /// Operator only: no document or quarantined file holds the URI.
    Dangling,
    /// Operator only: a document holds the URI but the caller's lens excludes it.
    Hidden,
    /// Operator only: the file was quarantined at ingest.
    NotLoaded,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct KbUnresolvedLink {
    pub src_uri: String,
    pub dst_uri: String,
    pub kind: EdgeKind,
    pub reason: UnresolvedReason,
    /// The quarantine code alone, never its detail text, for `NotLoaded`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quarantine_reason: Option<QuarantineReason>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbProposal {
    pub id: String,
    pub target_document_id: Option<String>,
    pub proposed_by: String,
    pub title: Option<String>,
    pub proposed_markdown: String,
    pub rationale: String,
    pub evidence_refs: Vec<String>,
    pub status: ProposalStatus,
    pub decline_code: Option<DeclineCode>,
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbProposalList {
    pub contract: &'static str,
    pub proposals: Vec<KbProposal>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProposalDecision {
    Accept {
        note: Option<String>,
    },
    Decline {
        decline_code: DeclineCode,
        note: Option<String>,
    },
}
