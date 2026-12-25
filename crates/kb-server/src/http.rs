//! HTTP JSON API from `openapi-kb-v1.json`, plus `GET /v1/kb/events` (SSE) for live reload.

use crate::{App, connect};
use axum::Router;
use axum::body::Bytes;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::Stream;
use kb_core::config::{Config, PrincipalConfig};
use kb_core::hub::AttachRequest;
use kb_core::model::{CONTRACT, Lane, PodKind};
use kb_store_sqlite::api::*;
use kb_store_sqlite::ingest::{IndexMode, IndexReport};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::broadcast;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;

#[derive(Clone)]
pub struct Http {
    pub app: Arc<App>,
    pub events: broadcast::Sender<String>,
}

fn status(e: &KbError) -> StatusCode {
    match e {
        KbError::BadRequest(_) => StatusCode::BAD_REQUEST,
        KbError::Unauthorized => StatusCode::UNAUTHORIZED,
        KbError::Forbidden | KbError::ReadOnly(_) => StatusCode::FORBIDDEN,
        KbError::NotFound => StatusCode::NOT_FOUND,
        KbError::Conflict(_) => StatusCode::CONFLICT,
        KbError::Internal(_) | KbError::AttachIndexFailed(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn reply<T: serde::Serialize>(r: KbResult<T>, created: bool) -> Response {
    match r {
        Ok(v) => {
            let code = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (code, axum::Json(serde_json::to_value(v).unwrap())).into_response()
        }
        Err(e) => (status(&e), axum::Json(e.body())).into_response(),
    }
}

fn sha256_hex(s: &str) -> String {
    kb_core::ids::sha256_hex(s.as_bytes())
}

/// True when any principal has a bearer token: then every request must carry one.
pub fn has_tokens(config: &Config) -> bool {
    config.principals.iter().any(|p| p.token_sha256.is_some())
}

/// `127.0.0.1`, `localhost` or `[::1]`, with an optional port.
fn loopback_authority(a: &str) -> bool {
    let port_ok = |p: &str| !p.is_empty() && p.parse::<u16>().is_ok();
    let host = if let Some(rest) = a.strip_prefix('[') {
        match rest.split_once(']') {
            Some((ip, "")) => ip,
            Some((ip, tail)) if tail.strip_prefix(':').is_some_and(port_ok) => ip,
            _ => return false,
        }
    } else {
        match a.split_once(':') {
            Some((h, p)) if port_ok(p) => h,
            Some(_) => return false,
            None => a,
        }
    };
    host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")
}

/// `http(s)://` plus a loopback authority and nothing else.
fn loopback_origin(o: &str) -> bool {
    o.strip_prefix("http://")
        .or_else(|| o.strip_prefix("https://"))
        .is_some_and(loopback_authority)
}

fn is_json(ct: Option<&header::HeaderValue>) -> bool {
    ct.and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
}

fn refuse(code: StatusCode, kind: &str, message: &str) -> Response {
    (
        code,
        axum::Json(serde_json::json!({ "error": { "code": kind, "message": message } })),
    )
        .into_response()
}

/// Browser-facing guards, before any handler runs. Tokenless serve answers only
/// loopback `Host`s (DNS rebinding) and no foreign `Origin`; with tokens a foreign
/// `Origin` still may not mutate. Bodies must be `application/json`, which a
/// cross-site form or `text/plain` simple request cannot send without a preflight.
async fn guard(State(h): State<Http>, req: Request, next: Next) -> Response {
    let tokenless = match h.app.config() {
        Ok(c) => !has_tokens(&c),
        Err(e) => return reply::<()>(Err(e), false),
    };
    let headers = req.headers();
    if tokenless {
        let host = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .or_else(|| req.uri().authority().map(|a| a.as_str()));
        if !host.is_some_and(loopback_authority) {
            return refuse(
                StatusCode::FORBIDDEN,
                "forbidden",
                "Host must be 127.0.0.1, localhost or [::1] when serve has no tokens",
            );
        }
    }
    let method = req.method().clone();
    let mutating = !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS);
    if let Some(o) = headers.get(header::ORIGIN)
        && (tokenless || mutating)
        && !o.to_str().is_ok_and(loopback_origin)
    {
        return refuse(
            StatusCode::FORBIDDEN,
            "forbidden",
            "cross-origin requests are refused",
        );
    }
    if matches!(method, Method::POST | Method::PUT | Method::PATCH)
        && !is_json(headers.get(header::CONTENT_TYPE))
    {
        return refuse(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json",
        );
    }
    next.run(req).await
}

/// Without bearer tokens `serve` is local-only: refuse anything but 127.0.0.1 or [::1].
pub fn check_bind(addr: &str, config: &Config) -> Result<(), String> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
    if has_tokens(config) {
        return Ok(());
    }
    let addrs: Vec<_> = addr
        .to_socket_addrs()
        .map_err(|e| format!("bad --addr {addr}: {e}"))?
        .collect();
    let local =
        |ip: IpAddr| ip == IpAddr::V4(Ipv4Addr::LOCALHOST) || ip == IpAddr::V6(Ipv6Addr::LOCALHOST);
    if addrs.is_empty() || addrs.iter().any(|a| !local(a.ip())) {
        return Err(format!(
            "refusing to serve on {addr} without bearer tokens; bind a loopback address (127.0.0.1 or [::1]) or set token_sha256 on every principal"
        ));
    }
    Ok(())
}

/// Bearer token -> principal. With no tokens configured the server is local-only
/// and every caller is the default principal.
pub fn principal_for(app: &App, headers: &HeaderMap) -> KbResult<PrincipalConfig> {
    let config = app.config()?;
    let with_tokens: Vec<&PrincipalConfig> = config
        .principals
        .iter()
        .filter(|p| p.token_sha256.is_some())
        .collect();
    if with_tokens.is_empty() {
        return config.principal(None).map_err(KbError::Internal);
    }
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(KbError::Unauthorized)?;
    let h = sha256_hex(token.trim());
    with_tokens
        .into_iter()
        .find(|p| p.token_sha256.as_deref() == Some(h.as_str()))
        .cloned()
        .ok_or(KbError::Unauthorized)
}

async fn blocking<T, F>(h: &Http, headers: &HeaderMap, created: bool, f: F) -> Response
where
    T: serde::Serialize + Send + 'static,
    F: FnOnce(&App, &PrincipalConfig) -> KbResult<T> + Send + 'static,
{
    let who = match principal_for(&h.app, headers) {
        Ok(p) => p,
        Err(e) => return reply::<()>(Err(e), false),
    };
    let app = h.app.clone();
    match tokio::task::spawn_blocking(move || f(&app, &who)).await {
        Ok(r) => reply(r, created),
        Err(e) => reply::<()>(Err(KbError::Internal(e.to_string())), false),
    }
}

fn body<T: serde::de::DeserializeOwned>(b: &Bytes) -> KbResult<T> {
    serde_json::from_slice(b).map_err(|e| KbError::BadRequest(e.to_string()))
}

async fn search(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let input = body::<KbSearchInput>(&b)?.validate()?;
        app.with(who, |s, l, e| s.search(l, &input, e))
    })
    .await
}

async fn debug_search(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let req = body::<DebugSearchRequest>(&b)?;
        app.with(who, |s, l, e| s.debug_search(l, req, e))
    })
    .await
}

#[derive(Deserialize)]
struct AsOf {
    as_of: Option<String>,
}

async fn read_doc(
    State(h): State<Http>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<AsOf>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        uuidv7(&id)?;
        let input = KbReadInput {
            doc_ref: id,
            as_of: q.as_of,
            anchor: None,
        };
        app.with(who, |s, l, _| s.read(l, input))
    })
    .await
}

fn uuidv7(id: &str) -> KbResult<()> {
    if kb_core::patterns::UUIDV7.is_match(&id.to_lowercase()) {
        Ok(())
    } else {
        Err(KbError::BadRequest("id must be a UUIDv7".into()))
    }
}

async fn read_raw_doc(
    State(h): State<Http>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        uuidv7(&id)?;
        let cfg = app.config()?;
        app.with(who, |s, l, _| {
            s.raw_doc(l, &id.to_lowercase(), &app.root, &cfg)
        })
    })
    .await
}

async fn rename_preview(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let input = body::<KbRenamePreviewInput>(&b)?;
        let cfg = app.config()?;
        app.with(who, |s, l, _| s.rename_preview(l, &app.root, &cfg, input))
    })
    .await
}

async fn list_docs(State(h): State<Http>, headers: HeaderMap) -> Response {
    blocking(&h, &headers, false, |app, who| {
        let cfg = app.config()?;
        app.with(who, |s, l, _| s.list_docs(l, &app.root, &cfg))
    })
    .await
}

async fn bases(State(h): State<Http>, headers: HeaderMap) -> Response {
    blocking(&h, &headers, false, |app, who| {
        app.with(who, |s, l, _| s.bases(l))
    })
    .await
}

#[derive(Deserialize)]
struct Depth {
    depth: Option<u32>,
}

async fn graph(
    State(h): State<Http>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<Depth>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        app.with(who, |s, l, _| s.graph(l, &id, q.depth.unwrap_or(1)))
    })
    .await
}

async fn hydrate(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let input = body::<KbContextInput>(&b)?;
        app.with(who, |s, l, e| s.context(l, input, e))
    })
    .await
}

async fn list_proposals(
    State(h): State<Http>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let status = match q.get("status") {
            Some(s) => Some(
                ProposalStatus::parse(s)
                    .ok_or_else(|| KbError::BadRequest("unknown status".into()))?,
            ),
            None => None,
        };
        let cfg = app.config()?;
        app.with(who, |s, l, _| {
            s.list_proposals(l, &cfg, status, q.get("cursor").map(String::as_str))
        })
    })
    .await
}

async fn create_proposal(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    let r = blocking(&h, &headers, true, move |app, who| {
        let input = body::<KbProposeUpdateInput>(&b)?;
        let cfg = app.config()?;
        app.with(who, |s, l, _| s.propose(l, &cfg, input))
    })
    .await;
    if r.status() == StatusCode::CREATED {
        let _ = h.events.send("proposal".into());
    }
    r
}

async fn decide(
    State(h): State<Http>,
    headers: HeaderMap,
    Path(id): Path<String>,
    b: Bytes,
) -> Response {
    let r = blocking(&h, &headers, false, move |app, who| {
        let d = body::<ProposalDecision>(&b)?;
        let cfg = app.config()?;
        app.with(who, |s, l, _| s.decide(l, &cfg, &id.to_lowercase(), d))
    })
    .await;
    if r.status() == StatusCode::OK {
        let _ = h.events.send("proposal".into());
    }
    r
}

#[derive(Deserialize)]
struct VaultGraphQuery {
    pod: Option<String>,
    lane: Option<String>,
    limit: Option<u32>,
    include_unresolved: Option<String>,
}

async fn vault_graph(
    State(h): State<Http>,
    headers: HeaderMap,
    Query(q): Query<VaultGraphQuery>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let lane = match q.lane.as_deref() {
            None | Some("") => None,
            Some(l) => Some(
                Lane::parse(l)
                    .ok_or_else(|| KbError::BadRequest("lane must be law or evidence".into()))?,
            ),
        };
        let pod = q.pod.as_deref().filter(|p| !p.is_empty());
        let include_unresolved = match q.include_unresolved.as_deref() {
            None | Some("" | "0" | "false") => false,
            Some("1" | "true") => true,
            Some(_) => {
                return Err(KbError::BadRequest(
                    "include_unresolved must be 1 or 0".into(),
                ));
            }
        };
        app.with(who, |s, l, _| {
            s.vault_graph(l, pod, lane, q.limit.unwrap_or(2000), include_unresolved)
        })
    })
    .await
}

async fn telemetry(
    State(h): State<Http>,
    headers: HeaderMap,
    q: Result<Query<kb_store_sqlite::telemetry::TelemetryQuery>, QueryRejection>,
) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        operator(who)?;
        let Query(q) = q.map_err(|e| KbError::BadRequest(e.body_text()))?;
        app.with(who, |s, l, _| s.retrieval_telemetry(l, &q))
    })
    .await
}

/// Pod management, re-index, connect snippets and telemetry belong to the operator.
fn operator(who: &PrincipalConfig) -> KbResult<()> {
    if who.can_decide {
        Ok(())
    } else {
        Err(KbError::Forbidden)
    }
}

#[derive(Serialize)]
struct PodRow {
    slug: String,
    kind: PodKind,
    title: String,
    description: String,
    group: Option<String>,
    external: bool,
    read_only: bool,
    document_count: u32,
    /// Local filesystem locations, shown only to principals with `can_decide`.
    path: Option<String>,
    subdir: Option<String>,
}

/// Every mounted pod the caller's lens may see, with lens-clamped counts.
fn pod_rows(app: &App, cfg: &Config, who: &PrincipalConfig) -> KbResult<Vec<PodRow>> {
    let mounts = cfg.validate(&app.root).map_err(KbError::Internal)?;
    let counts: HashMap<String, u32> = app
        .with(who, |s, l, _| s.bases(l))?
        .bases
        .into_iter()
        .map(|b| (b.slug, b.document_count))
        .collect();
    Ok(mounts
        .into_iter()
        .filter_map(|m| {
            let document_count = *counts.get(&m.slug)?;
            let (path, subdir) = if who.can_decide {
                let subdir = cfg.pods.get(&m.slug).and_then(|p| p.subdir.clone());
                (Some(m.repo_root.display().to_string()), subdir)
            } else {
                (None, None)
            };
            Some(PodRow {
                kind: m.kind,
                title: m.title,
                description: m.description,
                group: m.group,
                external: m.external,
                read_only: m.read_only,
                document_count,
                path,
                subdir,
                slug: m.slug,
            })
        })
        .collect())
}

#[derive(Serialize)]
struct PodsResponse {
    contract: &'static str,
    is_hub: bool,
    can_manage: bool,
    /// The caller's `pods` allowlist, sorted, or `null` when it holds `*`.
    /// Studio warns before attaching a pod the caller would not see.
    principal_pods: Option<Vec<String>>,
    pods: Vec<PodRow>,
}

/// `None` for a `*` principal; else its named pods, sorted and deduplicated.
fn principal_pods(who: &PrincipalConfig) -> Option<Vec<String>> {
    if who.pods.iter().any(|p| p == "*") {
        return None;
    }
    let mut pods = who.pods.clone();
    pods.sort();
    pods.dedup();
    Some(pods)
}

async fn pods(State(h): State<Http>, headers: HeaderMap) -> Response {
    blocking(&h, &headers, false, |app, who| {
        let cfg = app.config()?;
        let is_hub = cfg.pod.is_none();
        Ok(PodsResponse {
            contract: CONTRACT,
            is_hub,
            can_manage: who.can_decide && is_hub,
            principal_pods: principal_pods(who),
            pods: pod_rows(app, &cfg, who)?,
        })
    })
    .await
}

#[derive(Serialize)]
struct IndexSummary {
    mode: String,
    scanned: usize,
    indexed: usize,
    unchanged: usize,
    removed: usize,
    quarantined: usize,
    chunks: usize,
    elapsed_ms: u64,
}

impl IndexSummary {
    fn new(r: IndexReport, started: Instant) -> Self {
        IndexSummary {
            mode: r.mode,
            scanned: r.scanned,
            indexed: r.indexed,
            unchanged: r.unchanged,
            removed: r.removed,
            quarantined: r.quarantined,
            chunks: r.chunks,
            elapsed_ms: started.elapsed().as_millis() as u64,
        }
    }
}

#[derive(Serialize)]
struct PodsChanged {
    contract: &'static str,
    slug: String,
    pods: Vec<PodRow>,
    index: IndexSummary,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AttachInput {
    path: String,
    slug: Option<String>,
    subdir: Option<String>,
    title: Option<String>,
    description: Option<String>,
    group: Option<String>,
    kind: Option<PodKind>,
    read_only: Option<bool>,
}

fn given(s: Option<String>) -> Option<String> {
    s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Send `reindexed` when the mutation answered `ok`.
fn announce(h: &Http, r: &Response, ok: StatusCode) {
    if r.status() == ok {
        let _ = h.events.send("reindexed".into());
    }
}

async fn attach_pod(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    let r = blocking(&h, &headers, true, move |app, who| {
        operator(who)?;
        let input = body::<AttachInput>(&b)?;
        let path = PathBuf::from(input.path.trim());
        if path.as_os_str().is_empty() {
            return Err(KbError::BadRequest("path is required".into()));
        }
        let req = AttachRequest {
            // Relative to the vault root, as `[pods.<slug>] path` is.
            path: app.root.join(path),
            slug: given(input.slug),
            subdir: given(input.subdir),
            title: given(input.title),
            description: given(input.description),
            group: given(input.group),
            kind: input.kind,
            read_only: input.read_only.unwrap_or(false),
        };
        let started = Instant::now();
        let (slug, report) = app.remount(|_, cfg| {
            kb_core::hub::plan_attach(cfg, &app.root, req).map_err(KbError::BadRequest)
        })?;
        // The code says the pod is mounted; the message is the index error alone.
        let report = report.map_err(|e| KbError::AttachIndexFailed(e.message()))?;
        let index = IndexSummary::new(report, started);
        Ok(PodsChanged {
            contract: CONTRACT,
            pods: pod_rows(app, &app.config()?, who)?,
            slug,
            index,
        })
    })
    .await;
    announce(&h, &r, StatusCode::CREATED);
    r
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DetachInput {
    slug: String,
}

async fn detach_pod(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    let r = blocking(&h, &headers, false, move |app, who| {
        operator(who)?;
        let slug = body::<DetachInput>(&b)?.slug;
        let started = Instant::now();
        let (slug, report) = app.remount(|store, cfg| {
            let next = kb_core::hub::plan_detach(cfg, &app.root, &slug)
                .ok_or(KbError::NotFound)?
                .map_err(KbError::BadRequest)?;
            let open = store.open_proposals_in(&slug)?;
            if open > 0 {
                return Err(KbError::Conflict(format!(
                    "pod {slug} has {open} open proposal(s) targeting its documents; decide them before detaching"
                )));
            }
            Ok((slug, next))
        })?;
        let index = IndexSummary::new(report?, started);
        Ok(PodsChanged {
            contract: CONTRACT,
            pods: pod_rows(app, &app.config()?, who)?,
            slug,
            index,
        })
    })
    .await;
    announce(&h, &r, StatusCode::OK);
    r
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct IndexInput {
    full: Option<bool>,
}

#[derive(Serialize)]
struct IndexResponse {
    contract: &'static str,
    #[serde(flatten)]
    summary: IndexSummary,
}

async fn reindex(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    let r = blocking(&h, &headers, false, move |app, who| {
        operator(who)?;
        let input = if b.is_empty() {
            IndexInput::default()
        } else {
            body::<IndexInput>(&b)?
        };
        let mode = if input.full == Some(true) {
            IndexMode::Full
        } else {
            IndexMode::Incremental
        };
        let started = Instant::now();
        let report = app.index(mode)?;
        Ok(IndexResponse {
            contract: CONTRACT,
            summary: IndexSummary::new(report, started),
        })
    })
    .await;
    announce(&h, &r, StatusCode::OK);
    r
}

#[derive(Serialize)]
struct ConnectResponse {
    contract: &'static str,
    binary: String,
    vault: String,
    claude_json: String,
    codex_toml: String,
    cursor_json: String,
    agents_snippet: &'static str,
}

async fn connect_snippets(State(h): State<Http>, headers: HeaderMap) -> Response {
    blocking(&h, &headers, false, |app, who| {
        operator(who)?;
        let vault = connect::vault_arg(&app.root).map_err(KbError::Internal)?;
        let binary = connect::current_binary();
        let name = connect::DEFAULT_SERVER_NAME;
        let json = serde_json::to_string_pretty(&connect::mcp_json(name, &binary, &vault))
            .map_err(|e| KbError::Internal(e.to_string()))?
            + "\n";
        Ok(ConnectResponse {
            contract: CONTRACT,
            codex_toml: connect::codex_toml(name, &binary, &vault),
            claude_json: json.clone(),
            cursor_json: json,
            agents_snippet: connect::AGENTS_SNIPPET,
            binary,
            vault,
        })
    })
    .await
}

async fn events(State(h): State<Http>, headers: HeaderMap) -> Response {
    if let Err(e) = principal_for(&h.app, &headers) {
        return reply::<()>(Err(e), false);
    }
    let stream: std::pin::Pin<
        Box<dyn Stream<Item = Result<Event, std::convert::Infallible>> + Send>,
    > = Box::pin(BroadcastStream::new(h.events.subscribe()).filter_map(|m| {
        m.ok()
            .map(|kind| Ok(Event::default().event(kind).data("{}")))
    }));
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

pub fn router(h: Http) -> Router {
    Router::new()
        .route("/v1/kb/search", post(search))
        .route("/v1/kb/debug/search", post(debug_search))
        .route("/v1/kb/docs", get(list_docs))
        .route("/v1/kb/docs/{id}", get(read_doc))
        .route("/v1/kb/docs/{id}/raw", get(read_raw_doc))
        .route("/v1/kb/rename/preview", post(rename_preview))
        .route("/v1/kb/bases", get(bases))
        .route("/v1/kb/graph", get(vault_graph))
        .route("/v1/kb/graph/{id}", get(graph))
        .route("/v1/kb/hydrate", post(hydrate))
        .route(
            "/v1/kb/proposals",
            get(list_proposals).post(create_proposal),
        )
        .route("/v1/kb/proposals/{id}/decision", post(decide))
        .route("/v1/kb/pods", get(pods))
        .route("/v1/kb/pods/attach", post(attach_pod))
        .route("/v1/kb/pods/detach", post(detach_pod))
        .route("/v1/kb/index", post(reindex))
        .route("/v1/kb/connect", get(connect_snippets))
        .route("/v1/kb/telemetry/retrieval", get(telemetry))
        .route("/v1/kb/events", get(events))
        .layer(middleware::from_fn_with_state(h.clone(), guard))
        .with_state(h)
}

/// How often `serve --retain-days` prunes telemetry after the startup pass.
pub const PRUNE_EVERY_SECS: u64 = 3600;

/// Prune retrieval telemetry older than `days` every [`PRUNE_EVERY_SECS`].
/// `serve` runs the first pass itself before it listens.
pub async fn prune_telemetry(app: Arc<App>, days: u32) {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(PRUNE_EVERY_SECS));
    tick.tick().await;
    loop {
        tick.tick().await;
        let app = app.clone();
        if let Ok(Err(e)) = tokio::task::spawn_blocking(move || app.prune_telemetry(days)).await {
            eprintln!("archway-kb: telemetry prune failed: {}", e.message());
        }
    }
}

/// Re-run the incremental index every `secs` and announce changes over SSE.
pub async fn watch(h: Http, secs: u64) {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(secs.max(1)));
    loop {
        tick.tick().await;
        let app = h.app.clone();
        let changed = tokio::task::spawn_blocking(move || {
            let r = app.index(IndexMode::Incremental).ok()?;
            Some(r.indexed + r.removed + r.quarantined)
        })
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
        if changed > 0 {
            let _ = h.events.send("reindexed".into());
        }
    }
}
