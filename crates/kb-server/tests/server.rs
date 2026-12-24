#[path = "../../kb-core/tests/common/mounts.rs"]
mod mounts;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use kb_core::config::{Config, PrincipalConfig};
use kb_core::model::Clearance;
use kb_server::App;
use kb_server::http::{Http, router};
use kb_server::mcp::{TOOL_NAMES, TOOLS_JSON, handle_line};
use kb_store_sqlite::Store;
use kb_store_sqlite::ingest::IndexMode;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

const OPENAPI: &str = include_str!("../../../packages/kb-contract/schema/openapi-kb-v1.json");

fn validate(schema: &Value, v: &Value) -> Vec<String> {
    let val = jsonschema::options()
        .with_draft(jsonschema::Draft::Draft202012)
        .should_validate_formats(true)
        .build(schema)
        .unwrap();
    val.iter_errors(v)
        .map(|e| format!("{e} at {}", e.instance_path))
        .collect()
}

fn openapi_conforms(component: &str, v: &Value) {
    let mut doc: Value = serde_json::from_str(OPENAPI).unwrap();
    doc["$ref"] = json!(format!("#/components/schemas/{component}"));
    let errs = validate(&doc, v);
    assert!(errs.is_empty(), "{component}: {errs:?}\n{v:#}");
}

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn doc(title: &str, extra: &str, body: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: policy\nauthority: ops\nlifecycle: active\n{extra}---\n# {title}\n{body}\n"
    )
}

fn app(config: Config) -> (tempfile::TempDir, Arc<App>) {
    app_with(config, &[])
}

/// Principals from an `archway-kb.toml` body, parsed exactly as `serve` parses them.
fn config(toml: &str) -> Config {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("archway-kb.toml"), toml).unwrap();
    Config::load(d.path()).expect("archway-kb.toml parses")
}

fn sha(token: &str) -> String {
    kb_core::ids::sha256_hex(token.as_bytes())
}

fn app_with(config: Config, extra: &[(&str, String)]) -> (tempfile::TempDir, Arc<App>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (rel, text) in extra {
        write(root, rel, text);
    }
    write(
        root,
        "archway/law/refunds.md",
        &doc(
            "Refunds",
            "id: 019b4a2e-0000-7000-8000-000000000001\n",
            "## Window\nRefunds within thirty days.",
        ),
    );
    write(
        root,
        "archway/law/shipping.md",
        &doc("Shipping", "", "Ships in two days. See [[refunds]]."),
    );
    write(
        root,
        "personal-sam/law/private.md",
        &doc(
            "Private",
            "id: 019b4a2e-0000-7000-8000-000000000002\n",
            "Zebra refunds diary.",
        ),
    );
    write(
        root,
        "client-northstar/law/northstar.md",
        &doc(
            "Northstar",
            "",
            "Timeshare refunds escalate to the resort desk.",
        ),
    );
    let db = root.join(".archway-kb/kb.db");
    let mut store = Store::open(&db, &config.org_id()).unwrap();
    store
        .index(root, &config, IndexMode::Full, None, None)
        .unwrap();
    let app = App {
        store: Mutex::new(store),
        config,
        embedder: None,
        root: root.to_path_buf(),
        db,
    };
    (dir, Arc::new(app))
}

fn http(app: Arc<App>) -> axum::Router {
    let (tx, _) = tokio::sync::broadcast::channel(8);
    router(Http { app, events: tx })
}

async fn call(
    r: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut headers = vec![
        ("host", "127.0.0.1:7317".to_string()),
        ("content-type", "application/json".to_string()),
    ];
    if let Some(t) = token {
        headers.push(("authorization", format!("Bearer {t}")));
    }
    raw(r, method, uri, body.map(|b| b.to_string()), &headers).await
}

/// One request with exactly these headers.
async fn raw(
    r: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<String>,
    headers: &[(&str, String)],
) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        req = req.header(*k, v);
    }
    let req = req.body(body.map_or(Body::empty(), Body::from)).unwrap();
    let resp = r.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn http_routes_match_openapi() {
    let (_d, app) = app(Config::default());
    let r = http(app);
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/search",
        Some(json!({"query": "refunds"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbSearchOutput", &v);
    let uris: Vec<&str> = v["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap())
        .collect();
    assert!(
        uris.iter().all(|u| !u.starts_with("pod://personal-")),
        "{uris:?}"
    );
    assert!(uris.contains(&"pod://client-northstar/law/northstar.md"));

    let (s, v) = call(&r, "POST", "/v1/kb/debug/search", Some(json!({"query": "refunds", "lens": {"principal": "studio", "scopes": ["company"], "clearance": "general"}})), None).await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("DebugSearchResponse", &v);
    assert!(v["hits"][0]["stages"]["bm25"]["rank"].is_number());
    assert!(
        v["hits"][0]["stages"]["dense"].is_null() && v["hits"][0]["stages"]["rerank"].is_null()
    );

    let (s, v) = call(
        &r,
        "GET",
        "/v1/kb/docs/019b4a2e-0000-7000-8000-000000000001",
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbReadOutput", &v);
    let (s, v) = call(
        &r,
        "GET",
        "/v1/kb/docs/019b4a2e-0000-7000-8000-000000000002",
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    openapi_conforms("KbError", &v);
    let (s, missing) = call(
        &r,
        "GET",
        "/v1/kb/docs/019b4a2e-0000-7000-8000-00000000ffff",
        None,
        None,
    )
    .await;
    assert_eq!(
        (s, &missing),
        (StatusCode::NOT_FOUND, &v),
        "denied and missing are indistinguishable"
    );

    let (s, v) = call(&r, "GET", "/v1/kb/bases", None, None).await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbBasesResponse", &v);
    let (s, v) = call(
        &r,
        "GET",
        "/v1/kb/graph/019b4a2e-0000-7000-8000-000000000001?depth=2",
        None,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbGraphResponse", &v);
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/hydrate",
        Some(json!({"task": "refund policy"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbContextOutput", &v);

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/proposals",
        Some(json!({"proposed_markdown": "# New", "rationale": "why"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    openapi_conforms("KbProposeUpdateOutput", &v);
    let id = v["proposal_id"].as_str().unwrap().to_string();
    let (s, v) = call(&r, "GET", "/v1/kb/proposals?status=open", None, None).await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbProposalList", &v);
    let (s, v) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{id}/decision"),
        Some(json!({"decision": "decline", "decline_code": "wrong_judgment"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbProposal", &v);
    let (s, _) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{id}/decision"),
        Some(json!({"decision": "accept"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/search",
        Some(json!({"query": "x", "org_id": "other"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    openapi_conforms("KbError", &v);
}

#[tokio::test]
async fn bearer_tokens_pick_the_principal() {
    let config = Config {
        principals: vec![PrincipalConfig {
            name: "northstar".into(),
            pods: vec!["client-northstar".into()],
            scopes: vec!["company".into()],
            clearance: Clearance::General,
            token_sha256: Some(kb_core::ids::sha256_hex(b"test-token-not-secret")),
            can_decide: false,
            can_debug: false,
        }],
        ..Config::default()
    };
    let (_d, app) = app(config);
    let r = http(app);
    let (s, _) = call(
        &r,
        "POST",
        "/v1/kb/search",
        Some(json!({"query": "refunds"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = call(
        &r,
        "POST",
        "/v1/kb/search",
        Some(json!({"query": "refunds"})),
        Some("wrong"),
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/search",
        Some(json!({"query": "refunds"})),
        Some("test-token-not-secret"),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let uris: Vec<&str> = v["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap())
        .collect();
    assert_eq!(uris, ["pod://client-northstar/law/northstar.md"]);
}

fn rpc(app: &App, who: &PrincipalConfig, id: i64, method: &str, params: Value) -> Value {
    let line = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string();
    serde_json::from_str(&handle_line(app, who, &line).unwrap()).unwrap()
}

#[test]
fn mcp_exposes_exactly_four_tools_with_contract_outputs() {
    let (_d, app) = app(Config::default());
    let who = app.config.principal(None).unwrap();
    let init = rpc(
        &app,
        &who,
        1,
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}),
    );
    assert_eq!(init["result"]["serverInfo"]["name"], "archway-kb");
    assert!(
        handle_line(
            &app,
            &who,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
        )
        .is_none()
    );

    let list = rpc(&app, &who, 2, "tools/list", json!({}));
    let tools = list["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, TOOL_NAMES);
    assert_eq!(
        tools,
        serde_json::from_str::<Value>(TOOLS_JSON)
            .unwrap()
            .as_array()
            .unwrap(),
        "descriptors are the contract file verbatim"
    );
    let schema =
        |name: &str| tools.iter().find(|t| t["name"] == name).unwrap()["outputSchema"].clone();

    let calls = [
        ("kb_search", json!({"query": "refunds"})),
        ("kb_read", json!({"ref": "pod://archway/law/refunds.md"})),
        (
            "kb_context",
            json!({"task": "answer a refund question", "token_budget": 512}),
        ),
        (
            "kb_propose_update",
            json!({"target": "pod://archway/law/refunds.md", "proposed_markdown": "# Refunds\n60 days", "rationale": "policy change"}),
        ),
    ];
    for (i, (name, args)) in calls.iter().enumerate() {
        let r = rpc(
            &app,
            &who,
            10 + i as i64,
            "tools/call",
            json!({"name": name, "arguments": args}),
        );
        assert_eq!(r["result"]["isError"], false, "{name}: {r}");
        let out = &r["result"]["structuredContent"];
        let errs = validate(&schema(name), out);
        assert!(errs.is_empty(), "{name}: {errs:?}");
        assert_eq!(
            serde_json::from_str::<Value>(r["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap(),
            *out
        );
    }

    let private = rpc(
        &app,
        &who,
        20,
        "tools/call",
        json!({"name": "kb_search", "arguments": {"query": "zebra diary"}}),
    );
    assert_eq!(
        private["result"]["structuredContent"]["hits"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "Personal/Private pod returns 0 hits"
    );
    let denied = rpc(
        &app,
        &who,
        21,
        "tools/call",
        json!({"name": "kb_read", "arguments": {"ref": "pod://personal-sam/law/private.md"}}),
    );
    let missing = rpc(
        &app,
        &who,
        22,
        "tools/call",
        json!({"name": "kb_read", "arguments": {"ref": "pod://personal-sam/law/nope.md"}}),
    );
    assert_eq!(denied["result"], missing["result"], "denied looks missing");
    assert_eq!(denied["result"]["isError"], true);

    let northstar_only = PrincipalConfig {
        name: "northstar-laptop".into(),
        pods: vec!["client-northstar".into()],
        scopes: vec!["company".into()],
        clearance: Clearance::General,
        token_sha256: None,
        can_decide: false,
        can_debug: false,
    };
    let r = rpc(
        &app,
        &northstar_only,
        30,
        "tools/call",
        json!({"name": "kb_search", "arguments": {"query": "refunds thirty days"}}),
    );
    let hits = r["result"]["structuredContent"]["hits"].as_array().unwrap();
    assert!(
        hits.iter().all(|h| h["uri"]
            .as_str()
            .unwrap()
            .starts_with("pod://client-northstar/")),
        "unauthorized pods return 0 hits: {hits:?}"
    );

    let nope = rpc(
        &app,
        &who,
        40,
        "tools/call",
        json!({"name": "kb_delete_everything", "arguments": {}}),
    );
    assert_eq!(nope["result"]["isError"], true);
    let bad = rpc(&app, &who, 41, "resources/list", json!({}));
    assert_eq!(bad["error"]["code"], -32601);
}

fn principals_toml(rows: &[(&str, &str, &str, &str)]) -> String {
    // (name, pods, extra toml lines, token)
    rows.iter()
        .map(|(name, pods, extra, token)| {
            format!(
                "[[principals]]\nname = \"{name}\"\npods = {pods}\nscopes = [\"company\"]\nclearance = \"general\"\n{extra}token_sha256 = \"{}\"\n\n",
                sha(token)
            )
        })
        .collect()
}

fn ids(v: &Value) -> Vec<String> {
    v["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap().to_string())
        .collect()
}

/// F1: untargeted proposals belong to their author and to deciders whose pods cover them.
#[tokio::test]
async fn f1_untargeted_proposals_never_cross_pods_and_decide_needs_capability() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        (
            "northstar",
            r#"["client-northstar"]"#,
            "can_decide = false\n",
            "northstar-token",
        ),
        (
            "northstar-reviewer",
            r#"["client-northstar"]"#,
            "can_decide = true\n",
            "northstar-reviewer-token",
        ),
    ]));
    let (_d, app) = app(cfg);
    let r = http(app);
    let propose = |body: Value, token: &'static str| {
        let r = r.clone();
        async move {
            let (s, v) = call(&r, "POST", "/v1/kb/proposals", Some(body), Some(token)).await;
            assert_eq!(s, StatusCode::CREATED, "{v}");
            v["proposal_id"].as_str().unwrap().to_string()
        }
    };
    let archway_plan = propose(
        json!({"title": "Archway acquisition plan", "proposed_markdown": "# Archway confidential acquisition", "rationale": "internal"}),
        "staff-token",
    )
    .await;
    let archway_evidence = propose(
        json!({"proposed_markdown": "# Refund change", "rationale": "internal", "evidence_refs": ["pod://archway/law/refunds.md"]}),
        "staff-token",
    )
    .await;
    // Untargeted with no evidence lands in archway, outside northstar's pods.
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/proposals",
        Some(json!({"proposed_markdown": "# Northstar idea", "rationale": "client"})),
        Some("northstar-token"),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    let northstar_scoped = propose(
        json!({"proposed_markdown": "# Northstar desk", "rationale": "client", "evidence_refs": ["pod://client-northstar/law/northstar.md"]}),
        "northstar-token",
    )
    .await;

    // The client principal sees only what it wrote.
    let (s, v) = call(&r, "GET", "/v1/kb/proposals", None, Some("northstar-token")).await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbProposalList", &v);
    let seen = ids(&v);
    assert!(
        !seen.contains(&archway_plan) && !seen.contains(&archway_evidence),
        "northstar must not see Archway proposals: {v:#}"
    );
    assert!(seen.contains(&northstar_scoped));
    assert!(
        !v.to_string().contains("acquisition"),
        "no Archway text reaches northstar"
    );

    // Deciding needs the capability, even on its own proposal.
    for id in [&archway_plan, &northstar_scoped] {
        let (s, v) = call(
            &r,
            "POST",
            &format!("/v1/kb/proposals/{id}/decision"),
            Some(json!({"decision": "decline", "decline_code": "wrong_judgment"})),
            Some("northstar-token"),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
        openapi_conforms("KbError", &v);
        assert_eq!(v["error"]["code"], "forbidden");
    }

    // A client-pod decider sees client-scoped proposals only, never Archway's.
    let (_, v) = call(
        &r,
        "GET",
        "/v1/kb/proposals",
        None,
        Some("northstar-reviewer-token"),
    )
    .await;
    assert_eq!(ids(&v), vec![northstar_scoped.clone()], "{v:#}");
    let (s, _) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{archway_plan}/decision"),
        Some(json!({"decision": "accept"})),
        Some("northstar-reviewer-token"),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "hidden looks missing");
    let (s, v) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{northstar_scoped}/decision"),
        Some(json!({"decision": "accept"})),
        Some("northstar-reviewer-token"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["decided_by"], "northstar-reviewer");

    // The Archway decider sees and decides everything.
    let (_, v) = call(&r, "GET", "/v1/kb/proposals", None, Some("staff-token")).await;
    let seen = ids(&v);
    for id in [&archway_plan, &archway_evidence, &northstar_scoped] {
        assert!(seen.contains(id), "{id} missing for staff: {v:#}");
    }
    let (s, v) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{archway_plan}/decision"),
        Some(json!({"decision": "decline", "decline_code": "timing_only"})),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "declined");
}

fn restricted(title: &str, body: &str) -> String {
    doc(title, "clearance: restricted\n", body)
}

/// F3: debug search is an operator capability, and its counts stay inside the caller's pods.
#[tokio::test]
async fn f3_debug_search_needs_capability_and_counts_only_authorized_pods() {
    let cfg = config(&principals_toml(&[
        (
            "northstar",
            r#"["client-northstar"]"#,
            "",
            "northstar-token",
        ),
        (
            "operator",
            r#"["archway"]"#,
            "can_debug = true\n",
            "operator-token",
        ),
    ]));
    let extra = [
        (
            "archway/law/q-arch.md",
            restricted("Q Arch", "Quincejet archway."),
        ),
        (
            "client-northstar/law/q-northstar.md",
            restricted("Q Northstar", "Quincejet northstar."),
        ),
        (
            "personal-sam/law/q-me.md",
            restricted("Q Me", "Quincejet diary."),
        ),
    ];
    let (_d, app) = app_with(cfg, &extra);
    let r = http(app);
    let q = json!({"query": "quincejet"});
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/debug/search",
        Some(q.clone()),
        Some("northstar-token"),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    openapi_conforms("KbError", &v);
    assert!(v.get("filtered").is_none());
    let (s, _) = call(
        &r,
        "POST",
        "/v1/kb/debug/search",
        Some(json!({"query": "nonexistentword"})),
        Some("northstar-token"),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "no oracle either way");

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/debug/search",
        Some(q),
        Some("operator-token"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("DebugSearchResponse", &v);
    assert_eq!(v["hits"].as_array().unwrap().len(), 0);
    assert_eq!(
        v["filtered"]["clearance"], 1,
        "only the archway doc counts; client-northstar and personal-sam never do: {v:#}"
    );
}

/// F4: tokenless serve is loopback-only and refuses browser-forgeable requests.
#[tokio::test]
async fn f4_tokenless_serve_checks_host_origin_and_content_type() {
    let (_d, app) = app(Config::default());
    let r = http(app);
    let json_ct = ("content-type", "application/json".to_string());
    let host = |h: &str| ("host", h.to_string());
    let search = Some(json!({"query": "refunds"}).to_string());
    let proposal = Some(json!({"proposed_markdown": "csrf", "rationale": "csrf"}).to_string());

    for h in [
        "attacker.example:7317",
        "attacker.example",
        "127.0.0.1.attacker.example",
        "0.0.0.0:7317",
    ] {
        let (s, v) = raw(
            &r,
            "POST",
            "/v1/kb/search",
            search.clone(),
            &[host(h), json_ct.clone()],
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "Host {h}: {v}");
        openapi_conforms("KbError", &v);
        let (s, _) = raw(&r, "GET", "/v1/kb/bases", None, &[host(h)]).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "GET with Host {h}");
    }
    let (s, _) = raw(&r, "GET", "/v1/kb/bases", None, &[]).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "missing Host fails closed");
    for h in [
        "127.0.0.1:7317",
        "127.0.0.1",
        "localhost:7317",
        "localhost",
        "[::1]:7317",
        "[::1]",
    ] {
        let (s, v) = raw(&r, "GET", "/v1/kb/bases", None, &[host(h)]).await;
        assert_eq!(s, StatusCode::OK, "Host {h}: {v}");
    }

    let lh = host("127.0.0.1:7317");
    for ct in [
        Some("text/plain"),
        Some("application/x-www-form-urlencoded"),
        Some("multipart/form-data; boundary=x"),
        Some("application/jsonx"),
        None,
    ] {
        let mut hs = vec![lh.clone()];
        if let Some(c) = ct {
            hs.push(("content-type", c.to_string()));
        }
        let (s, v) = raw(&r, "POST", "/v1/kb/proposals", proposal.clone(), &hs).await;
        assert_eq!(
            s,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type {ct:?}: {v}"
        );
        openapi_conforms("KbError", &v);
    }
    let (s, v) = raw(
        &r,
        "POST",
        "/v1/kb/proposals",
        proposal.clone(),
        &[
            lh.clone(),
            ("content-type", "application/json; charset=utf-8".into()),
        ],
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    for o in [
        "http://attacker.example",
        "null",
        "http://127.0.0.1.attacker.example",
    ] {
        let origin = ("origin", o.to_string());
        let (s, v) = raw(
            &r,
            "POST",
            "/v1/kb/proposals",
            proposal.clone(),
            &[lh.clone(), json_ct.clone(), origin.clone()],
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "Origin {o}: {v}");
        let (s, _) = raw(&r, "GET", "/v1/kb/bases", None, &[lh.clone(), origin]).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "tokenless GET with Origin {o}");
    }
    for o in [
        "http://localhost:5173",
        "http://127.0.0.1:7317",
        "http://[::1]:5173",
    ] {
        let (s, v) = raw(
            &r,
            "POST",
            "/v1/kb/proposals",
            proposal.clone(),
            &[lh.clone(), json_ct.clone(), ("origin", o.to_string())],
        )
        .await;
        assert_eq!(s, StatusCode::CREATED, "Origin {o}: {v}");
    }
}

/// F4 with tokens: mutating requests still refuse foreign origins.
#[tokio::test]
async fn f4_token_serve_refuses_foreign_origin_on_mutations() {
    let cfg = config(&principals_toml(&[(
        "staff",
        r#"["*"]"#,
        "",
        "staff-token",
    )]));
    let (_d, app) = app(cfg);
    let r = http(app);
    let auth = ("authorization", "Bearer staff-token".to_string());
    let hs = |o: &str| {
        vec![
            ("host", "kb.internal:7317".to_string()),
            ("content-type", "application/json".to_string()),
            auth.clone(),
            ("origin", o.to_string()),
        ]
    };
    let body = Some(json!({"proposed_markdown": "x", "rationale": "y"}).to_string());
    let (s, _) = raw(
        &r,
        "POST",
        "/v1/kb/proposals",
        body.clone(),
        &hs("http://attacker.example"),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = raw(
        &r,
        "POST",
        "/v1/kb/proposals",
        body,
        &hs("http://localhost:5173"),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let (s, _) = raw(
        &r,
        "GET",
        "/v1/kb/bases",
        None,
        &[("host", "kb.internal:7317".into()), auth.clone()],
    )
    .await;
    assert_eq!(
        s,
        StatusCode::OK,
        "with tokens the bearer token is the gate, not Host"
    );
}

/// P3-1: `GET /v1/kb/docs` lists the caller's documents with Studio gap stats.
#[tokio::test]
async fn docs_list_is_lens_clamped() {
    let cfg = config(&principals_toml(&[(
        "northstar",
        r#"["client-northstar"]"#,
        "",
        "northstar-token",
    )]));
    let (_d, app) = app(cfg);
    let r = http(app);

    let (s, v) = call(&r, "GET", "/v1/kb/docs", None, Some("northstar-token")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbDocList", &v);
    let uris: Vec<&str> = v["docs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        ["pod://client-northstar/law/northstar.md"],
        "northstar sees only its pod"
    );
    let (s, v) = call(&r, "GET", "/v1/kb/docs", None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "{v}");
}

#[tokio::test]
async fn docs_list_reports_gap_stats_and_hides_private_and_restricted() {
    let gappy = doc(
        "Gappy",
        "edges:\n  - kind: Cites\n    to: refunds\n",
        "## 2026-01-01 Log\nOne.\n## 2026-02-01 Log\nThis policy is superseded by the new one. See [[nowhere]].",
    );
    let extra = [
        ("archway/law/gappy.md", gappy.clone()),
        (
            "archway/law/secret.md",
            restricted("Secret", "Restricted plan."),
        ),
    ];
    let (_d, app) = app_with(Config::default(), &extra);
    let r = http(app);
    let (s, v) = call(&r, "GET", "/v1/kb/docs", None, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbDocList", &v);
    assert_eq!(v["contract"], "archway.kb.v1");
    let docs = v["docs"].as_array().unwrap();
    let mut uris: Vec<&str> = docs.iter().map(|d| d["uri"].as_str().unwrap()).collect();
    uris.sort();
    assert_eq!(
        uris,
        [
            "pod://archway/law/gappy.md",
            "pod://archway/law/refunds.md",
            "pod://archway/law/shipping.md",
            "pod://client-northstar/law/northstar.md"
        ],
        "no personal pod, no restricted doc"
    );
    let g = docs
        .iter()
        .find(|d| d["uri"] == "pod://archway/law/gappy.md")
        .unwrap();
    assert_eq!(g["size_bytes"], gappy.len());
    assert_eq!(g["dated_headers"], 2);
    assert_eq!(g["supersession_phrases"], 1);
    assert_eq!(g["broken_links"], 1);
    assert_eq!(g["unnormalized_edges"], 1);
    assert_eq!(g["document"]["title"], "Gappy");
    assert!(g["updated_at"].as_str().unwrap().ends_with('Z'));
    let s = docs
        .iter()
        .find(|d| d["uri"] == "pod://archway/law/shipping.md")
        .unwrap();
    assert_eq!(
        (s["broken_links"].as_u64(), s["dated_headers"].as_u64()),
        (Some(0), Some(0))
    );
}

/// SHA-256 over every Markdown file in the vault, sorted by path: proves a dry run wrote nothing.
fn vault_sha(root: &Path) -> String {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().to_string();
            if rel.starts_with(".archway-kb") {
                continue;
            }
            if p.is_dir() {
                walk(base, &p, out);
            } else {
                out.push((rel, std::fs::read(&p).unwrap_or_default()));
            }
        }
    }
    let mut files = Vec::new();
    walk(root, root, &mut files);
    files.sort();
    let mut all = Vec::new();
    for (rel, bytes) in files {
        all.extend_from_slice(rel.as_bytes());
        all.push(0);
        all.extend_from_slice(&bytes);
        all.push(0);
    }
    kb_core::ids::sha256_hex(&all)
}

const EDGY_ID: &str = "019b4a2e-0000-7000-8000-0000000000e1";

/// Frontmatter `edges:`, a YAML comment and an empty heading: everything `KbReadOutput` loses.
fn edgy() -> String {
    format!(
        "---\nid: {EDGY_ID}\ntitle: Edgy\ntype: policy\nauthority: ops # owner team\nlifecycle: active\nedges:\n  - kind: cites\n    to: \"[[refunds]]\"\n  - kind: related\n    to: \"[[shipping]]\"\n---\n# Edgy\n\n## Context\n\n## Rule\nKeep [[refunds]] handy.\n"
    )
}

/// H1: `GET /v1/kb/docs/{id}/raw` returns the source file byte for byte, through the lens.
#[tokio::test]
async fn raw_doc_round_trips_source_losslessly_through_the_lens() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "", "staff-token"),
        (
            "northstar",
            r#"["client-northstar"]"#,
            "",
            "northstar-token",
        ),
    ]));
    let extra = [
        ("archway/law/edgy.md", edgy()),
        (
            "archway/law/locked.md",
            restricted("Locked", "id-free restricted body."),
        ),
        (
            "archway/law/leaky.md",
            doc(
                "Leaky",
                "id: 019b4a2e-0000-7000-8000-0000000000e2\n",
                &format!("key {}{}", "AKIA", "ABCDEFGHIJKLMNOP"),
            ),
        ),
    ];
    let org = cfg.org_id();
    let (d, app) = app_with(cfg, &extra);
    let r = http(app);
    let raw_uri = |id: &str| format!("/v1/kb/docs/{id}/raw");

    let (s, v) = call(&r, "GET", &raw_uri(EDGY_ID), None, Some("staff-token")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbRawDocument", &v);
    let src = edgy();
    assert_eq!(v["contract"], "archway.kb.v1");
    assert_eq!(v["id"], EDGY_ID);
    assert_eq!(v["uri"], "pod://archway/law/edgy.md");
    assert_eq!(v["markdown"], src, "byte-identical source");
    assert_eq!(v["content_sha256"], sha(&src));
    let md = v["markdown"].as_str().unwrap();
    assert!(md.contains("edges:\n  - kind: cites\n    to: \"[[refunds]]\""));
    assert!(md.contains("# owner team") && md.contains("## Context\n\n## Rule"));
    for derived in [
        "pod_id:",
        "lane:",
        "path:",
        "evidence_refs:",
        "valid_until:",
    ] {
        assert!(!md.contains(derived), "no server-derived {derived}");
    }
    let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
    assert_eq!(
        keys.len(),
        5,
        "contract, id, uri, content_sha256, markdown: {keys:?}"
    );

    // Bad id: the same 400 as GET /v1/kb/docs/{id}.
    let (s, v) = call(
        &r,
        "GET",
        "/v1/kb/docs/not-a-uuid/raw",
        None,
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    let (s2, v2) = call(
        &r,
        "GET",
        "/v1/kb/docs/not-a-uuid",
        None,
        Some("staff-token"),
    )
    .await;
    assert_eq!((s, &v), (s2, &v2));

    // Missing, personal, other-pod, restricted and quarantined all read as the same 404.
    let (s, missing) = call(
        &r,
        "GET",
        &raw_uri("019b4a2e-0000-7000-8000-00000000ffff"),
        None,
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(
        missing,
        json!({"error": {"code": "not_found", "message": "not found"}})
    );
    let locked_id = kb_core::ids::doc_id(&org, "archway", "law", "locked.md");
    for (id, token) in [
        ("019b4a2e-0000-7000-8000-000000000002", "staff-token"),
        ("019b4a2e-0000-7000-8000-000000000001", "northstar-token"),
        (EDGY_ID, "northstar-token"),
        (locked_id.as_str(), "staff-token"),
        ("019b4a2e-0000-7000-8000-0000000000e2", "staff-token"),
    ] {
        let (s, v) = call(&r, "GET", &raw_uri(id), None, Some(token)).await;
        assert_eq!(
            (s, &v),
            (StatusCode::NOT_FOUND, &missing),
            "{id} as {token}"
        );
    }
    let (s, _) = call(&r, "GET", &raw_uri(EDGY_ID), None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // The file changed after indexing: the lens decision no longer covers these bytes.
    let root = d.path();
    write(
        root,
        "archway/law/edgy.md",
        &edgy().replace("Keep", "Now keep"),
    );
    let (s, v) = call(&r, "GET", &raw_uri(EDGY_ID), None, Some("staff-token")).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(!v.to_string().contains("Now keep"), "{v}");
}

/// H1 + F2: a source file swapped for a symlink is never read, even with identical bytes.
#[cfg(unix)]
#[tokio::test]
async fn raw_doc_never_reads_through_a_symlink() {
    let (d, app) = app_with(Config::default(), &[("archway/law/edgy.md", edgy())]);
    let root = d.path();
    let outside = tempfile::tempdir().unwrap();
    let target = outside.path().join("edgy.md");
    std::fs::write(&target, edgy()).unwrap();
    std::fs::remove_file(root.join("archway/law/edgy.md")).unwrap();
    std::os::unix::fs::symlink(&target, root.join("archway/law/edgy.md")).unwrap();
    let r = http(app);
    let (s, v) = call(&r, "GET", &format!("/v1/kb/docs/{EDGY_ID}/raw"), None, None).await;
    assert_eq!(
        (s, v),
        (
            StatusCode::NOT_FOUND,
            json!({"error": {"code": "not_found", "message": "not found"}})
        )
    );
}

const EVENT: &str = "pod://archway/law/logs/booking-event-1185.md";
const EVENT_RENAMED: &str = "pod://archway/law/logs/booking-event-1185-renamed.md";

/// A target plus referrers by bare stem, table alias, `edges:`, and two the general lens cannot see.
fn rename_fixture() -> Vec<(&'static str, String)> {
    vec![
        (
            "archway/law/logs/booking-event-1185.md",
            doc(
                "Booking Event 1185",
                "id: 019b4a2e-0000-7000-8000-0000000011a5\n",
                "A booking.",
            ),
        ),
        (
            "archway/law/notes/plain.md",
            doc(
                "Plain",
                "",
                "Intro.\nSee [[booking-event-1185]] for details.",
            ),
        ),
        (
            "archway/law/notes/table.md",
            doc(
                "Table",
                "",
                "| Event | Link |\n| --- | --- |\n| 1185 | [[booking-event-1185\\|the event]] |",
            ),
        ),
        (
            "archway/law/notes/edged.md",
            doc(
                "Edged",
                "edges:\n  - kind: cites\n    to: \"[[booking-event-1185]]\"\n",
                "No body link.",
            ),
        ),
        (
            "archway/law/notes/zz-hidden-restricted.md",
            restricted("Hidden Restricted", "Also [[booking-event-1185]]."),
        ),
        (
            "archway/law/notes/zz-hidden-confidential.md",
            doc(
                "Hidden Confidential",
                "clearance: confidential\n",
                "Secretly [[booking-event-1185]].",
            ),
        ),
    ]
}

/// H2: the preview is the engine's own plan, filtered to the caller's lens, and writes nothing.
#[tokio::test]
async fn rename_preview_is_the_engine_plan_clamped_to_the_lens() {
    let (d, app) = app_with(Config::default(), &rename_fixture());
    let root = d.path().to_path_buf();
    let r = http(app);
    let before = vault_sha(&root);

    // The engine itself plans the hidden referrers too: the filter is what hides them.
    let vault = kb_core::vault::Vault::load(&root).unwrap();
    let plan = kb_core::rename::plan(&vault, EVENT, EVENT_RENAMED).unwrap();
    let planned: Vec<&str> = plan
        .edits
        .iter()
        .filter(|e| e.rewrites > 0)
        .map(|e| e.rel.as_str())
        .collect();
    assert_eq!(planned.len(), 5, "{planned:?}");

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(json!({"from_uri": EVENT, "to_uri": EVENT_RENAMED})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbRenamePreview", &v);
    assert_eq!(vault_sha(&root), before, "dry run: zero disk writes");
    assert_eq!(v["contract"], "archway.kb.v1");
    assert_eq!(v["from_uri"], EVENT);
    assert_eq!(v["to_uri"], EVENT_RENAMED);
    let mut keys: Vec<&String> = v.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "affected_files",
            "changes",
            "contract",
            "from_uri",
            "to_uri",
            "total_rewrites"
        ],
        "no hidden counts, no oracle"
    );
    let text = v.to_string();
    for leak in ["hidden", "Hidden", "Secretly", "Also [["] {
        assert!(!text.contains(leak), "{leak} leaked: {v:#}");
    }

    let changes = v["changes"].as_array().unwrap();
    let got: Vec<(&str, &str, u64, &str, &str)> = changes
        .iter()
        .map(|c| {
            (
                c["uri"].as_str().unwrap(),
                c["title"].as_str().unwrap(),
                c["line"].as_u64().unwrap(),
                c["before"].as_str().unwrap(),
                c["after"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (
                "pod://archway/law/notes/edged.md",
                "Edged",
                8,
                "    to: \"[[booking-event-1185]]\"",
                "    to: \"[[booking-event-1185-renamed]]\"",
            ),
            (
                "pod://archway/law/notes/plain.md",
                "Plain",
                9,
                "See [[booking-event-1185]] for details.",
                "See [[booking-event-1185-renamed]] for details.",
            ),
            (
                "pod://archway/law/notes/table.md",
                "Table",
                10,
                "| 1185 | [[booking-event-1185\\|the event]] |",
                "| 1185 | [[booking-event-1185-renamed\\|the event]] |",
            ),
        ]
    );
    assert_eq!(v["total_rewrites"], 3);
    assert_eq!(v["affected_files"], 3);
}

/// H2: denied sources look missing, destinations stay inside the lens, boundaries hold.
#[tokio::test]
async fn rename_preview_refuses_denied_sources_foreign_targets_and_boundary_crossings() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "", "staff-token"),
        (
            "northstar",
            r#"["client-northstar"]"#,
            "",
            "northstar-token",
        ),
    ]));
    let mut extra = rename_fixture();
    extra.push((
        "client-northstar/law/zz-hidden-northstar.md",
        restricted("Hidden Northstar", "Escalate per [[northstar]]."),
    ));
    let (d, app) = app_with(cfg, &extra);
    let root = d.path().to_path_buf();
    let r = http(app);
    let before = vault_sha(&root);
    let preview = |from: &str, to: &str| json!({"from_uri": from, "to_uri": to});
    let not_found = json!({"error": {"code": "not_found", "message": "not found"}});

    // Hidden or missing sources: byte-identical 404, whatever the destination.
    for (from, to, token) in [
        (EVENT, "pod://client-northstar/law/x.md", "northstar-token"),
        (
            "pod://client-northstar/law/nope.md",
            "pod://client-northstar/law/x.md",
            "northstar-token",
        ),
        (
            "pod://archway/law/notes/zz-hidden-restricted.md",
            "pod://archway/law/notes/zz.md",
            "staff-token",
        ),
        (
            "pod://personal-sam/law/private.md",
            "pod://personal-sam/law/p2.md",
            "staff-token",
        ),
    ] {
        let (s, v) = call(
            &r,
            "POST",
            "/v1/kb/rename/preview",
            Some(preview(from, to)),
            Some(token),
        )
        .await;
        assert_eq!(
            (s, &v),
            (StatusCode::NOT_FOUND, &not_found),
            "{from} as {token}"
        );
    }

    // A destination pod outside the lens is refused.
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(preview(EVENT, "pod://personal-sam/law/event.md")),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    openapi_conforms("KbError", &v);

    // shipping links [[refunds]]; in client-northstar that would be client -> archway.
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(preview(
            "pod://archway/law/shipping.md",
            "pod://client-northstar/law/shipping.md",
        )),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("pod_boundary"),
        "{v}"
    );

    // A hidden client-northstar referrer makes moving northstar.md into archway a client -> archway
    // crossing; the refusal never names it.
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(preview(
            "pod://client-northstar/law/northstar.md",
            "pod://archway/law/northstar.md",
        )),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("pod_boundary"),
        "{v}"
    );
    assert!(!v.to_string().contains("hidden"), "{v}");

    // Invalid URIs and taken destinations.
    for (to, code) in [
        ("archway/law/x.md", StatusCode::BAD_REQUEST),
        ("pod://archway/law/x.txt", StatusCode::BAD_REQUEST),
        ("pod://archway/law/shipping.md", StatusCode::CONFLICT),
    ] {
        let (s, v) = call(
            &r,
            "POST",
            "/v1/kb/rename/preview",
            Some(preview(EVENT, to)),
            Some("staff-token"),
        )
        .await;
        assert_eq!(s, code, "{to}: {v}");
        openapi_conforms("KbError", &v);
    }
    let (s, _) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(json!({"from_uri": EVENT, "to_uri": EVENT_RENAMED, "apply": true})),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "unknown fields are refused");

    // F4: a text/plain simple request never reaches the planner.
    let (s, v) = raw(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(preview(EVENT, EVENT_RENAMED).to_string()),
        &[
            ("host", "127.0.0.1:7317".to_string()),
            ("content-type", "text/plain".to_string()),
            ("authorization", "Bearer staff-token".to_string()),
        ],
    )
    .await;
    assert_eq!(s, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{v}");
    assert_eq!(
        vault_sha(&root),
        before,
        "zero disk changes across every refusal"
    );
}

/// The three-repo hub served over HTTP and MCP, with `toml` as its config.
fn hub_app(h: &mounts::Hub, toml: &str) -> Arc<App> {
    h.set_toml(toml);
    let config = Config::load(&h.hub).unwrap();
    let db = h.hub.join(".archway-kb/kb.db");
    let mut store = Store::open(&db, &config.org_id()).unwrap();
    store
        .index(&h.hub, &config, IndexMode::Full, None, None)
        .unwrap();
    Arc::new(App {
        store: Mutex::new(store),
        config,
        embedder: None,
        root: h.hub.clone(),
        db,
    })
}

fn doc_id(app: &App, uri: &str) -> String {
    let store = app.store.lock().unwrap();
    let lens = store.lens(&app.config.principal(None).unwrap()).unwrap();
    store.visible_doc(&lens, uri).unwrap().0.id
}

fn proposals(app: &App) -> i64 {
    let store = app.store.lock().unwrap();
    store
        .conn
        .query_row("SELECT count(*) FROM kb_proposals", [], |r| r.get(0))
        .unwrap()
}

#[tokio::test]
async fn attached_pods_serve_raw_docs_and_refuse_read_only_writes() {
    let h = mounts::hub();
    let app = hub_app(&h, &h.toml(false));
    let r = http(app.clone());

    for (uri, file) in [
        (
            "pod://client-globex/law/returns.md",
            h.globex_repo.join("kb/law/returns.md"),
        ),
        (
            "pod://client-northstar/law/refunds.md",
            h.northstar.join("law/refunds.md"),
        ),
        (
            "pod://archway/law/handbook.md",
            h.archway.join("law/handbook.md"),
        ),
    ] {
        let id = doc_id(&app, uri);
        let (s, v) = call(&r, "GET", &format!("/v1/kb/docs/{id}/raw"), None, None).await;
        assert_eq!(s, StatusCode::OK, "{uri}: {v}");
        openapi_conforms("KbRawDocument", &v);
        assert_eq!(v["markdown"], std::fs::read_to_string(file).unwrap());
    }
    let (s, v) = call(&r, "GET", "/v1/kb/bases", None, None).await;
    assert_eq!(s, StatusCode::OK);
    openapi_conforms("KbBasesResponse", &v);
    assert_eq!(v["bases"].as_array().unwrap().len(), 3);

    let before = h.repos();
    let body = |target: &str| json!({"target": target, "proposed_markdown": "# Returns\nNo receipt.", "rationale": "Policy change"});
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/proposals",
        Some(body("pod://client-globex/law/returns.md")),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["error"]["code"], "forbidden");
    assert_eq!(
        v["error"]["message"],
        "pod client-globex is attached read-only"
    );

    let who = app.config.principal(None).unwrap();
    let out = rpc(
        &app,
        &who,
        1,
        "tools/call",
        json!({"name": "kb_propose_update", "arguments": body("pod://client-globex/law/returns.md")}),
    );
    assert_eq!(out["result"]["isError"], true, "{out}");
    let text: Value =
        serde_json::from_str(out["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(text["error"]["code"], "forbidden");
    assert_eq!(proposals(&app), 0, "nothing stored");

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/proposals",
        Some(body("pod://client-northstar/law/refunds.md")),
        None,
    )
    .await;
    assert_eq!(
        s,
        StatusCode::CREATED,
        "writable pods still take proposals: {v}"
    );

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(json!({"from_uri": "pod://client-globex/law/returns.md", "to_uri": "pod://client-globex/law/returns-v2.md"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(
        v["error"]["message"],
        "pod client-globex is attached read-only; nothing written"
    );

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(json!({"from_uri": "pod://client-northstar/law/refunds.md", "to_uri": "pod://client-northstar/law/refund-policy.md"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbRenamePreview", &v);
    assert_eq!(v["affected_files"], 2, "{v}");
    assert_eq!(h.repos(), before, "zero bytes written to any attached repo");
}

#[tokio::test]
async fn read_only_referrers_block_rename_preview_and_acceptance() {
    let h = mounts::hub();
    let app = hub_app(&h, &h.toml(true));
    let r = http(app.clone());
    let preview = json!({"from_uri": "pod://client-northstar/law/refunds.md", "to_uri": "pod://client-northstar/law/refund-policy.md"});
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/rename/preview",
        Some(preview.clone()),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(
        v["error"]["message"],
        "pod archway is attached read-only; nothing written"
    );

    // A proposal filed while archway was writable cannot be accepted now; declining still works.
    let id = {
        let store = app.store.lock().unwrap();
        let lens = store.lens(&app.config.principal(None).unwrap()).unwrap();
        let input = serde_json::from_value(json!({
            "target": "pod://archway/law/team.md", "proposed_markdown": "# Team\nNew.", "rationale": "Reorg"
        }))
        .unwrap();
        store
            .propose(&lens, &Config::default(), input)
            .unwrap()
            .proposal_id
    };
    let uri = format!("/v1/kb/proposals/{id}/decision");
    let (s, v) = call(&r, "POST", &uri, Some(json!({"decision": "accept"})), None).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["error"]["message"], "pod archway is attached read-only");
    let (s, v) = call(
        &r,
        "POST",
        &uri,
        Some(json!({"decision": "decline", "decline_code": "timing_only"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");

    // A lens that cannot see archway learns only that some referrer is read-only.
    let h2 = mounts::hub();
    h2.set_toml(&h2.toml(true));
    let mut c = Config::load(&h2.hub).unwrap();
    c.principals.push(PrincipalConfig {
        name: "northstar".into(),
        pods: vec!["client-northstar".into()],
        scopes: vec!["company".into()],
        clearance: Clearance::General,
        token_sha256: None,
        can_decide: false,
        can_debug: false,
    });
    c.default_principal = Some("northstar".into());
    c.save(&h2.hub).unwrap();
    let northstar_toml = std::fs::read_to_string(h2.hub.join("archway-kb.toml")).unwrap();
    let app2 = hub_app(&h2, &northstar_toml);
    assert_eq!(app2.config.principal(None).unwrap().name, "northstar");
    let (s, v) = call(
        &http(app2),
        "POST",
        "/v1/kb/rename/preview",
        Some(preview),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    let msg = v["error"]["message"].as_str().unwrap();
    assert!(!msg.contains("archway"), "hidden pod named: {msg}");
    assert!(msg.contains("read-only"), "{msg}");
}

/// A principal files untargeted proposals only into pods inside its own lens.
#[tokio::test]
async fn untargeted_proposals_stay_inside_the_authors_pods() {
    let cfg = config(&principals_toml(&[(
        "globexonly",
        r#"["client-globex"]"#,
        "can_decide = true\n",
        "globex-token",
    )]));
    let returns = doc("Returns", "", "Globex returns.");
    let (_d, app) = app_with(cfg, &[("client-globex/law/returns.md", returns)]);
    let r = http(app.clone());
    for body in [
        json!({"target": null, "proposed_markdown": "# Plan", "rationale": "r", "evidence_refs": []}),
        json!({"target": null, "proposed_markdown": "# Plan", "rationale": "r", "evidence_refs": ["pod://archway/law/x.md"]}),
    ] {
        let (s, v) = call(
            &r,
            "POST",
            "/v1/kb/proposals",
            Some(body),
            Some("globex-token"),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
        openapi_conforms("KbError", &v);
        assert_eq!(v["error"]["code"], "forbidden");
    }
    assert_eq!(proposals(&app), 0, "nothing stored");
    // Its own pod still takes proposals.
    let body = json!({"proposed_markdown": "# Plan", "rationale": "r", "evidence_refs": ["pod://client-globex/law/returns.md"]});
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/proposals",
        Some(body),
        Some("globex-token"),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
}
