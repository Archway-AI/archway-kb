//! kb_read, kb_context, proposals, bases and graph. Anything the lens denies
//! is reported exactly like something that does not exist.

use crate::Store;
use crate::api::*;
use crate::ingest::validity_label;
use crate::lens::Lens;
use crate::search::{
    Binds, COLS, Cand, INPUT_SQL, JOINS, LENS_SQL, RETRIEVAL_SQL, binds, cand, json, norm_as_of,
};
use kb_core::chunk::context_prefix;
use kb_core::embed::Embedder;
use kb_core::model::{
    CONTRACT, Clearance, DeclineCode, DocMeta, EdgeKind, Intent, Lane, Lifecycle, QuarantineReason,
};
use kb_core::patterns::{POD_SLUG, UUIDV7, find_personal_path, find_raw_secret};
use kb_core::pod_uri::PodUri;
use rusqlite::{OptionalExtension, Row, named_params, params};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;

/// Most unresolved links one `GET /v1/kb/graph?include_unresolved=1` returns.
pub const UNRESOLVED_CAP: usize = 500;

const DOC_COLS: &str = "d.id, d.pod_id, d.path, d.title, d.tldr, d.answers, d.aliases, d.type, d.lifecycle, d.lane, d.authority,
    d.scope, d.clearance, d.valid_from, d.valid_until, d.supersedes, d.superseded_by, d.governs_contracts, d.governs_symbols,
    d.evidence_refs, p.slug";

fn list(r: &Row, i: usize) -> rusqlite::Result<Vec<String>> {
    Ok(serde_json::from_str(&r.get::<_, String>(i)?).unwrap_or_default())
}

fn doc_row(r: &Row) -> rusqlite::Result<(DocMeta, String)> {
    let meta = DocMeta {
        id: r.get(0)?,
        pod_id: r.get(1)?,
        path: r.get(2)?,
        title: r.get(3)?,
        tldr: r.get(4)?,
        answers: list(r, 5)?,
        aliases: list(r, 6)?,
        doc_type: r.get(7)?,
        lifecycle: Lifecycle::parse(&r.get::<_, String>(8)?).unwrap_or(Lifecycle::Draft),
        lane: Lane::parse(&r.get::<_, String>(9)?).unwrap_or(Lane::Law),
        authority: r.get(10)?,
        scope: r.get(11)?,
        clearance: Clearance::parse(&r.get::<_, String>(12)?).unwrap_or(Clearance::Restricted),
        valid_from: r.get(13)?,
        valid_until: r.get(14)?,
        supersedes: r.get(15)?,
        superseded_by: r.get(16)?,
        governs_contracts: list(r, 17)?,
        governs_symbols: list(r, 18)?,
        evidence_refs: list(r, 19)?,
    };
    Ok((meta, r.get(20)?))
}

/// The pods an untargeted proposal would write into: the checkout's pod in
/// single-pod mode, else every pod its evidence cites, or the home pod when it
/// cites none (as in `proposal_visible`).
fn untargeted_pods(
    config: &kb_core::config::Config,
    home: &str,
    evidence: &[String],
) -> Vec<String> {
    match &config.pod {
        Some(p) => vec![p.clone()],
        None if evidence.is_empty() => vec![home.to_string()],
        None => evidence
            .iter()
            .filter_map(|r| PodUri::parse(r).map(|u| u.pod))
            .collect(),
    }
}

/// Fail closed before anything lands in a pod attached `read_only`.
fn writable(config: &kb_core::config::Config, pods: &[String]) -> KbResult<()> {
    match pods.iter().find(|p| config.is_read_only(p)) {
        Some(p) => Err(KbError::ReadOnly(format!("pod {p} is attached read-only"))),
        None => Ok(()),
    }
}

pub fn uri_of(pod: &str, m: &DocMeta) -> String {
    format!("pod://{pod}/{}/{}", m.lane, m.path)
}

fn est_tokens(s: &str) -> u32 {
    (s.len() as u32).div_ceil(4)
}

impl Store {
    /// A document the lens may see, by id or pod:// URI.
    pub fn visible_doc(&self, lens: &Lens, doc_ref: &str) -> KbResult<(DocMeta, String)> {
        let (cond, a, b, c) = if UUIDV7.is_match(doc_ref) {
            (
                "d.id = :a AND :b = '' AND :c = ''",
                doc_ref.to_string(),
                String::new(),
                String::new(),
            )
        } else {
            let u = PodUri::parse(doc_ref).ok_or(KbError::NotFound)?;
            (
                "p.slug = :a AND d.lane = :b AND d.path = :c",
                u.pod,
                u.lane.as_str().to_string(),
                u.path,
            )
        };
        let sql = format!(
            "SELECT {DOC_COLS} FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id WHERE {cond}
             AND p.slug IN (SELECT value FROM json_each(:pods)) AND d.clearance IN (SELECT value FROM json_each(:clear))
             AND d.scope IN (SELECT value FROM json_each(:scopes))"
        );
        self.conn
            .prepare_cached(&sql)?
            .query_row(
                named_params! {":a": a, ":b": b, ":c": c, ":pods": json(&lens.pods), ":clear": json(&lens.clearances()), ":scopes": json(&lens.scopes)},
                doc_row,
            )
            .optional()?
            .ok_or(KbError::NotFound)
    }

    pub fn read(&self, lens: &Lens, input: KbReadInput) -> KbResult<KbReadOutput> {
        let t = Instant::now();
        let input = input.validate()?;
        let as_of = input
            .as_of
            .clone()
            .map(norm_as_of)
            .unwrap_or_else(kb_core::time_fmt::now_iso);
        let (document, pod) = self.visible_doc(lens, &input.doc_ref)?;
        let mut st =
            self.conn.prepare_cached("SELECT id, ord, breadcrumb, anchor, body FROM kb_law_chunks WHERE document_id = ?1 ORDER BY ord")?;
        let sections: Vec<KbSection> = st
            .query_map([&document.id], |r| {
                Ok(KbSection {
                    chunk_id: r.get(0)?,
                    ord: r.get(1)?,
                    breadcrumb: r.get(2)?,
                    anchor: r.get(3)?,
                    body: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|s| input.anchor.as_ref().is_none_or(|a| &s.anchor == a))
            .collect();
        if input.anchor.is_some() && sections.is_empty() {
            return Err(KbError::NotFound);
        }
        self.log_event(
            "kb_read",
            lens,
            Intent::Both,
            &input.doc_ref,
            &as_of,
            sections.iter().map(|s| s.chunk_id.clone()).collect(),
            t,
        )?;
        Ok(KbReadOutput {
            contract: CONTRACT,
            uri: uri_of(&pod, &document),
            document,
            sections,
        })
    }

    pub fn context(
        &self,
        lens: &Lens,
        input: KbContextInput,
        embedder: Option<&dyn Embedder>,
    ) -> KbResult<KbContextOutput> {
        let t = Instant::now();
        let input = input.validate()?;
        let as_of = input
            .as_of
            .clone()
            .map(norm_as_of)
            .unwrap_or_else(kb_core::time_fmt::now_iso);
        let b = Binds::new(lens, input.intent, &as_of, None);
        let mut picked: Vec<(Cand, Why)> = Vec::new();
        for (col, want, why) in [
            (
                "governs_contracts",
                &input.governs_contracts,
                Why::GovernsContract,
            ),
            (
                "governs_symbols",
                &input.governs_symbols,
                Why::GovernsSymbol,
            ),
        ] {
            let Some(want) = want.as_ref().filter(|w| !w.is_empty()) else {
                continue;
            };
            let sql = format!(
                "SELECT {COLS} FROM kb_law_chunks c {JOINS}
                 WHERE EXISTS (SELECT 1 FROM json_each(d.{col}) g WHERE g.value IN (SELECT value FROM json_each(:want)))
                   AND d.lifecycle = 'active' AND {LENS_SQL} AND {RETRIEVAL_SQL} AND {INPUT_SQL}
                 ORDER BY d.path, c.ord"
            );
            let mut st = self.conn.prepare_cached(&sql)?;
            for c in st.query_map(binds!(b, ":want" => json(want)), |r| cand(r, None))? {
                picked.push((c?, why));
            }
        }
        let query: String = input.task.chars().take(1000).collect();
        let search = KbSearchInput {
            query,
            intent: input.intent,
            as_of: Some(as_of.clone()),
            pods: None,
            types: None,
            limit: 20,
        };
        for r in self.retrieve(lens, &search, &as_of, embedder)? {
            picked.push((r.cand, Why::Search));
        }

        let mut seen = HashSet::new();
        let mut used = 0u32;
        let mut items = Vec::new();
        for (c, why) in picked {
            if !seen.insert(c.chunk_id.clone()) {
                continue;
            }
            let valid = validity_label(&c.valid_from, &c.valid_until);
            let prefix = context_prefix(
                &c.pod,
                &c.doc_type,
                c.lifecycle.as_str(),
                &valid,
                &c.title,
                &c.breadcrumb,
            );
            let text = format!("{prefix}\n{}", c.body);
            let cost = est_tokens(&text);
            if used + cost > input.token_budget {
                continue;
            }
            used += cost;
            items.push(KbContextItem {
                document_id: c.doc_id.clone(),
                chunk_id: c.chunk_id.clone(),
                uri: c.uri(),
                breadcrumb: c.breadcrumb.clone(),
                lane: c.lane,
                text,
                why,
            });
            if items.len() >= 500 {
                break;
            }
        }
        let hydration_id = kb_core::ids::new_id();
        let ids: Vec<String> = items.iter().map(|i| i.chunk_id.clone()).collect();
        self.conn
            .prepare_cached(
                "INSERT INTO kb_hydrations (id, org_id, principal, task, intent, as_of, token_budget, tokens_used, chunk_ids)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?
            .execute(params![hydration_id, self.org_id, lens.principal, input.task, input.intent.as_str(), as_of, input.token_budget, used, json(&ids)])?;
        self.log_event(
            "kb_context",
            lens,
            input.intent,
            &input.task,
            &as_of,
            ids,
            t,
        )?;
        Ok(KbContextOutput {
            contract: CONTRACT,
            hydration_id,
            as_of,
            token_budget: input.token_budget,
            tokens_used: used,
            items,
        })
    }

    pub fn propose(
        &self,
        lens: &Lens,
        config: &kb_core::config::Config,
        input: KbProposeUpdateInput,
    ) -> KbResult<KbProposeUpdateOutput> {
        let input = input.validate()?;
        let target = match &input.target {
            Some(r) => Some(self.visible_doc(lens, r)?),
            None => None,
        };
        let pods = match &target {
            Some((_, pod)) => vec![pod.clone()],
            None => {
                // An untargeted proposal lands only in pods its author can see.
                let in_lens = |pod: &str| lens.pods.iter().any(|x| x == pod);
                let pods = untargeted_pods(config, &self.home_pod(config)?, &input.evidence_refs);
                let cited = input
                    .evidence_refs
                    .iter()
                    .all(|r| PodUri::parse(r).is_some_and(|u| in_lens(&u.pod)));
                if !cited || !pods.iter().all(|p| in_lens(p)) {
                    return Err(KbError::Forbidden);
                }
                pods
            }
        };
        writable(config, &pods)?;
        let target = target.map(|(m, _)| m.id);
        let text = format!(
            "{}\n{}\n{}",
            input.title.as_deref().unwrap_or(""),
            input.proposed_markdown,
            input.rationale
        );
        if let Some(kind) = find_raw_secret(&text) {
            return Err(KbError::BadRequest(format!(
                "proposal contains a {kind}; value withheld"
            )));
        }
        if find_personal_path(&text) {
            return Err(KbError::BadRequest(
                "proposal contains a home-directory path".into(),
            ));
        }
        let id = kb_core::ids::new_id();
        self.conn.execute(
            "INSERT INTO kb_proposals (id, org_id, target_document_id, proposed_by, title, proposed_markdown, rationale, evidence_refs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, self.org_id, target, lens.principal, input.title, input.proposed_markdown, input.rationale, json(&input.evidence_refs)],
        )?;
        Ok(KbProposeUpdateOutput {
            contract: CONTRACT,
            proposal_id: id,
            status: ProposalStatus::Open,
            decline_code: None,
        })
    }

    /// Where an untargeted proposal citing no evidence lands: the checkout's pod
    /// in single-pod mode, else the one indexed `primary` pod, else `archway`.
    fn home_pod(&self, config: &kb_core::config::Config) -> KbResult<String> {
        if let Some(p) = &config.pod {
            return Ok(p.clone());
        }
        let primary: Vec<String> = self
            .conn
            .prepare_cached(
                "SELECT slug FROM kb_pods WHERE kind = 'primary' ORDER BY slug LIMIT 2",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(match primary.as_slice() {
            [only] => only.clone(),
            _ => "archway".into(),
        })
    }

    /// Who may see a proposal. Its author always may. Anyone else needs every
    /// `evidence_refs` pod in their lens, plus either the target document
    /// (targeted) or `can_decide` (untargeted). An untargeted proposal with no
    /// evidence belongs to the home pod, so shared-pod deciders never see it.
    fn proposal_visible(
        &self,
        lens: &Lens,
        config: &kb_core::config::Config,
        p: &KbProposal,
    ) -> bool {
        if p.proposed_by == lens.principal {
            return true;
        }
        let in_lens = |pod: &str| lens.pods.iter().any(|x| x == pod);
        let evidence_ok = p
            .evidence_refs
            .iter()
            .all(|r| PodUri::parse(r).is_some_and(|u| in_lens(&u.pod)));
        if !evidence_ok {
            return false;
        }
        match &p.target_document_id {
            Some(t) => self.visible_doc(lens, t).is_ok(),
            None => {
                lens.can_decide
                    && (!p.evidence_refs.is_empty()
                        || self.home_pod(config).is_ok_and(|h| in_lens(&h)))
            }
        }
    }

    fn proposal_row(r: &Row) -> rusqlite::Result<KbProposal> {
        Ok(KbProposal {
            id: r.get(0)?,
            target_document_id: r.get(1)?,
            proposed_by: r.get(2)?,
            title: r.get(3)?,
            proposed_markdown: r.get(4)?,
            rationale: r.get(5)?,
            evidence_refs: list(r, 6)?,
            status: ProposalStatus::parse(&r.get::<_, String>(7)?).unwrap_or(ProposalStatus::Open),
            decline_code: r
                .get::<_, Option<String>>(8)?
                .and_then(|s| DeclineCode::parse(&s)),
            decided_by: r.get(9)?,
            decided_at: r.get(10)?,
            created_at: r.get(11)?,
        })
    }

    const PROPOSAL_COLS: &str = "id, target_document_id, proposed_by, title, proposed_markdown, rationale, evidence_refs, status,
        decline_code, decided_by, decided_at, created_at";

    pub fn list_proposals(
        &self,
        lens: &Lens,
        config: &kb_core::config::Config,
        status: Option<ProposalStatus>,
        cursor: Option<&str>,
    ) -> KbResult<KbProposalList> {
        const PAGE: usize = 50;
        let sql = format!(
            "SELECT {} FROM kb_proposals WHERE (:s IS NULL OR status = :s) AND (:cur IS NULL OR id < :cur) ORDER BY id DESC",
            Self::PROPOSAL_COLS
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        let mut out = Vec::new();
        let mut next = None;
        for p in st.query_map(
            named_params! {":s": status.map(|s| s.as_str()), ":cur": cursor},
            Self::proposal_row,
        )? {
            let p = p?;
            if !self.proposal_visible(lens, config, &p) {
                continue;
            }
            if out.len() == PAGE {
                next = out.last().map(|l: &KbProposal| l.id.clone());
                break;
            }
            out.push(p);
        }
        Ok(KbProposalList {
            contract: CONTRACT,
            proposals: out,
            next_cursor: next,
        })
    }

    pub fn decide(
        &self,
        lens: &Lens,
        config: &kb_core::config::Config,
        id: &str,
        decision: ProposalDecision,
    ) -> KbResult<KbProposal> {
        if !lens.can_decide {
            return Err(KbError::Forbidden);
        }
        let sql = format!(
            "SELECT {} FROM kb_proposals WHERE id = ?1",
            Self::PROPOSAL_COLS
        );
        let p = self
            .conn
            .query_row(&sql, [id], Self::proposal_row)
            .optional()?
            .ok_or(KbError::NotFound)?;
        if !self.proposal_visible(lens, config, &p) {
            return Err(KbError::NotFound);
        }
        if p.status != ProposalStatus::Open {
            return Err(KbError::Conflict("proposal already decided".into()));
        }
        if matches!(decision, ProposalDecision::Accept { .. }) {
            let pods = match &p.target_document_id {
                Some(t) => vec![self.visible_doc(lens, t)?.1],
                None => untargeted_pods(config, &self.home_pod(config)?, &p.evidence_refs),
            };
            writable(config, &pods)?;
        }
        let (status, code) = match decision {
            ProposalDecision::Accept { .. } => ("accepted", None),
            ProposalDecision::Decline { decline_code, .. } => {
                ("declined", Some(decline_code.as_str()))
            }
        };
        self.conn.execute(
            "UPDATE kb_proposals SET status = ?2, decline_code = ?3, decided_by = ?4, decided_at = ?5 WHERE id = ?1",
            params![id, status, code, lens.principal, kb_core::time_fmt::now_iso()],
        )?;
        self.conn
            .query_row(&sql, [id], Self::proposal_row)
            .map_err(Into::into)
    }

    /// `GET /v1/kb/docs`: every document the lens may see, with gap counts.
    /// Counts come from the source file and links resolve only against the same
    /// lens, so a hidden document reads as a broken link, never as a resolved one.
    pub fn list_docs(
        &self,
        lens: &Lens,
        root: &std::path::Path,
        config: &kb_core::config::Config,
    ) -> KbResult<KbDocList> {
        use kb_core::vault::{Doc, Entry, Resolver, resolve_in};
        use rayon::prelude::*;
        let sql = format!(
            "SELECT {DOC_COLS}, d.updated_at,
                (SELECT coalesce(sum(length(CAST(c.body AS BLOB))), 0) FROM kb_law_chunks c WHERE c.document_id = d.id)
             FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id
             WHERE p.slug IN (SELECT value FROM json_each(:pods)) AND d.clearance IN (SELECT value FROM json_each(:clear))
               AND d.scope IN (SELECT value FROM json_each(:scopes))
             ORDER BY p.slug, d.lane, d.path"
        );
        let rows: Vec<(DocMeta, String, String, i64)> = self
            .conn
            .prepare_cached(&sql)?
            .query_map(
                named_params! {":pods": json(&lens.pods), ":clear": json(&lens.clearances()), ":scopes": json(&lens.scopes)},
                |r| {
                    let (m, pod) = doc_row(r)?;
                    Ok((m, pod, r.get(21)?, r.get(22)?))
                },
            )?
            .collect::<Result<_, _>>()?;
        let resolver = Resolver::new(
            rows.iter()
                .map(|(m, pod, _, _)| Entry {
                    pod: pod.clone(),
                    lane: Some(m.lane),
                    path: m.path.clone(),
                    id: m.id.clone(),
                })
                .collect(),
        );
        let org = &self.org_id;
        // An unusable mount layout reads no source files: gap counts stay zero.
        let mounts = config.validate(root).unwrap_or_default();
        let kinds = config.pod_kinds(&mounts);
        let docs = rows
            .into_par_iter()
            .map(|(document, pod, updated_at, chunk_bytes)| {
                let rel = crate::source::source_rel(config, &pod, &document);
                let text = resolve_in(&mounts, config.pod.is_some(), &rel)
                    .ok()
                    .and_then(|(_, file)| std::fs::read_to_string(file).ok());
                let mut row = KbDocSummary {
                    uri: uri_of(&pod, &document),
                    size_bytes: chunk_bytes.max(0) as u64,
                    dated_headers: 0,
                    supersession_phrases: 0,
                    broken_links: 0,
                    unnormalized_edges: 0,
                    updated_at,
                    document,
                };
                if let Some(text) = text {
                    let d = Doc::parse(
                        rel,
                        pod,
                        Some(row.document.lane),
                        row.document.path.clone(),
                        text,
                        org,
                    );
                    let (dated, zombie) = kb_core::analyze::gap_counts(&d);
                    let a = kb_core::analyze::analyze(&d, org, &resolver, &kinds);
                    let count =
                        |code: &str| a.issues.iter().filter(|i| i.code == code).count() as u32;
                    row.size_bytes = d.text.len() as u64;
                    row.dated_headers = dated as u32;
                    row.supersession_phrases = zombie as u32;
                    row.broken_links = count("broken_link");
                    row.unnormalized_edges = count("edge_unnormalized");
                }
                row
            })
            .collect();
        Ok(KbDocList {
            contract: CONTRACT,
            docs,
        })
    }

    pub fn bases(&self, lens: &Lens) -> KbResult<KbBasesResponse> {
        let mut st = self.conn.prepare_cached(
            "SELECT p.id, p.slug, p.kind, p.title, p.description, p.pod_group,
                (SELECT count(*) FROM kb_law_documents d WHERE d.pod_id = p.id
                   AND d.clearance IN (SELECT value FROM json_each(:clear)) AND d.scope IN (SELECT value FROM json_each(:scopes)))
             FROM kb_pods p WHERE p.slug IN (SELECT value FROM json_each(:pods)) ORDER BY p.slug",
        )?;
        let bases = st
            .query_map(named_params! {":pods": json(&lens.pods), ":clear": json(&lens.clearances()), ":scopes": json(&lens.scopes)}, |r| {
                Ok(KbBase {
                    id: r.get(0)?,
                    slug: r.get(1)?,
                    kind: kb_core::model::PodKind::parse(&r.get::<_, String>(2)?).unwrap_or(kb_core::model::PodKind::Personal),
                    title: r.get(3)?,
                    description: r.get(4)?,
                    group: r.get(5)?,
                    document_count: r.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(KbBasesResponse {
            contract: CONTRACT,
            bases,
        })
    }

    pub fn graph(&self, lens: &Lens, id: &str, depth: u32) -> KbResult<KbGraphResponse> {
        if !(1..=3).contains(&depth) {
            return Err(KbError::BadRequest("depth must be 1..3".into()));
        }
        let id = id.trim().to_lowercase();
        if !UUIDV7.is_match(&id) {
            return Err(KbError::BadRequest("id must be a UUIDv7".into()));
        }
        let (root, pod) = self.visible_doc(lens, &id)?;
        let node = |m: &DocMeta, pod: &str| KbGraphNode {
            id: m.id.clone(),
            uri: uri_of(pod, m),
            title: m.title.clone(),
            lane: m.lane,
            lifecycle: m.lifecycle,
        };
        let mut nodes = vec![node(&root, &pod)];
        let mut seen: HashSet<String> = HashSet::from([root.id.clone()]);
        let mut edges = Vec::new();
        let mut edge_seen = HashSet::new();
        let mut queue = VecDeque::from([(root.id.clone(), uri_of(&pod, &root), 0u32)]);
        let mut out_st = self.conn.prepare_cached("SELECT src_document_id, src_uri, dst_uri, kind FROM kb_edges WHERE src_document_id = ?1")?;
        let mut in_st = self.conn.prepare_cached("SELECT src_document_id, src_uri, dst_uri, kind FROM kb_edges WHERE org_id = ?1 AND dst_uri = ?2")?;
        while let Some((doc_id, uri, d)) = queue.pop_front() {
            if d >= depth {
                continue;
            }
            let row = |r: &Row| -> rusqlite::Result<(String, String, String, String)> {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            };
            let mut found: Vec<(String, String, String, String)> = out_st
                .query_map([&doc_id], row)?
                .collect::<Result<_, _>>()?;
            found.extend(
                in_st
                    .query_map(params![self.org_id, uri], row)?
                    .collect::<Result<Vec<_>, _>>()?,
            );
            for (src_id, src_uri, dst_uri, kind) in found {
                let other = if src_id == doc_id {
                    dst_uri.clone()
                } else {
                    src_uri.clone()
                };
                let Ok((m, p)) = self.visible_doc(lens, &other) else {
                    continue;
                };
                if edge_seen.insert((src_id.clone(), dst_uri.clone(), kind.clone())) {
                    edges.push(KbGraphEdge {
                        src_document_id: src_id.clone(),
                        src_uri: src_uri.clone(),
                        dst_uri: dst_uri.clone(),
                        kind: EdgeKind::parse(&kind).unwrap_or(EdgeKind::Related),
                    });
                }
                if seen.insert(m.id.clone()) {
                    queue.push_back((m.id.clone(), uri_of(&p, &m), d + 1));
                    nodes.push(node(&m, &p));
                }
            }
        }
        Ok(KbGraphResponse {
            contract: CONTRACT,
            root: root.id,
            nodes,
            edges,
        })
    }

    /// `GET /v1/kb/graph`. Nodes are the documents the lens may see, narrowed by
    /// `pod` and `lane`; degrees count only edges between those documents, never
    /// self-edges, so a hidden or unindexed URI never shapes the answer.
    /// `include_unresolved` adds the links from returned documents whose target
    /// the lens cannot see; see [`Store::unresolved_links`].
    pub fn vault_graph(
        &self,
        lens: &Lens,
        pod: Option<&str>,
        lane: Option<Lane>,
        limit: u32,
        include_unresolved: bool,
    ) -> KbResult<KbVaultGraphResponse> {
        if pod.is_some_and(|p| p.len() > 64 || !POD_SLUG.is_match(p)) {
            return Err(KbError::BadRequest("pod must be a pod slug".into()));
        }
        let limit = limit.clamp(1, 5000) as usize;
        let sql = "SELECT d.id, p.slug, d.lane, d.path, d.title, d.lifecycle, d.type, d.updated_at
             FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id
             WHERE p.slug IN (SELECT value FROM json_each(:pods)) AND d.clearance IN (SELECT value FROM json_each(:clear))
               AND d.scope IN (SELECT value FROM json_each(:scopes))
               AND (:pod IS NULL OR p.slug = :pod) AND (:lane IS NULL OR d.lane = :lane)";
        struct Row {
            node: KbVaultGraphNode,
            updated_at: String,
        }
        let mut rows: Vec<Row> = self
            .conn
            .prepare_cached(sql)?
            .query_map(
                named_params! {":pods": json(&lens.pods), ":clear": json(&lens.clearances()), ":scopes": json(&lens.scopes),
                ":pod": pod, ":lane": lane.map(|l| l.as_str())},
                |r| {
                    let pod: String = r.get(1)?;
                    let lane = Lane::parse(&r.get::<_, String>(2)?).unwrap_or(Lane::Law);
                    let path: String = r.get(3)?;
                    Ok(Row {
                        node: KbVaultGraphNode {
                            id: r.get(0)?,
                            uri: format!("pod://{pod}/{lane}/{path}"),
                            pod,
                            title: r.get(4)?,
                            lane,
                            lifecycle: Lifecycle::parse(&r.get::<_, String>(5)?)
                                .unwrap_or(Lifecycle::Draft),
                            doc_type: r.get(6)?,
                            inbound_count: 0,
                            outbound_count: 0,
                        },
                        updated_at: r.get(7)?,
                    })
                },
            )?
            .collect::<Result<_, _>>()?;
        let by_id: HashMap<String, usize> = rows
            .iter()
            .enumerate()
            .map(|(i, r)| (r.node.id.clone(), i))
            .collect();
        let by_uri: HashMap<String, usize> = rows
            .iter()
            .enumerate()
            .map(|(i, r)| (r.node.uri.clone(), i))
            .collect();
        let mut edges: Vec<(usize, usize, EdgeKind)> = Vec::new();
        let mut seen = HashSet::new();
        let mut st = self.conn.prepare_cached(
            "SELECT src_document_id, dst_uri, kind FROM kb_edges WHERE org_id = ?1 ORDER BY src_document_id, dst_uri, kind",
        )?;
        let found = st.query_map([&self.org_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for e in found {
            let (src_id, dst_uri, kind) = e?;
            let (Some(&s), Some(&d)) = (by_id.get(&src_id), by_uri.get(&dst_uri)) else {
                continue;
            };
            let kind = EdgeKind::parse(&kind).unwrap_or(EdgeKind::Related);
            if s == d || !seen.insert((s, d, kind)) {
                continue;
            }
            rows[s].node.outbound_count += 1;
            rows[d].node.inbound_count += 1;
            edges.push((s, d, kind));
        }
        let total = rows.len();
        let mut order: Vec<usize> = (0..total).collect();
        let degree = |r: &Row| r.node.inbound_count + r.node.outbound_count;
        order.sort_by(|&a, &b| {
            degree(&rows[b])
                .cmp(&degree(&rows[a]))
                .then_with(|| rows[b].updated_at.cmp(&rows[a].updated_at))
                .then_with(|| rows[a].node.uri.cmp(&rows[b].node.uri))
        });
        order.truncate(limit);
        let kept: HashSet<usize> = order.iter().copied().collect();
        let edges = edges
            .into_iter()
            .filter(|(s, d, _)| kept.contains(s) && kept.contains(d))
            .map(|(s, d, kind)| KbGraphEdge {
                src_document_id: rows[s].node.id.clone(),
                src_uri: rows[s].node.uri.clone(),
                dst_uri: rows[d].node.uri.clone(),
                kind,
            })
            .collect();
        let nodes: Vec<KbVaultGraphNode> = order.iter().map(|&i| rows[i].node.clone()).collect();
        let (unresolved, unresolved_truncated) = if include_unresolved {
            let returned: HashMap<&str, &str> = nodes
                .iter()
                .map(|n| (n.id.as_str(), n.uri.as_str()))
                .collect();
            let (links, capped) = self.unresolved_links(lens, &returned)?;
            (Some(links), Some(capped))
        } else {
            (None, None)
        };
        Ok(KbVaultGraphResponse {
            contract: CONTRACT,
            total_nodes: total as u32,
            truncated: total > limit,
            nodes,
            edges,
            unresolved,
            unresolved_truncated,
        })
    }

    /// Links out of `sources` (document id to URI) whose target the lens cannot
    /// see, sorted by `(src_uri, dst_uri, kind)` and capped at
    /// [`UNRESOLVED_CAP`]. A target the lens can see is resolved even when the
    /// `pod`/`lane` filter left it out. Only an operator learns why a target is
    /// missing, and then only as a code: never a path, title or detail text.
    fn unresolved_links(
        &self,
        lens: &Lens,
        sources: &HashMap<&str, &str>,
    ) -> KbResult<(Vec<KbUnresolvedLink>, bool)> {
        let mut docs = self.conn.prepare_cached(
            "SELECT 'pod://' || p.slug || '/' || d.lane || '/' || d.path, p.slug, d.scope, d.clearance
             FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id WHERE d.org_id = ?1",
        )?;
        let mut visible = HashSet::new();
        let mut hidden = HashSet::new();
        for row in docs.query_map([&self.org_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })? {
            let (uri, pod, scope, clearance) = row?;
            let seen = Clearance::parse(&clearance).is_some_and(|c| lens.allows(&pod, &scope, c));
            if seen {
                visible.insert(uri);
            } else {
                hidden.insert(uri);
            }
        }
        let quarantined: HashMap<String, QuarantineReason> = if lens.can_decide {
            self.conn
                .prepare_cached(
                    "SELECT source_uri, reason FROM kb_ingest_quarantine WHERE org_id = ?1 ORDER BY source_uri, reason",
                )?
                .query_map([&self.org_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .filter_map(|row| match row {
                    Ok((uri, reason)) => QuarantineReason::parse(&reason).map(|q| Ok((uri, q))),
                    Err(e) => Some(Err(e)),
                })
                .collect::<Result<_, _>>()?
        } else {
            HashMap::new()
        };
        let mut st = self.conn.prepare_cached(
            "SELECT src_document_id, dst_uri, kind FROM kb_edges WHERE org_id = ?1",
        )?;
        let mut links: Vec<KbUnresolvedLink> = Vec::new();
        let mut seen = HashSet::new();
        for e in st.query_map([&self.org_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (src_id, dst_uri, kind) = e?;
            let Some(&src_uri) = sources.get(src_id.as_str()) else {
                continue;
            };
            if src_uri == dst_uri || visible.contains(&dst_uri) {
                continue;
            }
            let kind = EdgeKind::parse(&kind).unwrap_or(EdgeKind::Related);
            if !seen.insert((src_uri, dst_uri.clone(), kind)) {
                continue;
            }
            let (reason, quarantine_reason) = if !lens.can_decide {
                (UnresolvedReason::Unresolved, None)
            } else if hidden.contains(&dst_uri) {
                (UnresolvedReason::Hidden, None)
            } else if let Some(&q) = quarantined.get(&dst_uri) {
                (UnresolvedReason::NotLoaded, Some(q))
            } else {
                (UnresolvedReason::Dangling, None)
            };
            links.push(KbUnresolvedLink {
                src_uri: src_uri.to_string(),
                dst_uri,
                kind,
                reason,
                quarantine_reason,
            });
        }
        links.sort_by(|a, b| {
            (&a.src_uri, &a.dst_uri, a.kind.as_str()).cmp(&(
                &b.src_uri,
                &b.dst_uri,
                b.kind.as_str(),
            ))
        });
        let capped = links.len() > UNRESOLVED_CAP;
        links.truncate(UNRESOLVED_CAP);
        Ok((links, capped))
    }
}
