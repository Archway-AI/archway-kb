//! `GET /v1/kb/telemetry/retrieval` and retention pruning, read straight from
//! `kb_retrieval_events` and `kb_hydrations`. No table of its own: every
//! aggregate is computed per request, and every chunk is resolved through the
//! caller's lens, so a document outside it never shows a URI or title.

use crate::Store;
use crate::api::{KbError, KbResult};
use crate::lens::Lens;
use crate::search::{LENS_SQL, json};
use kb_core::model::CONTRACT;
use kb_core::patterns::POD_SLUG;
use kb_core::time_fmt::{format_iso, parse_iso};
use rusqlite::named_params;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

/// The `tool` values `kb_retrieval_events` accepts.
pub const TELEMETRY_TOOLS: [&str; 4] = ["kb_search", "kb_read", "kb_context", "debug_search"];
/// Window when `since` is omitted.
pub const DEFAULT_WINDOW_DAYS: i64 = 30;
/// Longest query text returned, in characters.
pub const QUERY_CHARS: usize = 200;
const ZERO_HIT_CAP: usize = 50;
const TOP_QUERY_CAP: usize = 50;
const HOT_DOC_CAP: usize = 50;
const DEADWOOD_CAP: usize = 100;
const RECENT_CAP: usize = 30;
const PRINCIPAL_CAP: usize = 50;

pub const CHUNK_RESOLUTION_NOTE: &str = "Hot docs and event sections resolve chunk IDs from the current index (since last full rebuild).";

/// Query string of `GET /v1/kb/telemetry/retrieval`. Unknown keys are refused.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TelemetryQuery {
    pub since: Option<String>,
    pub pod: Option<String>,
    pub principal: Option<String>,
    pub tool: Option<String>,
}

struct Filter {
    since: String,
    pod: Option<String>,
    principal: Option<String>,
    tool: Option<&'static str>,
}

fn given(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl TelemetryQuery {
    fn validate(&self) -> KbResult<Filter> {
        let bad = |m: &str| Err(KbError::BadRequest(m.into()));
        let since = match given(&self.since) {
            Some(s) => match parse_iso(s) {
                Some(t) => format_iso(t),
                None => return bad("since must be an ISO 8601 datetime with offset"),
            },
            None => format_iso(
                time::OffsetDateTime::now_utc() - time::Duration::days(DEFAULT_WINDOW_DAYS),
            ),
        };
        let pod = given(&self.pod).map(str::to_string);
        if pod
            .as_deref()
            .is_some_and(|p| p.len() > 64 || !POD_SLUG.is_match(p))
        {
            return bad("pod must be a pod slug");
        }
        let principal = given(&self.principal).map(str::to_string);
        if principal
            .as_deref()
            .is_some_and(|p| p.chars().count() > 200)
        {
            return bad("principal must be 1..200 characters");
        }
        let tool = match given(&self.tool) {
            None => None,
            Some(t) => match TELEMETRY_TOOLS.iter().find(|k| **k == t) {
                Some(k) => Some(*k),
                None => {
                    return bad("tool must be kb_search, kb_read, kb_context or debug_search");
                }
            },
        };
        Ok(Filter {
            since,
            pod,
            principal,
            tool,
        })
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TelemetryTotals {
    pub events: u32,
    pub principals: u32,
    /// Search-shaped events (`kb_search`, `kb_context`, `debug_search`) that returned nothing.
    pub zero_hit: u32,
    /// Nearest-rank percentiles; `null` with no events.
    pub p50_ms: Option<u64>,
    pub p95_ms: Option<u64>,
    pub hydrations: u32,
    /// Mean `tokens_used`, rounded; `null` with no hydrations.
    pub avg_pack_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ZeroHitQuery {
    pub query: String,
    pub count: u32,
    pub last_at: String,
    pub principals: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TopQuery {
    pub query: String,
    pub count: u32,
    pub avg_hits: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HotDoc {
    pub uri: String,
    pub title: String,
    /// Events in the window that returned at least one chunk of this document.
    pub hits: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Deadwood {
    pub uri: String,
    pub title: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PrincipalUsage {
    pub principal: String,
    pub events: u32,
    pub zero_hit: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ReplaySection {
    pub uri: String,
    pub title: String,
    pub breadcrumb: String,
    pub anchor: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RecentEvent {
    pub id: String,
    pub at: String,
    pub principal: String,
    pub tool: String,
    pub intent: String,
    pub query: String,
    pub as_of: String,
    pub latency_ms: u64,
    /// Chunks the event recorded. `sections` may be shorter: a chunk gone since
    /// a full rebuild, or outside the caller's lens, is skipped.
    pub hit_count: u32,
    pub sections: Vec<ReplaySection>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KbRetrievalTelemetry {
    pub contract: &'static str,
    pub since: String,
    pub totals: TelemetryTotals,
    pub zero_hit_queries: Vec<ZeroHitQuery>,
    pub top_queries: Vec<TopQuery>,
    pub hot_docs: Vec<HotDoc>,
    pub deadwood: Vec<Deadwood>,
    pub by_principal: Vec<PrincipalUsage>,
    pub recent_events: Vec<RecentEvent>,
    pub chunk_resolution_note: &'static str,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct PruneSummary {
    pub events: usize,
    pub hydrations: usize,
}

struct Event {
    id: String,
    at: String,
    principal: String,
    tool: String,
    intent: String,
    query: String,
    as_of: String,
    chunks: Vec<String>,
    latency_ms: u64,
}

impl Event {
    /// `kb_read` logs a document ref as its query, so it is not mined for gaps.
    fn searches(&self) -> bool {
        self.tool != "kb_read"
    }
    fn zero_hit(&self) -> bool {
        self.searches() && self.chunks.is_empty()
    }
}

struct Chunk {
    doc_id: String,
    pod: String,
    section: ReplaySection,
}

fn clip(q: &str) -> String {
    q.chars().take(QUERY_CHARS).collect()
}

/// Nearest-rank percentile of an ascending slice.
fn percentile(sorted: &[u64], p: f64) -> Option<u64> {
    if sorted.is_empty() {
        return None;
    }
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    Some(sorted[rank.clamp(1, sorted.len()) - 1])
}

/// `now` minus `retain_days` days, or `BadRequest` when that leaves the
/// representable date range.
fn retention_cutoff(now: time::OffsetDateTime, retain_days: u32) -> KbResult<time::OffsetDateTime> {
    now.checked_sub(time::Duration::days(i64::from(retain_days)))
        .ok_or_else(|| KbError::BadRequest("retain_days is out of range".into()))
}

impl Store {
    /// Operator-only retrieval telemetry since `q.since` (default 30 days).
    /// `pod` narrows hot docs, deadwood and recent events (to events that
    /// resolved a section in that pod); totals and query lists stay org-wide,
    /// since an event records chunks, not pods.
    pub fn retrieval_telemetry(
        &self,
        lens: &Lens,
        q: &TelemetryQuery,
    ) -> KbResult<KbRetrievalTelemetry> {
        if !lens.can_decide {
            return Err(KbError::Forbidden);
        }
        let f = q.validate()?;
        let events: Vec<Event> = self
            .conn
            .prepare_cached(
                "SELECT id, created_at, principal, tool, intent, query, as_of, result_chunk_ids, latency_ms
                 FROM kb_retrieval_events
                 WHERE org_id = :org AND created_at >= :since
                   AND (:principal IS NULL OR principal = :principal) AND (:tool IS NULL OR tool = :tool)
                 ORDER BY created_at DESC, id DESC",
            )?
            .query_map(
                named_params! {":org": self.org_id, ":since": f.since, ":principal": f.principal, ":tool": f.tool},
                |r| {
                    Ok(Event {
                        id: r.get(0)?,
                        at: r.get(1)?,
                        principal: r.get(2)?,
                        tool: r.get(3)?,
                        intent: r.get(4)?,
                        query: r.get(5)?,
                        as_of: r.get(6)?,
                        chunks: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or_default(),
                        latency_ms: r.get::<_, i64>(8)?.max(0) as u64,
                    })
                },
            )?
            .collect::<Result<_, _>>()?;

        let wanted: HashSet<&str> = events
            .iter()
            .flat_map(|e| e.chunks.iter().map(String::as_str))
            .collect();
        let chunks = self.visible_chunks(lens, &wanted)?;
        let in_pod = |c: &Chunk| f.pod.as_ref().is_none_or(|p| &c.pod == p);

        let totals = self.totals(&events, &f)?;

        let mut zero: BTreeMap<&str, (u32, &str, HashSet<&str>)> = BTreeMap::new();
        let mut top: BTreeMap<&str, (u32, usize)> = BTreeMap::new();
        let mut by_principal: BTreeMap<&str, (u32, u32)> = BTreeMap::new();
        let mut hot: HashMap<&str, (u32, &Chunk)> = HashMap::new();
        for e in &events {
            let p = by_principal.entry(&e.principal).or_default();
            p.0 += 1;
            p.1 += e.zero_hit() as u32;
            if e.searches() {
                let t = top.entry(&e.query).or_default();
                t.0 += 1;
                t.1 += e.chunks.len();
            }
            if e.zero_hit() {
                // Events are newest first, so the first one seen is the latest.
                let z = zero
                    .entry(&e.query)
                    .or_insert_with(|| (0, &e.at, HashSet::new()));
                z.0 += 1;
                z.2.insert(&e.principal);
            }
            let mut docs = HashSet::new();
            for c in e.chunks.iter().filter_map(|id| chunks.get(id)) {
                if in_pod(c) && docs.insert(c.doc_id.as_str()) {
                    hot.entry(&c.doc_id).or_insert((0, c)).0 += 1;
                }
            }
        }

        let mut zero_hit_queries: Vec<ZeroHitQuery> = zero
            .into_iter()
            .map(|(q, (count, last_at, who))| ZeroHitQuery {
                query: clip(q),
                count,
                last_at: last_at.to_string(),
                principals: who.len() as u32,
            })
            .collect();
        zero_hit_queries.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| b.last_at.cmp(&a.last_at))
                .then_with(|| a.query.cmp(&b.query))
        });
        zero_hit_queries.truncate(ZERO_HIT_CAP);

        let mut top_queries: Vec<TopQuery> = top
            .into_iter()
            .map(|(q, (count, hits))| TopQuery {
                query: clip(q),
                count,
                avg_hits: (hits as f64 / count as f64 * 100.0).round() / 100.0,
            })
            .collect();
        top_queries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.query.cmp(&b.query)));
        top_queries.truncate(TOP_QUERY_CAP);

        let mut hot_docs: Vec<HotDoc> = hot
            .values()
            .map(|(hits, c)| HotDoc {
                uri: c.section.uri.clone(),
                title: c.section.title.clone(),
                hits: *hits,
            })
            .collect();
        hot_docs.sort_by(|a, b| b.hits.cmp(&a.hits).then_with(|| a.uri.cmp(&b.uri)));
        hot_docs.truncate(HOT_DOC_CAP);

        let hit_docs: HashSet<&str> = hot.keys().copied().collect();
        let deadwood = self.deadwood(lens, f.pod.as_deref(), &hit_docs)?;

        let mut by_principal: Vec<PrincipalUsage> = by_principal
            .into_iter()
            .map(|(p, (events, zero_hit))| PrincipalUsage {
                principal: p.to_string(),
                events,
                zero_hit,
            })
            .collect();
        by_principal.sort_by(|a, b| {
            b.events
                .cmp(&a.events)
                .then_with(|| a.principal.cmp(&b.principal))
        });
        by_principal.truncate(PRINCIPAL_CAP);

        let recent_events = events
            .iter()
            .filter_map(|e| {
                let found: Vec<&Chunk> = e.chunks.iter().filter_map(|id| chunks.get(id)).collect();
                if f.pod.is_some() && !found.iter().any(|c| in_pod(c)) {
                    return None;
                }
                // A kb_read query is the document reference itself: show it
                // only when the caller can see at least one chunk it read.
                let query = if e.tool == "kb_read" && found.is_empty() {
                    String::new()
                } else {
                    clip(&e.query)
                };
                Some(RecentEvent {
                    id: e.id.clone(),
                    at: e.at.clone(),
                    principal: e.principal.clone(),
                    tool: e.tool.clone(),
                    intent: e.intent.clone(),
                    query,
                    as_of: e.as_of.clone(),
                    latency_ms: e.latency_ms,
                    hit_count: e.chunks.len() as u32,
                    sections: found.into_iter().map(|c| c.section.clone()).collect(),
                })
            })
            .take(RECENT_CAP)
            .collect();

        Ok(KbRetrievalTelemetry {
            contract: CONTRACT,
            since: f.since,
            totals,
            zero_hit_queries,
            top_queries,
            hot_docs,
            deadwood,
            by_principal,
            recent_events,
            chunk_resolution_note: CHUNK_RESOLUTION_NOTE,
        })
    }

    fn totals(&self, events: &[Event], f: &Filter) -> KbResult<TelemetryTotals> {
        let mut latencies: Vec<u64> = events.iter().map(|e| e.latency_ms).collect();
        latencies.sort_unstable();
        let principals: HashSet<&str> = events.iter().map(|e| e.principal.as_str()).collect();
        // Hydrations are kb_context packs: a filter on another tool excludes them.
        let (hydrations, avg) = if f.tool.is_some_and(|t| t != "kb_context") {
            (0, None)
        } else {
            self.conn
                .prepare_cached(
                    "SELECT count(*), avg(tokens_used) FROM kb_hydrations
                     WHERE org_id = :org AND created_at >= :since AND (:principal IS NULL OR principal = :principal)",
                )?
                .query_row(
                    named_params! {":org": self.org_id, ":since": f.since, ":principal": f.principal},
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?)),
                )?
        };
        Ok(TelemetryTotals {
            events: events.len() as u32,
            principals: principals.len() as u32,
            zero_hit: events.iter().filter(|e| e.zero_hit()).count() as u32,
            p50_ms: percentile(&latencies, 50.0),
            p95_ms: percentile(&latencies, 95.0),
            hydrations: hydrations as u32,
            avg_pack_tokens: avg.filter(|_| hydrations > 0).map(|a| a.round() as u64),
        })
    }

    /// Chunks in `ids` the lens may see, with their document and section.
    fn visible_chunks(&self, lens: &Lens, ids: &HashSet<&str>) -> KbResult<HashMap<String, Chunk>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let ids: Vec<&str> = ids.iter().copied().collect();
        let sql = format!(
            "SELECT c.id, c.breadcrumb, c.anchor, d.id, d.title, d.lane, d.path, p.slug
             FROM kb_law_chunks c JOIN kb_law_documents d ON d.id = c.document_id JOIN kb_pods p ON p.id = d.pod_id
             WHERE c.id IN (SELECT value FROM json_each(:ids)) AND d.org_id = :org AND {LENS_SQL}"
        );
        let rows = self
            .conn
            .prepare_cached(&sql)?
            .query_map(
                named_params! {":ids": json(&ids), ":org": self.org_id, ":pods": json(&lens.pods),
                ":clear": json(&lens.clearances()), ":scopes": json(&lens.scopes)},
                |r| {
                    let pod: String = r.get(7)?;
                    let lane: String = r.get(5)?;
                    let path: String = r.get(6)?;
                    Ok((
                        r.get::<_, String>(0)?,
                        Chunk {
                            doc_id: r.get(3)?,
                            section: ReplaySection {
                                uri: format!("pod://{pod}/{lane}/{path}"),
                                title: r.get(4)?,
                                breadcrumb: r.get(1)?,
                                anchor: r.get(2)?,
                            },
                            pod,
                        },
                    ))
                },
            )?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// Active documents the lens may see that no event in the window returned,
    /// least recently updated first.
    fn deadwood(
        &self,
        lens: &Lens,
        pod: Option<&str>,
        hit: &HashSet<&str>,
    ) -> KbResult<Vec<Deadwood>> {
        let sql = format!(
            "SELECT d.id, d.title, 'pod://' || p.slug || '/' || d.lane || '/' || d.path AS uri, d.updated_at
             FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id
             WHERE d.org_id = :org AND d.lifecycle = 'active' AND {LENS_SQL} AND (:pod IS NULL OR p.slug = :pod)
             ORDER BY d.updated_at, uri"
        );
        let mut out = Vec::new();
        let mut st = self.conn.prepare_cached(&sql)?;
        let rows = st.query_map(
            named_params! {":org": self.org_id, ":pods": json(&lens.pods), ":clear": json(&lens.clearances()),
            ":scopes": json(&lens.scopes), ":pod": pod},
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    Deadwood {
                        title: r.get(1)?,
                        uri: r.get(2)?,
                        updated_at: r.get(3)?,
                    },
                ))
            },
        )?;
        for row in rows {
            let (id, d) = row?;
            if hit.contains(id.as_str()) {
                continue;
            }
            out.push(d);
            if out.len() == DEADWOOD_CAP {
                break;
            }
        }
        Ok(out)
    }

    /// Delete `kb_retrieval_events` and `kb_hydrations` rows older than
    /// `retain_days` days. Rows from the current window are untouched.
    pub fn prune_telemetry(&self, retain_days: u32) -> KbResult<PruneSummary> {
        if retain_days == 0 {
            return Err(KbError::BadRequest("retain_days must be at least 1".into()));
        }
        let cutoff = format_iso(retention_cutoff(
            time::OffsetDateTime::now_utc(),
            retain_days,
        )?);
        let events = self.conn.execute(
            "DELETE FROM kb_retrieval_events WHERE org_id = ?1 AND created_at < ?2",
            rusqlite::params![self.org_id, cutoff],
        )?;
        let hydrations = self.conn.execute(
            "DELETE FROM kb_hydrations WHERE org_id = ?1 AND created_at < ?2",
            rusqlite::params![self.org_id, cutoff],
        )?;
        Ok(PruneSummary { events, hydrations })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_rank_percentiles() {
        assert_eq!(percentile(&[], 50.0), None);
        assert_eq!(percentile(&[7], 95.0), Some(7));
        let v: Vec<u64> = (1..=20).collect();
        assert_eq!(percentile(&v, 50.0), Some(10));
        assert_eq!(percentile(&v, 95.0), Some(19));
    }

    #[test]
    fn retention_cutoff_overflow_is_bad_request() {
        let now = time::OffsetDateTime::now_utc();
        assert!(matches!(
            retention_cutoff(now, u32::MAX),
            Err(KbError::BadRequest(_))
        ));
        assert!(retention_cutoff(now, 30).is_ok());
    }

    #[test]
    fn clip_is_char_safe() {
        let q = "é".repeat(300);
        assert_eq!(clip(&q).chars().count(), QUERY_CHARS);
    }

    #[test]
    fn validation_fails_closed() {
        let q = |since: &str, tool: &str| TelemetryQuery {
            since: Some(since.into()),
            tool: Some(tool.into()),
            ..Default::default()
        };
        assert!(q("yesterday", "").validate().is_err());
        assert!(q("2026-01-02", "").validate().is_err());
        assert!(q("", "kb_delete").validate().is_err());
        let ok = q("2026-01-02T05:00:00+05:00", "kb_search")
            .validate()
            .unwrap();
        assert_eq!(ok.since, "2026-01-02T00:00:00.000Z");
        assert_eq!(ok.tool, Some("kb_search"));
        let pod = TelemetryQuery {
            pod: Some("Not A Slug".into()),
            ..Default::default()
        };
        assert!(pod.validate().is_err());
    }
}
