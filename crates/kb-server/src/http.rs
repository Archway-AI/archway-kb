//! HTTP JSON API from `openapi-kb-v1.json`, plus `GET /v1/kb/events` (SSE) for live reload.

use crate::App;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::Stream;
use kb_core::config::{Config, PrincipalConfig};
use kb_store_sqlite::api::*;
use kb_store_sqlite::ingest::{IndexMode, state_path};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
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
        KbError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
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
    let tokenless = !has_tokens(&h.app.config);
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
    let with_tokens: Vec<&PrincipalConfig> = app
        .config
        .principals
        .iter()
        .filter(|p| p.token_sha256.is_some())
        .collect();
    if with_tokens.is_empty() {
        return app.config.principal(None).map_err(KbError::Internal);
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
        app.with(who, |s, l, _| {
            s.raw_doc(l, &id.to_lowercase(), &app.root, &app.config)
        })
    })
    .await
}

async fn rename_preview(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    blocking(&h, &headers, false, move |app, who| {
        let input = body::<KbRenamePreviewInput>(&b)?;
        app.with(who, |s, l, _| {
            s.rename_preview(l, &app.root, &app.config, input)
        })
    })
    .await
}

async fn list_docs(State(h): State<Http>, headers: HeaderMap) -> Response {
    blocking(&h, &headers, false, |app, who| {
        app.with(who, |s, l, _| s.list_docs(l, &app.root, &app.config))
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
        app.with(who, |s, l, _| {
            s.list_proposals(l, &app.config, status, q.get("cursor").map(String::as_str))
        })
    })
    .await
}

async fn create_proposal(State(h): State<Http>, headers: HeaderMap, b: Bytes) -> Response {
    let r = blocking(&h, &headers, true, move |app, who| {
        let input = body::<KbProposeUpdateInput>(&b)?;
        app.with(who, |s, l, _| s.propose(l, &app.config, input))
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
    blocking(&h, &headers, false, move |app, who| {
        let d = body::<ProposalDecision>(&b)?;
        app.with(who, |s, l, _| {
            s.decide(l, &app.config, &id.to_lowercase(), d)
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
        .route("/v1/kb/graph/{id}", get(graph))
        .route("/v1/kb/hydrate", post(hydrate))
        .route(
            "/v1/kb/proposals",
            get(list_proposals).post(create_proposal),
        )
        .route("/v1/kb/proposals/{id}/decision", post(decide))
        .route("/v1/kb/events", get(events))
        .layer(middleware::from_fn_with_state(h.clone(), guard))
        .with_state(h)
}

/// Re-run the incremental index every `secs` and announce changes over SSE.
pub async fn watch(h: Http, secs: u64) {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(secs.max(1)));
    loop {
        tick.tick().await;
        let app = h.app.clone();
        let changed = tokio::task::spawn_blocking(move || {
            let mut store = app.store.lock().ok()?;
            let st = state_path(&app.db);
            let r = store
                .index(
                    &app.root,
                    &app.config,
                    IndexMode::Incremental,
                    app.embedder.as_deref(),
                    Some(&st),
                )
                .ok()?;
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
