#[path = "../../kb-core/tests/common/mounts.rs"]
mod mounts;

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_archway-kb");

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

fn vault() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(
        r,
        "archway/law/refunds.md",
        &doc("Refunds", "", "Refunds within thirty days."),
    );
    write(
        r,
        "archway/law/handbook.md",
        &doc(
            "Handbook",
            "edges:\n  - kind: cites\n    to: \"[[refunds]]\"\n",
            "See [[refunds|the rule]].\n\n| a | b |\n|---|---|\n| [[refunds\\|r]] | x |",
        ),
    );
    write(
        r,
        "personal-sam/law/private.md",
        &doc("Private", "", "Zebra diary."),
    );
    d
}

fn run(root: &Path, args: &[&str]) -> (i32, Value, String) {
    let out = Command::new(BIN)
        .arg("--vault")
        .arg(root)
        .arg("--json")
        .args(args)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    (
        out.status.code().unwrap_or(-1),
        serde_json::from_str(stdout.trim()).unwrap_or(Value::Null),
        String::from_utf8_lossy(&out.stderr).to_string(),
    )
}

#[test]
fn version_and_usage_exit_codes() {
    let out = Command::new(BIN).arg("--version").output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("archway-kb "));
    assert_eq!(
        Command::new(BIN)
            .arg("frobnicate")
            .output()
            .unwrap()
            .status
            .code(),
        Some(2)
    );
}

#[test]
fn lint_index_search_rename() {
    let d = vault();
    let r = d.path();
    let (code, v, _) = run(r, &["lint"]);
    assert_eq!(code, 0, "{v}");
    assert_eq!(v["errors"], 0);
    write(
        r,
        "archway/law/broken.md",
        &doc("Broken", "", "[[nowhere]]"),
    );
    let (code, v, _) = run(r, &["lint"]);
    assert_eq!(code, 1);
    assert_eq!(v["issues"][0]["code"], "broken_link");
    std::fs::remove_file(r.join("archway/law/broken.md")).unwrap();

    let (code, v, _) = run(r, &["index", "--full"]);
    assert_eq!(code, 0, "{v}");
    assert_eq!(v["indexed"], 3);
    let (code, v, _) = run(r, &["search", "refunds thirty"]);
    assert_eq!(code, 0);
    assert_eq!(v["hits"][0]["uri"], "pod://archway/law/refunds.md");
    let (_, v, _) = run(r, &["search", "zebra"]);
    assert_eq!(v["hits"].as_array().unwrap().len(), 0);
    let (code, _, err) = run(r, &["read", "pod://personal-sam/law/private.md"]);
    assert_eq!(code, 1, "{err}");

    let (code, v, _) = run(
        r,
        &[
            "rename",
            "--dry-run",
            "archway/law/refunds.md",
            "archway/law/refund-policy.md",
        ],
    );
    assert_eq!(code, 0);
    assert!(
        v["diff"]
            .as_str()
            .unwrap()
            .contains("+See [[refund-policy|the rule]]."),
        "{}",
        v["diff"]
    );
    assert!(r.join("archway/law/refunds.md").exists());
    let (code, v, _) = run(
        r,
        &[
            "rename",
            "archway/law/refunds.md",
            "archway/law/refund-policy.md",
        ],
    );
    assert_eq!(code, 0, "{v}");
    assert_eq!(v["links_rewritten"], 3);
    let (code, v, _) = run(
        r,
        &[
            "rename",
            "archway/law/refunds.md",
            "archway/law/refund-policy.md",
        ],
    );
    assert_eq!((code, v["noop"].as_bool()), (0, Some(true)));
    let (code, v, _) = run(r, &["lint"]);
    assert_eq!((code, v["errors"].as_u64()), (0, Some(0)), "{v}");
    let (_, v, _) = run(r, &["search", "refunds thirty"]);
    assert_eq!(
        v["hits"][0]["uri"], "pod://archway/law/refund-policy.md",
        "rename reindexes the moved file"
    );
}

#[test]
fn mcp_over_stdio_all_four_verbs() {
    let d = vault();
    let mut child = Command::new(BIN)
        .arg("--vault")
        .arg(d.path())
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut ask = |id: i64, method: &str, params: Value| -> Value {
        writeln!(
            stdin,
            "{}",
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
        )
        .unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        out.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    assert_eq!(
        ask(1, "initialize", json!({"protocolVersion": "2025-06-18"}))["result"]["serverInfo"]["name"],
        "archway-kb"
    );
    let tools = ask(2, "tools/list", json!({}));
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 4);
    let call = |ask: &mut dyn FnMut(i64, &str, Value) -> Value, id, name: &str, args: Value| {
        ask(id, "tools/call", json!({"name": name, "arguments": args}))["result"].clone()
    };
    let s = call(&mut ask, 3, "kb_search", json!({"query": "refunds"}));
    assert_eq!(s["isError"], false);
    assert!(
        !s["structuredContent"]["hits"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let p = call(&mut ask, 4, "kb_search", json!({"query": "zebra diary"}));
    assert_eq!(p["structuredContent"]["hits"].as_array().unwrap().len(), 0);
    assert_eq!(
        call(
            &mut ask,
            5,
            "kb_read",
            json!({"ref": "pod://archway/law/refunds.md"})
        )["isError"],
        false
    );
    assert_eq!(
        call(
            &mut ask,
            6,
            "kb_read",
            json!({"ref": "pod://personal-sam/law/private.md"})
        )["isError"],
        true
    );
    assert_eq!(
        call(
            &mut ask,
            7,
            "kb_context",
            json!({"task": "refund question"})
        )["isError"],
        false
    );
    let prop = call(
        &mut ask,
        8,
        "kb_propose_update",
        json!({"proposed_markdown": "# x", "rationale": "y"}),
    );
    assert_eq!(prop["structuredContent"]["status"], "open");
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn serve_answers_debug_search() {
    let d = vault();
    let mut child = Command::new(BIN)
        .arg("--vault")
        .arg(d.path())
        .args(["serve", "--addr", "127.0.0.1:0"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut err = BufReader::new(child.stderr.take().unwrap());
    let mut line = String::new();
    err.read_line(&mut line).unwrap();
    let addr = line.trim().rsplit("http://").next().unwrap().to_string();
    let body = json!({"query": "refunds", "lens": {"principal": "studio", "scopes": ["company"], "clearance": "general"}}).to_string();
    let mut s = std::net::TcpStream::connect(&addr).unwrap();
    write!(s, "POST /v1/kb/debug/search HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    let mut resp = String::new();
    s.read_to_string(&mut resp).unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(resp.starts_with("HTTP/1.1 200"), "{resp}");
    let json: Value = serde_json::from_str(resp.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(json["lens"]["principal"], "studio");
    assert!(json["hits"][0]["stages"]["rrf"]["score"].as_f64().unwrap() > 0.0);
}

#[test]
fn serve_retain_days_prunes_at_startup_and_refuses_zero() {
    let d = vault();
    let (code, _, err) = run(
        d.path(),
        &["serve", "--addr", "127.0.0.1:0", "--retain-days", "0"],
    );
    assert_eq!(code, 2, "{err}");
    let mut child = Command::new(BIN)
        .arg("--vault")
        .arg(d.path())
        .args(["serve", "--addr", "127.0.0.1:0", "--retain-days", "7"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut err = BufReader::new(child.stderr.take().unwrap());
    let (mut pruned, mut listening) = (String::new(), String::new());
    err.read_line(&mut pruned).unwrap();
    err.read_line(&mut listening).unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(
        pruned.contains("pruned telemetry older than 7 day(s): 0 event(s), 0 hydration(s)"),
        "{pruned}"
    );
    assert!(
        listening.contains("listening on http://127.0.0.1:"),
        "{listening}"
    );
}

/// F4: without bearer tokens, `serve` refuses to listen beyond loopback.
#[test]
fn tokenless_serve_refuses_non_loopback_addr() {
    let d = vault();
    for addr in ["0.0.0.0:0", "[::]:0"] {
        let mut child = Command::new(BIN)
            .arg("--vault")
            .arg(d.path())
            .args(["serve", "--addr", addr])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let t = std::time::Instant::now();
        let status = loop {
            if let Some(s) = child.try_wait().unwrap() {
                break Some(s);
            }
            if t.elapsed() > std::time::Duration::from_secs(10) {
                child.kill().unwrap();
                child.wait().unwrap();
                break None;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        let mut err = String::new();
        child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut err)
            .unwrap();
        assert_eq!(
            status.and_then(|s| s.code()),
            Some(2),
            "{addr} must be refused without tokens: {err}"
        );
        assert!(err.contains("loopback"), "{err}");
    }
}

fn uris(v: &Value) -> Vec<String> {
    v["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn pod_attach_list_detach_round_trip() {
    let h = mounts::hub();
    let toml_path = h.hub.join("archway-kb.toml");
    h.set_toml(&format!(
        "{}\n[pods.archway]\npath = \"../repos/archway\"\n",
        mounts::PRINCIPALS
    ));
    let (code, v, err) = run(&h.hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["indexed"], 2);

    let northstar = h.northstar.display().to_string();
    let (code, v, err) = run(
        &h.hub,
        &[
            "pod",
            "attach",
            "client-northstar",
            &northstar,
            "--title",
            "Northstar",
        ],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["action"], "attached");
    assert_eq!(v["index"]["indexed"], 2, "{v}");
    assert_eq!(v["index"]["pods"]["client-northstar"]["mode"], "full");
    assert_eq!(v["index"]["pods"]["archway"]["mode"], "unchanged");
    let (_, v, _) = run(&h.hub, &["search", "timeshare"]);
    assert_eq!(
        uris(&v),
        ["pod://client-northstar/law/refunds.md"],
        "searchable at once"
    );

    let globex = h.globex_repo.display().to_string();
    let (code, _, err) = run(
        &h.hub,
        &[
            "pod",
            "attach",
            "client-globex",
            &globex,
            "--subdir",
            "kb",
            "--read-only",
        ],
    );
    assert_eq!(code, 0, "{err}");
    let (code, v, err) = run(&h.hub, &["pod", "list"]);
    assert_eq!(code, 0, "{err}");
    let rows = v.as_array().unwrap();
    let slugs: Vec<&str> = rows.iter().map(|r| r["slug"].as_str().unwrap()).collect();
    assert_eq!(slugs, ["archway", "client-globex", "client-northstar"]);
    let globex_row = &rows[1];
    assert_eq!(globex_row["external"], true);
    assert_eq!(globex_row["read_only"], true);
    assert_eq!(globex_row["document_count"], 1);
    assert_eq!(
        globex_row["root"],
        h.globex_repo.join("kb").display().to_string()
    );
    assert_eq!(rows[2]["title"], "Northstar");

    let config = kb_core::config::Config::load(&h.hub).unwrap();
    assert_eq!(config.default_principal.as_deref(), Some("ops"));
    assert_eq!(config.embedder.kind.as_deref(), Some("none"));
    assert_eq!(config.principals.len(), 1);
    assert!(config.principals[0].can_decide);
    assert_eq!(config.pods["client-globex"].subdir.as_deref(), Some("kb"));
    assert_eq!(
        config.pods["archway"].path.as_deref(),
        Some("../repos/archway")
    );

    // Refused attaches leave archway-kb.toml byte for byte.
    let saved = std::fs::read(&toml_path).unwrap();
    for args in [
        vec![
            "pod",
            "attach",
            "client-bad",
            globex.as_str(),
            "--subdir",
            "../escape",
        ],
        vec!["pod", "attach", "client-dup", northstar.as_str()],
        vec!["pod", "attach", "client-northstar", northstar.as_str()],
        vec!["pod", "attach", "Not_A_Slug", northstar.as_str()],
        vec!["pod", "attach", "client-none", "/definitely/missing/path"],
    ] {
        let (code, _, err) = run(&h.hub, &args);
        assert_eq!(code, 2, "{args:?}: {err}");
    }
    assert_eq!(std::fs::read(&toml_path).unwrap(), saved);

    let (code, _, err) = run(
        &h.hub,
        &[
            "rename",
            "client-globex/law/returns.md",
            "client-globex/law/r2.md",
        ],
    );
    assert_eq!(code, 2);
    assert!(err.contains("client-globex is attached read-only"), "{err}");

    // Open proposals on the pod's documents block detaching; deciding them unblocks it.
    let db = h.hub.join(".archway-kb/kb.db");
    let c = kb_core::config::Config::load(&h.hub).unwrap();
    let proposal = {
        let store = kb_store_sqlite::Store::open(&db, &c.org_id()).unwrap();
        let lens = store.lens(&c.principal(None).unwrap()).unwrap();
        let input = serde_json::from_value(json!({
            "target": "pod://client-northstar/law/refunds.md", "proposed_markdown": "# R\nX.", "rationale": "Y"
        }))
        .unwrap();
        store.propose(&lens, &c, input).unwrap().proposal_id
    };
    let saved = std::fs::read(&toml_path).unwrap();
    let (code, _, err) = run(&h.hub, &["pod", "detach", "client-northstar"]);
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("open proposal"), "{err}");
    assert_eq!(std::fs::read(&toml_path).unwrap(), saved);
    {
        let store = kb_store_sqlite::Store::open(&db, &c.org_id()).unwrap();
        let lens = store.lens(&c.principal(None).unwrap()).unwrap();
        let d =
            serde_json::from_value(json!({"decision": "decline", "decline_code": "timing_only"}))
                .unwrap();
        store.decide(&lens, &c, &proposal, d).unwrap();
    }

    let (code, v, err) = run(&h.hub, &["pod", "detach", "client-northstar"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["index"]["removed"], 2, "{v}");
    assert_eq!(v["index"]["pods"]["client-northstar"]["mode"], "detached");
    let (_, v, _) = run(&h.hub, &["search", "timeshare"]);
    assert_eq!(uris(&v), Vec::<String>::new(), "pruned from search");
    let (_, v, _) = run(&h.hub, &["pod", "list"]);
    assert_eq!(v.as_array().unwrap().len(), 2);
    assert_eq!(
        kb_core::config::Config::load(&h.hub)
            .unwrap()
            .principals
            .len(),
        1
    );
    let (code, _, err) = run(&h.hub, &["pod", "detach", "client-northstar"]);
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("not attached"), "{err}");
    assert!(
        h.northstar.join("law/refunds.md").exists(),
        "detach never touches the repo"
    );
}

#[test]
fn cli_rename_and_incremental_index_across_attached_repos() {
    let h = mounts::hub();
    let (code, _, err) = run(&h.hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    let (code, v, err) = run(&h.hub, &["lint"]);
    assert_eq!((code, v["errors"].as_u64()), (0, Some(0)), "{err}");

    mounts::write(
        &h.northstar,
        "law/escalation.md",
        &mounts::doc("Escalation", "Escalate per [[refunds]] within a day."),
    );
    let (code, v, err) = run(&h.hub, &["index"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        (
            v["mode"].as_str(),
            v["scanned"].as_u64(),
            v["indexed"].as_u64()
        ),
        (Some("incremental"), Some(1), Some(1)),
        "{v}"
    );
    assert_eq!(v["pods"]["archway"]["mode"], "unchanged");
    assert_eq!(v["pods"]["client-globex"]["mode"], "unchanged");
    eprintln!("cli incremental index elapsed_ms = {}", v["elapsed_ms"]);
    // An absolute path inside an attached repo maps to its pod.
    let abs = h.northstar.join("law/escalation.md").display().to_string();
    let (code, v, err) = run(&h.hub, &["index", &abs]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        (v["mode"].as_str(), v["scanned"].as_u64()),
        (Some("paths"), Some(1)),
        "{v}"
    );

    let (code, v, err) = run(
        &h.hub,
        &[
            "rename",
            "client-northstar/law/refunds.md",
            "client-northstar/law/refund-policy.md",
        ],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["links_rewritten"], 2, "{v}");
    let backup = h.hub.join(v["backup"].as_str().unwrap());
    assert!(backup.starts_with(h.hub.join(".archway-kb/backups")));
    assert!(backup.join("archway/law/handbook.md").is_file());
    assert!(
        h.repos()
            .iter()
            .all(|(p, _)| !p.contains(".archway-kb") && !p.contains("kb-tmp")),
        "no backup or temp file inside an attached repo"
    );
    assert!(
        mounts::read(&h.archway, "law/handbook.md")
            .contains("pod://client-northstar/law/refund-policy.md")
    );
    let (_, v, _) = run(&h.hub, &["search", "timeshare"]);
    assert_eq!(
        uris(&v),
        ["pod://client-northstar/law/refund-policy.md"],
        "rename reindexed the moved file"
    );

    h.set_toml(&h.toml(true));
    let before = h.repos();
    let (code, _, err) = run(
        &h.hub,
        &[
            "rename",
            "client-northstar/law/refund-policy.md",
            "client-northstar/law/refunds.md",
        ],
    );
    assert_eq!(code, 2);
    assert!(err.contains("archway is attached read-only"), "{err}");
    assert_eq!(h.repos(), before);

    // A broken mount config is a usage error before any command runs.
    h.set_toml(
        &h.toml(false)
            .replace("subdir = \"kb\"", "subdir = \"../escape\""),
    );
    let (code, _, err) = run(&h.hub, &["lint"]);
    assert_eq!(code, 2, "{err}");
    assert!(err.contains("subdir"), "{err}");
    let (code, _, err) = run(&h.hub, &["search", "receipt"]);
    assert_eq!(code, 0, "index-only commands still answer: {err}");
}

fn indexed_total(v: &Value) -> u64 {
    v["indexed"].as_u64().unwrap() + v["unchanged"].as_u64().unwrap()
}

#[test]
fn a_path_named_twice_indexes_once_and_survives_full() {
    let d = vault();
    let r = d.path();
    let (code, v, err) = run(r, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(indexed_total(&v), 3, "{v}");
    let rel = "archway/law/refunds.md";
    let (code, v, err) = run(r, &["index", rel, rel]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        (v["scanned"].as_u64(), v["quarantined"].as_u64()),
        (Some(1), Some(0)),
        "{v}"
    );
    let (_, v, _) = run(r, &["search", "refunds thirty"]);
    assert_eq!(v["hits"][0]["uri"], "pod://archway/law/refunds.md", "{v}");
    let (code, v, err) = run(r, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        (
            indexed_total(&v),
            v["removed"].as_u64(),
            v["quarantined"].as_u64(),
            v["skipped_quarantined"].as_u64()
        ),
        (3, Some(0), Some(0), Some(0)),
        "{v}"
    );
    let (_, v, _) = run(r, &["search", "refunds thirty"]);
    assert_eq!(v["hits"][0]["uri"], "pod://archway/law/refunds.md", "{v}");
}

#[test]
fn rename_round_trip_keeps_cross_pod_referrers_indexed() {
    let h = mounts::hub();
    mounts::write(
        &h.archway,
        "law/hub-policy.md",
        &mounts::doc(
            "Hub policy",
            "Gondola refunds follow [[pod://client-northstar/law/refunds.md]].",
        ),
    );
    let (code, v, err) = run(&h.hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    let total = indexed_total(&v);
    for (from, to) in [
        (
            "client-northstar/law/refunds.md",
            "client-northstar/law/refunds2.md",
        ),
        (
            "client-northstar/law/refunds2.md",
            "client-northstar/law/refunds.md",
        ),
    ] {
        let (code, _, err) = run(&h.hub, &["rename", from, to]);
        assert_eq!(code, 0, "{err}");
        let (_, v, _) = run(&h.hub, &["search", "timeshare"]);
        assert_eq!(uris(&v), [format!("pod://{to}")], "rename reindexed {to}");
    }
    let found = |q: &str| {
        let (_, v, _) = run(&h.hub, &["search", q]);
        uris(&v)
    };
    assert_eq!(found("gondola"), ["pod://archway/law/hub-policy.md"]);
    assert_eq!(
        found("timeshare"),
        ["pod://client-northstar/law/refunds.md"]
    );
    let (code, v, err) = run(&h.hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(
        (
            indexed_total(&v),
            v["removed"].as_u64(),
            v["quarantined"].as_u64(),
            v["skipped_quarantined"].as_u64()
        ),
        (total, Some(0), Some(0), Some(0)),
        "{v}"
    );
    assert_eq!(found("gondola"), ["pod://archway/law/hub-policy.md"]);
    assert_eq!(
        found("timeshare"),
        ["pod://client-northstar/law/refunds.md"]
    );
}
