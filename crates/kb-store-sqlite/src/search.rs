//! Retrieval pipeline (default arm A1): hard lens + lane/lifecycle/validity
//! pre-filter -> FTS5 BM25 (+ dense when vectors exist) fused by RRF k=60 ->
//! supersession reroute or demotion -> max two chunks per document -> no reranker.

use crate::Store;
use crate::api::*;
use crate::lens::Lens;
use kb_core::embed::Embedder;
use kb_core::model::{CONTRACT, Clearance, Intent, Lane, Lifecycle};
use rusqlite::{Row, named_params};
use std::collections::HashMap;
use std::time::Instant;

pub const RRF_K: f64 = 60.0;
pub const POOL: i64 = 100;
pub const MAX_PER_DOC: usize = 2;
pub const SUPERSEDED_DEMOTION: f64 = 0.1;

#[derive(Debug, Clone)]
pub struct Cand {
    pub rowid: i64,
    pub chunk_id: String,
    pub doc_id: String,
    pub breadcrumb: String,
    pub anchor: String,
    pub body: String,
    pub ord: i64,
    pub title: String,
    pub path: String,
    pub lane: Lane,
    pub lifecycle: Lifecycle,
    pub superseded_by: Option<String>,
    pub clearance: Clearance,
    pub scope: String,
    pub doc_type: String,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
    pub pod: String,
    pub score: f64,
}

impl Cand {
    pub fn uri(&self) -> String {
        format!("pod://{}/{}/{}", self.pod, self.lane, self.path)
    }
}

pub const COLS: &str = "c.rowid, c.id, c.document_id, c.breadcrumb, c.anchor, c.body, c.ord, d.title, d.path, d.lane, d.lifecycle,
    d.superseded_by, d.clearance, d.scope, d.type, d.valid_from, d.valid_until, p.slug";
pub const JOINS: &str =
    "JOIN kb_law_documents d ON d.id = c.document_id JOIN kb_pods p ON p.id = d.pod_id";

/// Lens: pods, clearance and scope. Denied rows never leave SQLite.
pub const LENS_SQL: &str = "p.slug IN (SELECT value FROM json_each(:pods))
    AND d.clearance IN (SELECT value FROM json_each(:clear))
    AND d.scope IN (SELECT value FROM json_each(:scopes))";
/// Lane by intent, lifecycle (law lane: active and superseded only), validity at as_of.
pub const RETRIEVAL_SQL: &str =
    "((d.lane = 'law' AND :law = 1 AND d.lifecycle IN ('active', 'superseded'))
      OR (d.lane = 'evidence' AND :evid = 1 AND d.lifecycle <> 'retired'))
    AND (d.valid_from IS NULL OR julianday(d.valid_from) <= julianday(:as_of))
    AND (d.valid_until IS NULL OR julianday(d.valid_until) > julianday(:as_of))";
pub const INPUT_SQL: &str = "(:fpods IS NULL OR p.slug IN (SELECT value FROM json_each(:fpods)))
    AND (:ftypes IS NULL OR d.type IN (SELECT value FROM json_each(:ftypes)))";

pub fn cand(r: &Row, score_col: Option<usize>) -> rusqlite::Result<Cand> {
    Ok(Cand {
        rowid: r.get(0)?,
        chunk_id: r.get(1)?,
        doc_id: r.get(2)?,
        breadcrumb: r.get(3)?,
        anchor: r.get(4)?,
        body: r.get(5)?,
        ord: r.get(6)?,
        title: r.get(7)?,
        path: r.get(8)?,
        lane: Lane::parse(&r.get::<_, String>(9)?).unwrap_or(Lane::Law),
        lifecycle: Lifecycle::parse(&r.get::<_, String>(10)?).unwrap_or(Lifecycle::Draft),
        superseded_by: r.get(11)?,
        clearance: Clearance::parse(&r.get::<_, String>(12)?).unwrap_or(Clearance::Restricted),
        scope: r.get(13)?,
        doc_type: r.get(14)?,
        valid_from: r.get(15)?,
        valid_until: r.get(16)?,
        pod: r.get(17)?,
        score: match score_col {
            Some(i) => r.get(i)?,
            None => 0.0,
        },
    })
}

pub fn json(v: &[impl serde::Serialize]) -> String {
    serde_json::to_string(v).unwrap()
}

/// Bound parameters shared by every retrieval statement.
pub struct Binds {
    pub pods: String,
    pub clear: String,
    pub scopes: String,
    pub law: i64,
    pub evid: i64,
    pub as_of: String,
    pub fpods: Option<String>,
    pub ftypes: Option<String>,
}

impl Binds {
    pub fn new(lens: &Lens, intent: Intent, as_of: &str, input: Option<&KbSearchInput>) -> Self {
        Binds {
            pods: json(&lens.pods),
            clear: json(&lens.clearances()),
            scopes: json(&lens.scopes),
            law: intent.includes(Lane::Law) as i64,
            evid: intent.includes(Lane::Evidence) as i64,
            as_of: as_of.to_string(),
            fpods: input.and_then(|i| i.pods.as_ref()).map(|v| json(v)),
            ftypes: input.and_then(|i| i.types.as_ref()).map(|v| json(v)),
        }
    }
}

macro_rules! binds {
    ($b:expr $(, $k:literal => $v:expr)*) => {
        named_params! {
            ":pods": $b.pods, ":clear": $b.clear, ":scopes": $b.scopes, ":law": $b.law, ":evid": $b.evid,
            ":as_of": $b.as_of, ":fpods": $b.fpods, ":ftypes": $b.ftypes $(, $k: $v)*
        }
    };
}
pub(crate) use binds;

const STOPWORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how", "i", "in",
    "is", "it", "of", "on", "or", "our", "that", "the", "this", "to", "was", "we", "what", "when",
    "where", "which", "who", "why", "with", "you",
];

/// `"tok1" OR "tok2"`: every word is optional, BM25 ranks. Stopwords and repeats dropped, at most 32 terms.
pub fn fts_query(q: &str, min_len: usize) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    let toks: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(|t| t.to_lowercase())
        .filter(|t| {
            t.chars().count() >= min_len
                && !STOPWORDS.contains(&t.as_str())
                && seen.insert(t.clone())
        })
        .take(32)
        .map(|t| format!("\"{t}\""))
        .collect();
    (!toks.is_empty()).then(|| toks.join(" OR "))
}

fn snippet(body: &str, q: &str) -> String {
    let lower = body.to_lowercase();
    let at = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3)
        .filter_map(|t| lower.find(&t.to_lowercase()))
        .min()
        .unwrap_or(0);
    let start = body
        .char_indices()
        .map(|(i, _)| i)
        .take_while(|&i| i <= at)
        .collect::<Vec<_>>();
    let from = start.len().saturating_sub(60);
    let s: String = body.chars().skip(from).take(240).collect();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if from > 0 { format!("…{s}") } else { s }
}

#[derive(Debug, Clone)]
pub struct Ranked {
    pub cand: Cand,
    pub stages: Stages,
}

impl Store {
    fn bm25(
        &self,
        b: &Binds,
        q: &str,
        extra: &str,
        limit: i64,
        table: &str,
    ) -> rusqlite::Result<Vec<Cand>> {
        let (weights, cols_extra) = if table == "kb_law_chunks_fts" {
            ("2.0, 1.0", "")
        } else {
            ("1.0", "")
        };
        let sql = format!(
            "SELECT {COLS}, bm25({table}, {weights}) AS s{cols_extra} FROM {table} JOIN kb_law_chunks c ON c.rowid = {table}.rowid {JOINS}
             WHERE {table} MATCH :q AND {extra} ORDER BY s LIMIT :lim"
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        st.query_map(binds!(b, ":q" => q, ":lim" => limit), |r| cand(r, Some(18)))?
            .collect()
    }

    fn dense(&self, b: &Binds, v: &[f32], extra: &str) -> rusqlite::Result<Vec<Cand>> {
        let mut knn = self.conn.prepare_cached(
            "SELECT chunk_rowid, distance FROM kb_law_chunks_vec WHERE embedding MATCH :v AND k = :k ORDER BY distance",
        )?;
        let hits: Vec<(i64, f64)> = knn
            .query_map(
                named_params! {":v": crate::ingest::f32_blob(v), ":k": POOL},
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
            .collect::<Result<_, _>>()?;
        if hits.is_empty() {
            return Ok(Vec::new());
        }
        let rowids = json(&hits.iter().map(|(r, _)| *r).collect::<Vec<_>>());
        let sql = format!(
            "SELECT {COLS} FROM kb_law_chunks c {JOINS} WHERE c.rowid IN (SELECT value FROM json_each(:rows)) AND {extra}"
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        let mut rows: Vec<Cand> = st
            .query_map(binds!(b, ":rows" => rowids), |r| cand(r, None))?
            .collect::<Result<_, _>>()?;
        let dist: HashMap<i64, f64> = hits.into_iter().collect();
        for c in &mut rows {
            c.score = 1.0 - dist[&c.rowid];
        }
        rows.sort_by(|a, b| b.score.total_cmp(&a.score));
        Ok(rows)
    }

    /// First chunk of `doc_id` if it is active and passes the lens and retrieval filters.
    fn visible_active(&self, b: &Binds, doc_id: &str) -> rusqlite::Result<Option<Cand>> {
        let sql = format!(
            "SELECT {COLS} FROM kb_law_chunks c {JOINS} WHERE d.id = :id AND d.lifecycle = 'active' AND {LENS_SQL} AND {RETRIEVAL_SQL} AND {INPUT_SQL}
             ORDER BY c.ord LIMIT 1"
        );
        let mut st = self.conn.prepare_cached(&sql)?;
        let mut rows = st.query_map(binds!(b, ":id" => doc_id), |r| cand(r, None))?;
        rows.next().transpose()
    }

    fn terminal_of(&self, start: &str) -> rusqlite::Result<Option<String>> {
        let mut st = self.conn.prepare_cached(
            "SELECT superseded_by, lifecycle FROM kb_law_documents WHERE id = ?1",
        )?;
        let mut cur = start.to_string();
        for _ in 0..32 {
            let row: Option<(Option<String>, String)> =
                st.query_row([&cur], |r| Ok((r.get(0)?, r.get(1)?))).ok();
            match row {
                Some((Some(next), _)) => cur = next,
                Some((None, l)) if l == "active" => return Ok(Some(cur)),
                _ => return Ok(None),
            }
        }
        Ok(None)
    }

    /// The ranked, capped hit list with per-stage scores.
    pub fn retrieve(
        &self,
        lens: &Lens,
        input: &KbSearchInput,
        as_of: &str,
        embedder: Option<&dyn Embedder>,
    ) -> KbResult<Vec<Ranked>> {
        let b = Binds::new(lens, input.intent, as_of, Some(input));
        let filter = format!("{LENS_SQL} AND {RETRIEVAL_SQL} AND {INPUT_SQL}");
        let mut arms: Vec<(&str, Vec<Cand>)> = Vec::new();
        if let Some(q) = fts_query(&input.query, 1) {
            arms.push((
                "bm25",
                self.bm25(&b, &q, &filter, POOL, "kb_law_chunks_fts")?,
            ));
        }
        if arms.first().is_none_or(|(_, v)| v.is_empty())
            && let Some(q) = fts_query(&input.query, 3)
        {
            arms.push((
                "trigram",
                self.bm25(&b, &q, &filter, POOL, "kb_law_chunks_trgm")?,
            ));
        }
        if let Some(e) = embedder
            && input.intent.includes(Lane::Law)
            && self.has_vectors()
        {
            let v = e
                .embed(std::slice::from_ref(&input.query))
                .map_err(KbError::Internal)?;
            if let Some(v) = v.first() {
                arms.push(("dense", self.dense(&b, v, &filter)?));
            }
        }

        let mut fused: HashMap<i64, Ranked> = HashMap::new();
        for (arm, rows) in arms {
            for (i, c) in rows.into_iter().enumerate() {
                let rank = i as u32 + 1;
                let stage = Some(StageScore {
                    rank,
                    score: c.score,
                });
                let e = fused.entry(c.rowid).or_insert_with(|| Ranked {
                    cand: c.clone(),
                    stages: Stages {
                        bm25: None,
                        trigram: None,
                        dense: None,
                        rrf: StageScore {
                            rank: 1,
                            score: 0.0,
                        },
                        rerank: None,
                    },
                });
                e.stages.rrf.score += 1.0 / (RRF_K + rank as f64);
                match arm {
                    "bm25" => e.stages.bm25 = stage,
                    "trigram" => e.stages.trigram = stage,
                    _ => e.stages.dense = stage,
                }
            }
        }

        // Superseded law: follow superseded_by to the active leaf, or demote.
        let mut out: Vec<Ranked> = Vec::with_capacity(fused.len());
        let mut by_doc_best: HashMap<String, f64> = HashMap::new();
        for r in fused.values() {
            let e = by_doc_best.entry(r.cand.doc_id.clone()).or_insert(0.0);
            *e = e.max(r.stages.rrf.score);
        }
        for (_, mut r) in fused {
            if r.cand.lifecycle == Lifecycle::Superseded {
                let leaf = match &r.cand.superseded_by {
                    Some(_) => self.terminal_of(&r.cand.doc_id)?,
                    None => None,
                };
                match leaf
                    .map(|id| self.visible_active(&b, &id))
                    .transpose()?
                    .flatten()
                {
                    Some(leaf_chunk) if !by_doc_best.contains_key(&leaf_chunk.doc_id) => {
                        by_doc_best.insert(leaf_chunk.doc_id.clone(), r.stages.rrf.score);
                        r.cand = leaf_chunk;
                    }
                    Some(_) => continue,
                    None => r.stages.rrf.score *= SUPERSEDED_DEMOTION,
                }
            }
            out.push(r);
        }

        out.sort_by(|a, b| {
            b.stages
                .rrf
                .score
                .total_cmp(&a.stages.rrf.score)
                .then_with(|| a.cand.chunk_id.cmp(&b.cand.chunk_id))
        });
        let mut per_doc: HashMap<String, usize> = HashMap::new();
        let mut seen_chunk = std::collections::HashSet::new();
        out.retain(|r| {
            if !seen_chunk.insert(r.cand.chunk_id.clone()) {
                return false;
            }
            let n = per_doc.entry(r.cand.doc_id.clone()).or_insert(0);
            *n += 1;
            *n <= MAX_PER_DOC
        });
        out.truncate(input.limit as usize);
        for (i, r) in out.iter_mut().enumerate() {
            r.stages.rrf.rank = i as u32 + 1;
        }
        Ok(out)
    }

    pub fn hit(r: &Ranked, q: &str) -> KbSearchHit {
        let c = &r.cand;
        KbSearchHit {
            document_id: c.doc_id.clone(),
            chunk_id: c.chunk_id.clone(),
            uri: c.uri(),
            title: c.title.clone(),
            breadcrumb: c.breadcrumb.clone(),
            anchor: c.anchor.clone(),
            snippet: snippet(&c.body, q),
            lane: c.lane,
            lifecycle: c.lifecycle,
            score: r.stages.rrf.score,
        }
    }

    pub fn search(
        &self,
        lens: &Lens,
        input: &KbSearchInput,
        embedder: Option<&dyn Embedder>,
    ) -> KbResult<KbSearchOutput> {
        let t = Instant::now();
        let as_of = input
            .as_of
            .clone()
            .map(norm_as_of)
            .unwrap_or_else(kb_core::time_fmt::now_iso);
        let ranked = self.retrieve(lens, input, &as_of, embedder)?;
        let hits: Vec<KbSearchHit> = ranked.iter().map(|r| Self::hit(r, &input.query)).collect();
        self.log_event(
            "kb_search",
            lens,
            input.intent,
            &input.query,
            &as_of,
            hits.iter().map(|h| h.chunk_id.clone()).collect(),
            t,
        )?;
        Ok(KbSearchOutput {
            contract: CONTRACT,
            as_of,
            hits,
        })
    }

    /// Stage breakdown plus how many candidates each filter removed, for an optionally narrowed lens.
    /// The counts describe documents the caller cannot read, so this needs `can_debug`;
    /// they only ever cover the caller's own pods.
    pub fn debug_search(
        &self,
        caller: &Lens,
        req: DebugSearchRequest,
        embedder: Option<&dyn Embedder>,
    ) -> KbResult<DebugSearchResponse> {
        if !caller.can_debug {
            return Err(KbError::Forbidden);
        }
        let t = Instant::now();
        let (input, sim) = req.split()?;
        let lens = match &sim {
            Some(s) => caller.clamp(s)?,
            None => caller.clone(),
        };
        let as_of = input
            .as_of
            .clone()
            .map(norm_as_of)
            .unwrap_or_else(kb_core::time_fmt::now_iso);
        let ranked = self.retrieve(&lens, &input, &as_of, embedder)?;

        let mut filtered = Filtered::default();
        if let Some(q) = fts_query(&input.query, 1) {
            let b = Binds::new(&lens, input.intent, &as_of, Some(&input));
            let sql = format!(
                "SELECT {COLS}, bm25(kb_law_chunks_fts, 2.0, 1.0) AS s FROM kb_law_chunks_fts JOIN kb_law_chunks c ON c.rowid = kb_law_chunks_fts.rowid {JOINS}
                 WHERE kb_law_chunks_fts MATCH :q AND p.slug IN (SELECT value FROM json_each(:pods)) AND {INPUT_SQL} ORDER BY s LIMIT 200"
            );
            let mut st = self.conn.prepare_cached(&sql)?;
            let all: Vec<Cand> = st
                .query_map(named_params! {":q": q, ":pods": b.pods, ":fpods": b.fpods, ":ftypes": b.ftypes}, |r| cand(r, Some(18)))?
                .collect::<Result<_, _>>()?;
            let now = kb_core::time_fmt::parse_iso(&as_of);
            for c in all {
                if c.clearance > lens.clearance {
                    filtered.clearance += 1;
                } else if !lens.scopes.contains(&c.scope) {
                    filtered.scope += 1;
                } else if !lifecycle_ok(input.intent, c.lane, c.lifecycle) {
                    filtered.lifecycle += 1;
                } else if !valid_at(&c, now) {
                    filtered.validity += 1;
                }
            }
        }
        let hits: Vec<DebugSearchHit> = ranked
            .iter()
            .map(|r| DebugSearchHit {
                hit: Self::hit(r, &input.query),
                stages: r.stages.clone(),
            })
            .collect();
        self.log_event(
            "debug_search",
            &lens,
            input.intent,
            &input.query,
            &as_of,
            hits.iter().map(|h| h.hit.chunk_id.clone()).collect(),
            t,
        )?;
        Ok(DebugSearchResponse {
            contract: CONTRACT,
            as_of,
            lens: lens.as_principal_lens(),
            hits,
            filtered,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn log_event(
        &self,
        tool: &str,
        lens: &Lens,
        intent: Intent,
        query: &str,
        as_of: &str,
        ids: Vec<String>,
        t: Instant,
    ) -> KbResult<()> {
        let q: String = query.chars().take(4000).collect();
        let ids: Vec<String> = ids.into_iter().take(100).collect();
        self.conn
            .prepare_cached(
                "INSERT INTO kb_retrieval_events (id, org_id, tool, principal, intent, query, as_of, result_chunk_ids, latency_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?
            .execute(rusqlite::params![
                kb_core::ids::new_id(),
                self.org_id,
                tool,
                lens.principal,
                intent.as_str(),
                q,
                as_of,
                json(&ids),
                t.elapsed().as_millis() as i64
            ])?;
        Ok(())
    }
}

pub fn norm_as_of(s: String) -> String {
    kb_core::time_fmt::parse_iso(&s)
        .map(kb_core::time_fmt::format_iso)
        .unwrap_or(s)
}

pub fn lifecycle_ok(intent: Intent, lane: Lane, l: Lifecycle) -> bool {
    match lane {
        Lane::Law => {
            intent.includes(Lane::Law) && matches!(l, Lifecycle::Active | Lifecycle::Superseded)
        }
        Lane::Evidence => intent.includes(Lane::Evidence) && l != Lifecycle::Retired,
    }
}

fn valid_at(c: &Cand, now: Option<time::OffsetDateTime>) -> bool {
    let Some(now) = now else { return true };
    let p = |s: &Option<String>| s.as_deref().and_then(kb_core::time_fmt::parse_iso);
    p(&c.valid_from).is_none_or(|f| f <= now) && p(&c.valid_until).is_none_or(|u| u > now)
}
