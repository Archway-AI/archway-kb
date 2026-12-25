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
use std::sync::Arc;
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
    let app = App::new(store, config, None, root.to_path_buf(), db);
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
    let who = app.config().unwrap().principal(None).unwrap();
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
    Arc::new(App::new(store, config, None, h.hub.clone(), db))
}

fn doc_id(app: &App, uri: &str) -> String {
    let store = app.store.lock().unwrap();
    let lens = store
        .lens(&app.config().unwrap().principal(None).unwrap())
        .unwrap();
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

    let who = app.config().unwrap().principal(None).unwrap();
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
        let lens = store
            .lens(&app.config().unwrap().principal(None).unwrap())
            .unwrap();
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
    assert_eq!(
        app2.config().unwrap().principal(None).unwrap().name,
        "northstar"
    );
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

/// The router plus a subscriber to its SSE broadcast.
fn http_events(app: Arc<App>) -> (axum::Router, tokio::sync::broadcast::Receiver<String>) {
    let (tx, rx) = tokio::sync::broadcast::channel(16);
    (router(Http { app, events: tx }), rx)
}

fn drain(rx: &mut tokio::sync::broadcast::Receiver<String>) -> Vec<String> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

fn node<'a>(v: &'a Value, uri: &str) -> &'a Value {
    v["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["uri"] == uri)
        .unwrap_or_else(|| panic!("{uri} missing: {v:#}"))
}

fn uris(v: &Value, key: &str) -> Vec<String> {
    v[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["uri"].as_str().unwrap().to_string())
        .collect()
}

/// Every URI a graph response mentions, nodes and both edge ends.
fn graph_uris(v: &Value) -> Vec<String> {
    let mut out = uris(v, "nodes");
    for e in v["edges"].as_array().unwrap() {
        out.push(e["src_uri"].as_str().unwrap().into());
        out.push(e["dst_uri"].as_str().unwrap().into());
    }
    out
}

#[tokio::test]
async fn vault_graph_is_lens_filtered_with_exact_degrees() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "", "staff-token"),
        (
            "northstar",
            r#"["client-northstar"]"#,
            "",
            "northstar-token",
        ),
        ("sam", r#"["personal-sam"]"#, "", "sam-token"),
    ]));
    let extra = [
        (
            "archway/evidence/note.md",
            doc(
                "Note",
                "",
                "Backs [[pod://archway/law/refunds.md]] and itself [[pod://archway/evidence/note.md]].",
            ),
        ),
        (
            "personal-sam/law/diary.md",
            doc("Diary", "", "See [[private]]."),
        ),
    ];
    let (_d, app) = app_with(cfg, &extra);
    let r = http(app);
    let graph = |q: &'static str, token: &'static str| {
        let r = r.clone();
        async move { call(&r, "GET", &format!("/v1/kb/graph{q}"), None, Some(token)).await }
    };

    let (s, v) = graph("", "staff-token").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["contract"], "archway.kb.v1");
    openapi_conforms("KbVaultGraphResponse", &v);
    assert!(
        graph_uris(&v).iter().all(|u| !u.contains("personal-")),
        "personal pod leaked into a wildcard lens: {v:#}"
    );
    assert_eq!(v["total_nodes"], 4, "{v:#}");
    assert_eq!(v["truncated"], false);
    let refunds = node(&v, "pod://archway/law/refunds.md");
    assert_eq!(refunds["pod"], "archway");
    assert_eq!(refunds["doc_type"], "policy");
    assert_eq!(refunds["inbound_count"], 2, "shipping and note cite it");
    assert_eq!(refunds["outbound_count"], 0);
    let note = node(&v, "pod://archway/evidence/note.md");
    assert_eq!(note["lane"], "evidence");
    assert_eq!(note["outbound_count"], 1, "the self-edge never counts");
    assert_eq!(note["inbound_count"], 0);
    assert_eq!(
        node(&v, "pod://archway/law/shipping.md")["outbound_count"],
        1
    );
    assert_eq!(
        v["nodes"][0]["uri"], "pod://archway/law/refunds.md",
        "highest degree first"
    );
    let all = uris(&v, "nodes");
    for e in v["edges"].as_array().unwrap() {
        assert_ne!(e["src_uri"], e["dst_uri"]);
        assert!(all.contains(&e["src_uri"].as_str().unwrap().to_string()));
        assert!(all.contains(&e["dst_uri"].as_str().unwrap().to_string()));
    }
    assert_eq!(v["edges"].as_array().unwrap().len(), 2);

    let (_, v) = graph("?lane=evidence", "staff-token").await;
    assert_eq!(uris(&v, "nodes"), ["pod://archway/evidence/note.md"]);
    assert_eq!(
        v["edges"],
        json!([]),
        "edges never point outside the node set"
    );
    assert_eq!(v["nodes"][0]["outbound_count"], 0);

    let (_, v) = graph("?pod=client-northstar", "staff-token").await;
    assert_eq!(
        uris(&v, "nodes"),
        ["pod://client-northstar/law/northstar.md"]
    );

    let (_, v) = graph("?limit=1", "staff-token").await;
    assert_eq!(v["total_nodes"], 4);
    assert_eq!(v["truncated"], true);
    assert_eq!(uris(&v, "nodes"), ["pod://archway/law/refunds.md"]);
    assert_eq!(v["edges"], json!([]));

    let (_, v) = graph("", "northstar-token").await;
    assert_eq!(
        uris(&v, "nodes"),
        ["pod://client-northstar/law/northstar.md"]
    );
    let (s, v) = graph("?pod=archway", "northstar-token").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        v["nodes"],
        json!([]),
        "a pod outside the lens reads as empty"
    );
    assert_eq!(v["total_nodes"], 0);

    let (_, v) = graph("", "sam-token").await;
    assert_eq!(v["total_nodes"], 2, "{v:#}");
    assert!(
        graph_uris(&v)
            .iter()
            .all(|u| u.starts_with("pod://personal-sam/"))
    );
    assert_eq!(
        node(&v, "pod://personal-sam/law/private.md")["inbound_count"],
        1
    );

    for q in ["?lane=nope", "?pod=Not%20A%20Slug"] {
        let (s, v) = graph(q, "staff-token").await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{q}: {v}");
        openapi_conforms("KbError", &v);
    }
}

/// The vault behind the unresolved-link tests: `release.md` links to a missing
/// URI, to `secret.md` (restricted when `secret` is set, else absent) and to a
/// quarantined file whose detail text must never surface.
fn unresolved_app(secret: bool) -> (tempfile::TempDir, Arc<App>) {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        ("viewer", r#"["*"]"#, "", "viewer-token"),
    ]));
    let mut extra = vec![
        (
            "archway/law/release.md",
            doc(
                "Release",
                "edges:\n  - kind: cites\n    to: pod://archway/law/missing.md\n  \
                 - kind: cites\n    to: pod://archway/law/secret.md\n  \
                 - kind: cites\n    to: pod://archway/law/leaky.md\n  \
                 - kind: cites\n    to: pod://archway/law/refunds.md\n",
                "Release notes.",
            ),
        ),
        (
            "archway/law/leaky.md",
            doc(
                "Leaky",
                "",
                &format!("key {}{}", "AKIA", "ABCDEFGHIJKLMNOP"),
            ),
        ),
    ];
    if secret {
        extra.push((
            "archway/law/secret.md",
            restricted("Secret Merger Plan", "Restricted body."),
        ));
    }
    app_with(cfg, &extra)
}

fn unresolved_from<'a>(v: &'a Value, src: &str) -> Vec<&'a Value> {
    v["unresolved"]
        .as_array()
        .unwrap_or_else(|| panic!("unresolved missing: {v:#}"))
        .iter()
        .filter(|u| u["src_uri"] == src)
        .collect()
}

#[tokio::test]
async fn vault_graph_unresolved_is_opt_in_and_lens_honest() {
    let (d, app) = unresolved_app(true);
    let r = http(app);
    let get = |q: &'static str, token: &'static str| {
        let r = r.clone();
        async move { call(&r, "GET", &format!("/v1/kb/graph{q}"), None, Some(token)).await }
    };
    const SRC: &str = "pod://archway/law/release.md";

    // Default and `=0`: the body carries no unresolved keys at all.
    for q in ["", "?include_unresolved=0", "?include_unresolved=false"] {
        let (s, v) = get(q, "viewer-token").await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert!(v.get("unresolved").is_none(), "{q}: {v:#}");
        assert!(v.get("unresolved_truncated").is_none(), "{q}: {v:#}");
    }
    let (s, v) = get("?include_unresolved=maybe", "viewer-token").await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    openapi_conforms("KbError", &v);

    // Non-operator: every target reads `unresolved`, with the same four keys.
    let (s, viewer) = get("?include_unresolved=1", "viewer-token").await;
    assert_eq!(s, StatusCode::OK, "{viewer}");
    assert_eq!(viewer["unresolved_truncated"], false);
    let rows = unresolved_from(&viewer, SRC);
    let dsts: Vec<&str> = rows
        .iter()
        .map(|u| u["dst_uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        dsts,
        [
            "pod://archway/law/leaky.md",
            "pod://archway/law/missing.md",
            "pod://archway/law/secret.md"
        ],
        "sorted, and the visible refunds.md is resolved"
    );
    let strip = |u: &Value| {
        let mut u = u.clone();
        u.as_object_mut().unwrap().remove("dst_uri");
        u.to_string()
    };
    for u in &rows {
        assert_eq!(
            strip(u),
            json!({"src_uri": SRC, "kind": "cites", "reason": "unresolved"}).to_string(),
            "{u}"
        );
    }

    // The same URI absent from another vault gives byte-identical unresolved output.
    let (_d2, app2) = unresolved_app(false);
    let r2 = http(app2);
    let (_, without) = call(
        &r2,
        "GET",
        "/v1/kb/graph?include_unresolved=1",
        None,
        Some("viewer-token"),
    )
    .await;
    assert_eq!(
        viewer["unresolved"].to_string(),
        without["unresolved"].to_string(),
        "a restricted target must read exactly like a missing one"
    );

    // Operator: the reason, and for a quarantined file only its code.
    let (s, staff) = get("?include_unresolved=1", "staff-token").await;
    assert_eq!(s, StatusCode::OK, "{staff}");
    let by_dst = |dst: &str| {
        unresolved_from(&staff, SRC)
            .into_iter()
            .find(|u| u["dst_uri"] == dst)
            .unwrap_or_else(|| panic!("{dst}: {staff:#}"))
            .clone()
    };
    assert_eq!(
        by_dst("pod://archway/law/missing.md"),
        json!({"src_uri": SRC, "dst_uri": "pod://archway/law/missing.md", "kind": "cites", "reason": "dangling"})
    );
    assert_eq!(
        by_dst("pod://archway/law/secret.md"),
        json!({"src_uri": SRC, "dst_uri": "pod://archway/law/secret.md", "kind": "cites", "reason": "hidden"})
    );
    assert_eq!(
        by_dst("pod://archway/law/leaky.md"),
        json!({"src_uri": SRC, "dst_uri": "pod://archway/law/leaky.md", "kind": "cites",
               "reason": "not_loaded", "quarantine_reason": "raw_secret"})
    );
    let body = staff.to_string();
    let root = d.path().canonicalize().unwrap();
    for leak in [
        "AKIA",
        "Secret Merger Plan",
        root.to_str().unwrap(),
        "detail",
    ] {
        assert!(!body.contains(leak), "{leak} leaked: {staff:#}");
    }
    assert!(
        !viewer.to_string().contains("quarantine_reason"),
        "{viewer:#}"
    );
}

#[tokio::test]
async fn pods_redact_paths_and_management_needs_capability() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        ("viewer", r#"["*"]"#, "", "viewer-token"),
    ]));
    let (d, app) = app(cfg);
    let root = d.path().canonicalize().unwrap();
    let (r, mut rx) = http_events(app);

    let (s, v) = call(&r, "GET", "/v1/kb/pods", None, Some("staff-token")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["is_hub"], true);
    assert_eq!(v["can_manage"], true);
    let slugs: Vec<&str> = v["pods"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["slug"].as_str().unwrap())
        .collect();
    assert_eq!(
        slugs,
        ["archway", "client-northstar"],
        "personal pods stay hidden"
    );
    let archway = &v["pods"][0];
    assert_eq!(archway["document_count"], 2);
    assert_eq!(archway["external"], false);
    assert_eq!(archway["kind"], "primary");
    assert_eq!(archway["path"], root.join("archway").display().to_string());

    let (s, v) = call(&r, "GET", "/v1/kb/pods", None, Some("viewer-token")).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["can_manage"], false);
    for p in v["pods"].as_array().unwrap() {
        assert!(p["path"].is_null() && p["subdir"].is_null(), "{p}");
    }
    assert!(!v.to_string().contains(&root.display().to_string()));

    let toml_before = std::fs::read_to_string(root.join("archway-kb.toml")).ok();
    for (method, uri, body) in [
        (
            "POST",
            "/v1/kb/pods/attach",
            Some(json!({"path": root.join("archway").display().to_string(), "slug": "copy"})),
        ),
        (
            "POST",
            "/v1/kb/pods/detach",
            Some(json!({"slug": "archway"})),
        ),
        ("POST", "/v1/kb/index", Some(json!({"full": true}))),
        ("GET", "/v1/kb/connect", None),
    ] {
        let (s, v) = call(&r, method, uri, body, Some("viewer-token")).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{uri}: {v}");
        assert_eq!(v["error"]["code"], "forbidden");
        openapi_conforms("KbError", &v);
    }
    assert_eq!(
        std::fs::read_to_string(root.join("archway-kb.toml")).ok(),
        toml_before
    );
    assert!(drain(&mut rx).is_empty(), "refusals announce nothing");

    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/index",
        Some(json!({})),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(v["mode"].is_string(), "{v}");
    for k in [
        "scanned",
        "indexed",
        "unchanged",
        "removed",
        "quarantined",
        "chunks",
        "elapsed_ms",
    ] {
        assert!(v[k].is_u64(), "{k}: {v}");
    }
    let (s, v) = call(
        &r,
        "POST",
        "/v1/kb/index",
        Some(json!({"full": true})),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["mode"], "full");
    assert_eq!(v["scanned"], 4, "{v}");
    assert_eq!(drain(&mut rx), ["reindexed", "reindexed"]);
    let (s, _) = call(
        &r,
        "POST",
        "/v1/kb/index",
        Some(json!({"fast": true})),
        Some("staff-token"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "unknown fields are refused");

    let (s, v) = call(&r, "GET", "/v1/kb/connect", None, Some("staff-token")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let vault = root.display().to_string();
    assert_eq!(v["vault"], vault);
    for key in ["claude_json", "cursor_json"] {
        let cfg: Value = serde_json::from_str(v[key].as_str().unwrap()).unwrap();
        let server = &cfg["mcpServers"]["archway-kb"];
        assert_eq!(server["command"], v["binary"]);
        assert_eq!(server["args"], json!(["mcp", "--vault", vault]));
    }
    let codex = v["codex_toml"].as_str().unwrap();
    assert!(codex.starts_with("[mcp_servers.archway-kb]\n"), "{codex}");
    assert!(codex.contains(&format!("{vault:?}")), "{codex}");
    assert!(
        v["agents_snippet"]
            .as_str()
            .unwrap()
            .contains("kb_propose_update")
    );
}

#[tokio::test]
async fn attach_refuses_single_pod_vaults() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    write(&root, "law/a.md", &doc("A", "", "Alpha."));
    write(&root, "archway-kb.toml", "pod = \"acme\"\n");
    let other = tempfile::tempdir().unwrap();
    write(other.path(), "law/b.md", &doc("B", "", "Beta."));
    let config = Config::load(&root).unwrap();
    let db = root.join(".archway-kb/kb.db");
    let mut store = Store::open(&db, &config.org_id()).unwrap();
    store
        .index(&root, &config, IndexMode::Full, None, None)
        .unwrap();
    let r = http(Arc::new(App::new(store, config, None, root.clone(), db)));
    let (_, v) = call(&r, "GET", "/v1/kb/pods", None, None).await;
    assert_eq!(
        (v["is_hub"].clone(), v["can_manage"].clone()),
        (json!(false), json!(false))
    );
    let body = json!({"path": other.path().display().to_string(), "slug": "globex"});
    let (s, v) = call(&r, "POST", "/v1/kb/pods/attach", Some(body), None).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("single-pod"),
        "{v}"
    );
}

fn search_uris(v: &Value) -> Vec<String> {
    v["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn attach_and_detach_over_http_fail_closed_and_keep_the_index_in_step() {
    let h = mounts::hub();
    let base = h.hub.parent().unwrap().to_path_buf();
    let toml = format!(
        "{}\n[pods.client-northstar]\ntitle = \"Northstar\"\npath = {:?}\n",
        mounts::PRINCIPALS,
        h.northstar.display().to_string()
    );
    let app = hub_app(&h, &toml);
    let (r, mut rx) = http_events(app.clone());
    let hub_toml = || std::fs::read_to_string(h.hub.join("archway-kb.toml")).unwrap();
    let attach = |body: Value| {
        let r = r.clone();
        async move { call(&r, "POST", "/v1/kb/pods/attach", Some(body), None).await }
    };
    let refused = |s: StatusCode, v: &Value, needle: &str| {
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
        assert_eq!(v["error"]["code"], "invalid_request");
        let m = v["error"]["message"].as_str().unwrap();
        assert!(m.contains(needle), "{needle:?} not in {m:?}");
    };

    // A symlinked manifest is refused, never followed.
    let evil = base.join("repos/evil");
    mounts::write(&evil, "law/x.md", &mounts::doc("X", "Evil."));
    mounts::write(&base, "elsewhere/archway-kb.toml", "pod = \"evil\"\n");
    std::os::unix::fs::symlink(
        base.join("elsewhere/archway-kb.toml"),
        evil.join("archway-kb.toml"),
    )
    .unwrap();
    let (s, v) = attach(json!({"path": evil.display().to_string()})).await;
    refused(s, &v, "symlink");

    // An external mount may not shadow a local child pod.
    mounts::write(
        &h.hub,
        "shadowed/law/local.md",
        &mounts::doc("Local", "Local pod."),
    );
    let (s, v) = attach(
        json!({"path": h.globex_repo.display().to_string(), "subdir": "kb", "slug": "shadowed"}),
    )
    .await;
    refused(s, &v, "shadow");
    std::fs::remove_dir_all(h.hub.join("shadowed")).unwrap();

    // Overlapping roots and duplicates are refused.
    let (s, v) =
        attach(json!({"path": h.northstar.join("law").display().to_string(), "slug": "nested"}))
            .await;
    refused(s, &v, "overlap");
    let (s, v) = attach(json!({"path": h.globex_repo.display().to_string(), "subdir": "kb", "slug": "client-northstar"})).await;
    refused(s, &v, "already attached");
    let (s, v) = attach(json!({"path": h.globex_repo.display().to_string(), "subdir": "kb"})).await;
    refused(s, &v, "no pod slug");
    let (s, _) = attach(json!({"path": "/nope", "owner": "x"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "unknown fields are refused");
    assert_eq!(
        hub_toml(),
        toml,
        "every refusal leaves archway-kb.toml untouched"
    );
    assert!(drain(&mut rx).is_empty());

    // A pod calling itself `archway` and `primary` is mounted, but never as primary.
    let (s, v) = attach(json!({"path": h.archway.display().to_string()})).await;
    refused(s, &v, "no pod slug");
    mounts::write(
        &h.archway,
        "archway-kb.toml",
        "pod = \"archway\"\nkind = \"primary\"\n",
    );
    let (s, v) = attach(json!({"path": h.archway.display().to_string()})).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(v["slug"], "archway");
    let archway = v["pods"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["slug"] == "archway")
        .unwrap();
    assert_eq!(archway["kind"], "shared", "{archway}");
    assert_eq!(archway["external"], true);
    assert_eq!(
        app.config().unwrap().pods["archway"].kind,
        None,
        "no kind recorded for the pod"
    );

    // A neutral pod is attached, searchable at once, then pruned on detach.
    let (s, v) = attach(json!({"path": h.globex_repo.display().to_string(), "subdir": "kb", "slug": "client-globex", "group": "Clients", "title": "Globex"})).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(v["index"]["mode"], "incremental");
    assert!(v["index"]["indexed"].as_u64().unwrap() >= 1, "{v}");
    let globex = v["pods"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["slug"] == "client-globex")
        .unwrap();
    assert_eq!(globex["group"], "Clients");
    assert_eq!(globex["subdir"], "kb");
    assert_eq!(globex["document_count"], 1);
    assert_eq!(drain(&mut rx), ["reindexed", "reindexed"]);
    let search = || {
        let r = r.clone();
        async move {
            let (s, v) = call(
                &r,
                "POST",
                "/v1/kb/search",
                Some(json!({"query": "receipt fourteen days"})),
                None,
            )
            .await;
            assert_eq!(s, StatusCode::OK, "{v}");
            search_uris(&v)
        }
    };
    assert!(
        search()
            .await
            .contains(&"pod://client-globex/law/returns.md".to_string())
    );
    assert_eq!(
        app.config().unwrap().pods["client-globex"]
            .subdir
            .as_deref(),
        Some("kb")
    );

    // An open proposal against the pod blocks detach.
    let target = doc_id(&app, "pod://client-globex/law/returns.md");
    let (s, v) = call(&r, "POST", "/v1/kb/proposals", Some(json!({"target": target, "proposed_markdown": "# Returns\nThirty days.", "rationale": "policy change"})), None).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let pid = v["proposal_id"].as_str().unwrap().to_string();
    drain(&mut rx);
    let detach = |slug: &'static str| {
        let r = r.clone();
        async move {
            call(
                &r,
                "POST",
                "/v1/kb/pods/detach",
                Some(json!({"slug": slug})),
                None,
            )
            .await
        }
    };
    let (s, v) = detach("client-globex").await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("open proposal")
    );
    assert!(hub_toml().contains("[pods.client-globex]"));
    let (s, v) = call(
        &r,
        "POST",
        &format!("/v1/kb/proposals/{pid}/decision"),
        Some(json!({"decision": "decline", "decline_code": "timing_only"})),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(drain(&mut rx), ["proposal"]);

    let (s, v) = detach("client-globex").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["slug"], "client-globex");
    assert!(v["index"]["removed"].as_u64().unwrap() >= 1, "{v}");
    assert!(
        v["pods"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["slug"] != "client-globex")
    );
    assert!(!hub_toml().contains("client-globex"));
    assert!(!search().await.iter().any(|u| u.contains("client-globex")));
    assert_eq!(drain(&mut rx), ["reindexed"]);

    for slug in ["client-globex", "not-mounted"] {
        let (s, v) = detach(slug).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{slug}: {v}");
    }
}

/// The first chunk of the document at `uri`.
fn chunk_of(app: &App, uri: &str) -> String {
    let id = doc_id_any(app, uri);
    let store = app.store.lock().unwrap();
    store
        .conn
        .query_row(
            "SELECT id FROM kb_law_chunks WHERE document_id = ?1 ORDER BY ord LIMIT 1",
            [&id],
            |r| r.get(0),
        )
        .unwrap()
}

/// A document id by URI, ignoring lenses (personal pods included).
fn doc_id_any(app: &App, uri: &str) -> String {
    let u = kb_core::pod_uri::PodUri::parse(uri).unwrap();
    let store = app.store.lock().unwrap();
    store
        .conn
        .query_row(
            "SELECT d.id FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id WHERE p.slug = ?1 AND d.lane = ?2 AND d.path = ?3",
            [u.pod, u.lane.as_str().to_string(), u.path],
            |r| r.get(0),
        )
        .unwrap()
}

/// One synthetic `kb_retrieval_events` row, `hours` old.
fn log_event(app: &App, tool: &str, who: &str, query: &str, chunks: &[&str], ms: i64, hours: i64) {
    let store = app.store.lock().unwrap();
    let (id, chunks, ms, age) = (
        kb_core::ids::new_id(),
        serde_json::to_string(chunks).unwrap(),
        ms.to_string(),
        format!("-{hours} hours"),
    );
    store
        .conn
        .execute(
            "INSERT INTO kb_retrieval_events (id, org_id, tool, principal, intent, query, as_of, result_chunk_ids, latency_ms, created_at)
             VALUES (?1, ?2, ?3, ?4, 'both', ?5, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?6, CAST(?7 AS INTEGER),
                     strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?8))",
            [&id, &store.org_id, tool, who, query, &chunks, &ms, &age],
        )
        .unwrap();
}

fn log_hydration(app: &App, who: &str, tokens: i64, hours: i64) {
    let store = app.store.lock().unwrap();
    let (id, tokens, age) = (
        kb_core::ids::new_id(),
        tokens.to_string(),
        format!("-{hours} hours"),
    );
    store
        .conn
        .execute(
            "INSERT INTO kb_hydrations (id, org_id, principal, task, intent, as_of, token_budget, tokens_used, chunk_ids, created_at)
             VALUES (?1, ?2, ?3, 'task', 'law', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 4000, CAST(?4 AS INTEGER), '[]',
                     strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?5))",
            [&id, &store.org_id, who, &tokens, &age],
        )
        .unwrap();
}

fn telemetry_uris(v: &Value, key: &str) -> Vec<String> {
    v[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["uri"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn retrieval_telemetry_is_operator_only_exact_and_lens_honest() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        ("viewer", r#"["*"]"#, "", "viewer-token"),
        (
            "archway-ops",
            r#"["archway"]"#,
            "can_decide = true\n",
            "narrow-token",
        ),
    ]));
    let (_d, app) = app(cfg);
    let refunds = chunk_of(&app, "pod://archway/law/refunds.md");
    let northstar = chunk_of(&app, "pod://client-northstar/law/northstar.md");
    let private = chunk_of(&app, "pod://personal-sam/law/private.md");
    let gone = "019b4a2e-0000-7000-8000-0000000000ff";
    let long = "é".repeat(300);
    log_event(
        &app,
        "kb_search",
        "claude-agent",
        "refund window",
        &[&refunds, &northstar],
        10,
        1,
    );
    log_event(
        &app,
        "kb_search",
        "codex",
        "refund window",
        &[&refunds],
        20,
        2,
    );
    log_event(&app, "kb_search", "claude-agent", "zebra diary", &[], 30, 3);
    log_event(&app, "debug_search", "codex", "zebra diary", &[], 40, 4);
    log_event(
        &app,
        "kb_context",
        "claude-agent",
        "ship task",
        &[&private, gone],
        50,
        5,
    );
    log_event(&app, "kb_read", "claude-agent", &long, &[], 60, 6);
    log_event(
        &app,
        "kb_search",
        "claude-agent",
        "ancient",
        &[],
        1000,
        24 * 40,
    );
    log_hydration(&app, "claude-agent", 100, 1);
    log_hydration(&app, "codex", 301, 2);
    log_hydration(&app, "codex", 999, 24 * 40);
    let r = http(app);
    let get = |q: String, token: &'static str| {
        let r = r.clone();
        async move {
            call(
                &r,
                "GET",
                &format!("/v1/kb/telemetry/retrieval{q}"),
                None,
                Some(token),
            )
            .await
        }
    };

    // Non-operators get a bare 403, never data.
    let (s, v) = get(String::new(), "viewer-token").await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["error"]["code"], "forbidden");
    openapi_conforms("KbError", &v);
    assert!(!v.to_string().contains("refund"), "{v}");

    // Bad filters fail closed.
    for q in [
        "?since=yesterday",
        "?since=2026-01-02",
        "?tool=kb_delete",
        "?pod=Not%20A%20Slug",
        "?owner=staff",
    ] {
        let (s, v) = get(q.into(), "staff-token").await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{q}: {v}");
        assert_eq!(v["error"]["code"], "invalid_request", "{q}");
    }

    let (s, v) = get(String::new(), "staff-token").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbRetrievalTelemetry", &v);
    assert_eq!(
        v["totals"],
        json!({"events": 6, "principals": 2, "zero_hit": 2, "p50_ms": 30, "p95_ms": 60,
               "hydrations": 2, "avg_pack_tokens": 201})
    );
    assert_eq!(
        v["zero_hit_queries"].as_array().unwrap().len(),
        1,
        "kb_read is not a gap: {v:#}"
    );
    assert_eq!(v["zero_hit_queries"][0]["query"], "zebra diary");
    assert_eq!(v["zero_hit_queries"][0]["count"], 2);
    assert_eq!(v["zero_hit_queries"][0]["principals"], 2);
    let top: Vec<(String, u64, f64)> = v["top_queries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| {
            (
                q["query"].as_str().unwrap().into(),
                q["count"].as_u64().unwrap(),
                q["avg_hits"].as_f64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        top,
        [
            ("refund window".into(), 2, 1.5),
            ("zebra diary".into(), 2, 0.0),
            ("ship task".into(), 1, 2.0)
        ]
    );
    assert_eq!(
        v["hot_docs"],
        json!([
            {"uri": "pod://archway/law/refunds.md", "title": "Refunds", "hits": 2},
            {"uri": "pod://client-northstar/law/northstar.md", "title": "Northstar", "hits": 1}
        ])
    );
    assert_eq!(
        telemetry_uris(&v, "deadwood"),
        ["pod://archway/law/shipping.md"]
    );
    assert_eq!(
        v["by_principal"],
        json!([
            {"principal": "claude-agent", "events": 4, "zero_hit": 1},
            {"principal": "codex", "events": 2, "zero_hit": 1}
        ])
    );
    let recent = v["recent_events"].as_array().unwrap();
    assert_eq!(
        recent.len(),
        6,
        "the 40-day-old event is outside the window"
    );
    assert_eq!(recent[0]["query"], "refund window");
    assert_eq!(recent[0]["principal"], "claude-agent");
    assert_eq!(recent[0]["hit_count"], 2);
    assert_eq!(
        recent[0]["sections"],
        json!([
            {"uri": "pod://archway/law/refunds.md", "title": "Refunds", "breadcrumb": "Refunds > Window", "anchor": "window"},
            {"uri": "pod://client-northstar/law/northstar.md", "title": "Northstar", "breadcrumb": "Northstar", "anchor": "northstar"}
        ])
    );
    let context = &recent[4];
    assert_eq!(context["tool"], "kb_context");
    assert_eq!(
        context["hit_count"], 2,
        "recorded length, not resolved length"
    );
    assert_eq!(
        context["sections"],
        json!([]),
        "hidden and rebuilt chunks are skipped"
    );
    assert_eq!(
        recent[5]["query"], "",
        "a kb_read that resolved nothing in view never echoes its target"
    );
    let body = v.to_string();
    assert!(
        !body.contains("personal-sam") && !body.contains("Private"),
        "{body}"
    );

    // A lens narrowed to one pod never names a document outside it.
    let (s, v) = get(String::new(), "narrow-token").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        v["hot_docs"],
        json!([{"uri": "pod://archway/law/refunds.md", "title": "Refunds", "hits": 2}])
    );
    assert_eq!(
        telemetry_uris(&v, "deadwood"),
        ["pod://archway/law/shipping.md"]
    );
    assert_eq!(v["recent_events"][0]["hit_count"], 2);
    assert_eq!(
        telemetry_uris(&v["recent_events"][0], "sections"),
        ["pod://archway/law/refunds.md"]
    );
    let body = v.to_string();
    assert!(
        !body.contains("northstar")
            && !body.contains("Northstar")
            && !body.contains("personal-sam"),
        "{body}"
    );

    // Filters: pod, principal, tool, and an empty window.
    let (_, v) = get("?pod=client-northstar".into(), "staff-token").await;
    assert_eq!(
        telemetry_uris(&v, "hot_docs"),
        ["pod://client-northstar/law/northstar.md"]
    );
    assert_eq!(v["deadwood"], json!([]));
    assert_eq!(v["recent_events"].as_array().unwrap().len(), 1);
    let (_, v) = get("?principal=codex".into(), "staff-token").await;
    assert_eq!(v["totals"]["events"], 2);
    assert_eq!(v["totals"]["hydrations"], 1);
    let (_, v) = get("?tool=kb_context".into(), "staff-token").await;
    assert_eq!(
        (
            v["totals"]["events"].clone(),
            v["totals"]["hydrations"].clone()
        ),
        (json!(1), json!(2))
    );
    let (_, v) = get("?tool=kb_search".into(), "staff-token").await;
    assert_eq!(v["totals"]["hydrations"], 0);
    assert!(v["totals"]["avg_pack_tokens"].is_null(), "{v}");
    let (s, v) = get("?since=2099-01-01T00:00:00Z".into(), "staff-token").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    openapi_conforms("KbRetrievalTelemetry", &v);
    assert_eq!(v["since"], "2099-01-01T00:00:00.000Z");
    assert_eq!(
        v["totals"],
        json!({"events": 0, "principals": 0, "zero_hit": 0, "p50_ms": null, "p95_ms": null,
               "hydrations": 0, "avg_pack_tokens": null})
    );
    let mut dead = telemetry_uris(&v, "deadwood");
    dead.sort();
    assert_eq!(
        dead,
        [
            "pod://archway/law/refunds.md",
            "pod://archway/law/shipping.md",
            "pod://client-northstar/law/northstar.md"
        ],
        "with no events every visible active document is deadwood"
    );
}

#[tokio::test]
async fn pods_report_the_principal_allowlist() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        (
            "named",
            r#"["client-northstar", "archway", "archway"]"#,
            "can_decide = true\n",
            "named-token",
        ),
    ]));
    let (_d, app) = app(cfg);
    let r = http(app);
    let (s, v) = call(&r, "GET", "/v1/kb/pods", None, Some("staff-token")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(
        v.as_object().unwrap().contains_key("principal_pods") && v["principal_pods"].is_null(),
        "{v}"
    );
    let (_, v) = call(&r, "GET", "/v1/kb/pods", None, Some("named-token")).await;
    assert_eq!(v["principal_pods"], json!(["archway", "client-northstar"]));
}

#[tokio::test]
async fn attach_reports_a_failed_first_index_and_keeps_the_mount() {
    let h = mounts::hub();
    let toml = mounts::PRINCIPALS.to_string();
    let app = hub_app(&h, &toml);
    let (r, mut rx) = http_events(app.clone());
    // The index cannot write its state file, so the first index after the mount fails.
    let state = kb_store_sqlite::ingest::state_path(&app.db);
    std::fs::create_dir_all(&state).unwrap();
    let body = json!({"path": h.globex_repo.display().to_string(), "subdir": "kb", "slug": "client-globex"});
    let (s, v) = call(&r, "POST", "/v1/kb/pods/attach", Some(body), None).await;
    assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "{v}");
    assert_eq!(v["error"]["code"], "attach_index_failed");
    openapi_conforms("KbError", &v);
    let m = v["error"]["message"].as_str().unwrap();
    assert!(
        !m.is_empty() && !m.contains("first index failed"),
        "the bare cause, for Studio's own sentence: {m}"
    );
    assert!(
        std::fs::read_to_string(h.hub.join("archway-kb.toml"))
            .unwrap()
            .contains("[pods.client-globex]"),
        "the mount stays"
    );
    assert!(app.config().unwrap().pods.contains_key("client-globex"));
    assert!(drain(&mut rx).is_empty(), "nothing announced as indexed");

    // Re-index recovers once the cause is gone.
    std::fs::remove_dir(&state).unwrap();
    let (s, v) = call(&r, "POST", "/v1/kb/index", Some(json!({})), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, v) = call(&r, "GET", "/v1/kb/pods", None, None).await;
    assert!(
        v["pods"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["slug"] == "client-globex" && p["document_count"] == 1),
        "{v:#}"
    );
}

/// P1-1: a kb_read's query is its document reference, so Event Replay shows it
/// only when the caller can see a chunk that read returned.
#[tokio::test]
async fn retrieval_telemetry_never_leaks_out_of_lens_kb_read_targets() {
    let cfg = config(&principals_toml(&[
        ("staff", r#"["*"]"#, "can_decide = true\n", "staff-token"),
        (
            "archway-ops",
            r#"["archway"]"#,
            "can_decide = true\n",
            "narrow-token",
        ),
        (
            "sam-ops",
            r#"["*", "personal-sam"]"#,
            "can_decide = true\n",
            "sam-token",
        ),
    ]));
    let (_d, app) = app(cfg);
    let refunds = chunk_of(&app, "pod://archway/law/refunds.md");
    let northstar = chunk_of(&app, "pod://client-northstar/law/northstar.md");
    let private = chunk_of(&app, "pod://personal-sam/law/private.md");
    log_event(
        &app,
        "kb_read",
        "sam",
        "pod://personal-sam/law/private.md",
        &[&private],
        10,
        1,
    );
    log_event(
        &app,
        "kb_read",
        "claude-agent",
        "pod://client-northstar/law/northstar.md",
        &[&northstar],
        10,
        2,
    );
    log_event(
        &app,
        "kb_read",
        "codex",
        "pod://archway/law/refunds.md",
        &[&refunds],
        10,
        3,
    );
    let r = http(app);
    let get = |token: &'static str| {
        let r = r.clone();
        async move {
            let (s, v) = call(&r, "GET", "/v1/kb/telemetry/retrieval", None, Some(token)).await;
            assert_eq!(s, StatusCode::OK, "{v}");
            openapi_conforms("KbRetrievalTelemetry", &v);
            v
        }
    };
    let queries = |v: &Value| -> Vec<String> {
        v["recent_events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["query"].as_str().unwrap().to_string())
            .collect()
    };

    // `*` never covers personal pods.
    let v = get("staff-token").await;
    assert!(!v.to_string().contains("personal-sam"), "{v:#}");
    assert_eq!(
        queries(&v),
        [
            "",
            "pod://client-northstar/law/northstar.md",
            "pod://archway/law/refunds.md"
        ]
    );

    // A lens narrowed to one pod sees only that pod's targets.
    let v = get("narrow-token").await;
    let body = v.to_string();
    assert!(
        !body.contains("personal-sam") && !body.contains("client-northstar"),
        "{v:#}"
    );
    assert_eq!(queries(&v), ["", "", "pod://archway/law/refunds.md"]);

    // Naming the personal pod makes its read visible again.
    let v = get("sam-token").await;
    assert_eq!(
        queries(&v),
        [
            "pod://personal-sam/law/private.md",
            "pod://client-northstar/law/northstar.md",
            "pod://archway/law/refunds.md"
        ]
    );
}
