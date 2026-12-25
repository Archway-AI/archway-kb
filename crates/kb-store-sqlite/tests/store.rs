use kb_core::config::{Config, PrincipalConfig};
use kb_core::embed::Embedder;
use kb_core::model::Clearance;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::*;
use kb_store_sqlite::ingest::IndexMode;
use kb_store_sqlite::lens::Lens;
use serde_json::{Value, json};
use std::path::Path;

const OPENAPI: &str = include_str!("../../../packages/kb-contract/schema/openapi-kb-v1.json");

fn conforms(component: &str, v: &impl serde::Serialize) {
    let mut doc: Value = serde_json::from_str(OPENAPI).unwrap();
    doc["$ref"] = json!(format!("#/components/schemas/{component}"));
    let validator = jsonschema::options()
        .with_draft(jsonschema::Draft::Draft202012)
        .should_validate_formats(true)
        .build(&doc)
        .unwrap();
    let inst = serde_json::to_value(v).unwrap();
    let errs: Vec<String> = validator
        .iter_errors(&inst)
        .map(|e| format!("{} at {}", e, e.instance_path))
        .collect();
    assert!(
        errs.is_empty(),
        "{component} does not match the contract: {errs:?}\n{inst:#}"
    );
}

fn write(root: &Path, rel: &str, s: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, s).unwrap();
}

fn doc(title: &str, extra: &str, body: &str) -> String {
    format!("---\ntitle: {title}\ntype: policy\nauthority: ops\n{extra}---\n# {title}\n{body}\n")
}

fn vault(root: &Path) {
    let active = "lifecycle: active\n";
    write(
        root,
        "archway/law/policies/refunds.md",
        &doc(
            "Refunds",
            &format!(
                "{active}governs_contracts: [refund-api]\nid: 019b4a2e-0000-7000-8000-000000000001\n"
            ),
            "## Window\nCustomers get refunds within thirty days of purchase.\n## Exceptions\nGift cards are final sale. See [[refunds-2025]].",
        ),
    );
    write(
        root,
        "archway/law/policies/refunds-2025.md",
        &doc(
            "Refunds 2025",
            "lifecycle: superseded\nsuperseded_by: \"[[refunds]]\"\n",
            "Refunds were allowed within fourteen days only.",
        ),
    );
    write(
        root,
        "archway/law/old/chain-a.md",
        &doc(
            "Chain A",
            "lifecycle: superseded\nsuperseded_by: \"[[chain-b]]\"\n",
            "Platypus migration rule from long ago.",
        ),
    );
    write(
        root,
        "archway/law/old/chain-b.md",
        &doc("Chain B", "lifecycle: retired\n", "Retired successor."),
    );
    write(
        root,
        "archway/law/restricted.md",
        &doc(
            "Board plan",
            &format!("{active}clearance: restricted\n"),
            "Narwhal acquisition timeline.",
        ),
    );
    write(
        root,
        "archway/law/team.md",
        &doc(
            "Eng rule",
            &format!("{active}scope: team:eng\n"),
            "Narwhal deploys need two reviewers.",
        ),
    );
    write(
        root,
        "archway/law/draft.md",
        &doc("Draft rule", "lifecycle: draft\n", "Narwhal draft wording."),
    );
    write(
        root,
        "archway/law/expired.md",
        &doc(
            "Expired rule",
            &format!("{active}valid_from: 2019-01-01\nvalid_until: 2020-01-01\n"),
            "Narwhal holiday schedule for 2019.",
        ),
    );
    write(
        root,
        "archway/evidence/tickets/t-1.md",
        &doc(
            "Ticket 1",
            &format!("{active}type_note: x\n").replace("type_note: x\n", ""),
            "Customer asked for a refund after twenty days; applied [[refunds]].",
        ),
    );
    write(
        root,
        "client-acme/law/acme-rules.md",
        &doc(
            "Acme rules",
            active,
            "Acme wombat returns go through the portal.",
        ),
    );
    write(
        root,
        "personal-sam/law/private.md",
        &doc("Private note", active, "Zebra unicorn diary entry."),
    );
    let key = format!("{}{}", "AKIA", "ABCDEFGHIJKLMNOP");
    write(
        root,
        "archway/law/leak.md",
        &doc("Leak", active, &format!("creds {key}")),
    );
}

fn principal(name: &str, pods: &[&str], scopes: &[&str], clearance: Clearance) -> PrincipalConfig {
    PrincipalConfig {
        name: name.into(),
        pods: pods.iter().map(|s| s.to_string()).collect(),
        scopes: scopes.iter().map(|s| s.to_string()).collect(),
        clearance,
        token_sha256: None,
        can_decide: false,
        can_debug: false,
    }
}

fn setup() -> (tempfile::TempDir, Store, Config) {
    let dir = tempfile::tempdir().unwrap();
    vault(dir.path());
    let config = Config::default();
    let mut store = Store::open(&dir.path().join(".archway-kb/kb.db"), &config.org_id()).unwrap();
    let r = store
        .index(dir.path(), &config, IndexMode::Full, None, None)
        .unwrap();
    assert_eq!(r.quarantined, 1, "{r:?}");
    (dir, store, config)
}

fn default_lens(store: &Store, config: &Config) -> Lens {
    store.lens(&config.principal(None).unwrap()).unwrap()
}

fn search(store: &Store, lens: &Lens, q: &str) -> KbSearchOutput {
    let input: KbSearchInput = serde_json::from_value(json!({ "query": q })).unwrap();
    let out = store
        .search(lens, &input.validate().unwrap(), None)
        .unwrap();
    conforms("KbSearchOutput", &out);
    out
}

#[test]
fn schema_is_the_contract_eight_tables() {
    let store = Store::open_in_memory(&kb_core::ids::default_org_id()).unwrap();
    let mut st = store
        .conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '%\\_fts\\_%' ESCAPE '\\' AND name NOT LIKE '%\\_trgm\\_%' ESCAPE '\\' AND name NOT LIKE '%\\_vec\\_%' ESCAPE '\\' ORDER BY name")
        .unwrap();
    let names: Vec<String> = st
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let mut want: Vec<String> = kb_store_sqlite::TABLES
        .iter()
        .map(|s| s.to_string())
        .collect();
    want.sort();
    assert_eq!(names, want);
    let fts: Vec<String> = store
        .conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%fts5%' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(fts, ["kb_law_chunks_fts", "kb_law_chunks_trgm"]);
}

#[test]
fn prune_telemetry_drops_only_expired_rows() {
    let (_d, store, config) = setup();
    let lens = default_lens(&store, &config);
    search(&store, &lens, "refunds");
    let input: KbContextInput = serde_json::from_value(json!({ "task": "refunds" })).unwrap();
    store.context(&lens, input, None).unwrap();
    let age = |table: &str, days: i64| {
        store
            .conn
            .execute(
                &format!(
                    "UPDATE {table} SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-{days} days')
                     WHERE rowid = (SELECT min(rowid) FROM {table})"
                ),
                [],
            )
            .unwrap();
    };
    let count = |table: &str| -> i64 {
        store
            .conn
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    };
    // Two events (search, context) and one hydration; age the first of each.
    assert_eq!(
        (count("kb_retrieval_events"), count("kb_hydrations")),
        (2, 1)
    );
    age("kb_retrieval_events", 40);
    age("kb_hydrations", 40);
    assert!(store.prune_telemetry(0).is_err(), "zero days is refused");
    let fresh = store.prune_telemetry(60).unwrap();
    assert_eq!(
        (fresh.events, fresh.hydrations),
        (0, 0),
        "nothing is that old"
    );
    let pruned = store.prune_telemetry(30).unwrap();
    assert_eq!((pruned.events, pruned.hydrations), (1, 1));
    assert_eq!(
        (count("kb_retrieval_events"), count("kb_hydrations")),
        (1, 0)
    );
    let again = store.prune_telemetry(30).unwrap();
    assert_eq!((again.events, again.hydrations), (0, 0), "idempotent");
}

#[test]
fn quarantine_is_one_strike() {
    let (dir, mut store, config) = setup();
    let r = store
        .index(dir.path(), &config, IndexMode::Full, None, None)
        .unwrap();
    assert_eq!((r.quarantined, r.skipped_quarantined), (0, 1), "{r:?}");
    let n: i64 = store
        .conn
        .query_row(
            "SELECT count(*) FROM kb_ingest_quarantine WHERE reason = 'raw_secret'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 1);
    let detail: String = store
        .conn
        .query_row("SELECT detail FROM kb_ingest_quarantine", [], |r| r.get(0))
        .unwrap();
    assert!(!detail.contains("AKIA"), "values withheld: {detail}");
}

#[test]
fn search_caps_two_chunks_per_doc_and_reroutes_superseded_law() {
    let (_d, store, config) = setup();
    let lens = default_lens(&store, &config);
    let out = search(&store, &lens, "refunds days purchase gift cards final sale");
    assert!(!out.hits.is_empty());
    let mut per = std::collections::HashMap::new();
    for h in &out.hits {
        *per.entry(&h.document_id).or_insert(0) += 1;
    }
    assert!(per.values().all(|&n| n <= 2), "{per:?}");

    let out = search(&store, &lens, "fourteen");
    assert_eq!(out.hits.len(), 1, "{:?}", out.hits);
    assert_eq!(
        out.hits[0].document_id, "019b4a2e-0000-7000-8000-000000000001",
        "superseded doc reroutes to its active leaf"
    );
    assert_eq!(out.hits[0].lifecycle, kb_core::model::Lifecycle::Active);

    let out = search(&store, &lens, "platypus");
    assert_eq!(out.hits.len(), 1);
    assert_eq!(
        out.hits[0].lifecycle,
        kb_core::model::Lifecycle::Superseded,
        "no active leaf: demoted, not dropped"
    );
}

#[test]
fn lens_denials_look_missing() {
    let (_d, store, config) = setup();
    let lens = default_lens(&store, &config);
    assert!(!lens.pods.contains(&"personal-sam".to_string()));
    assert_eq!(
        search(&store, &lens, "zebra unicorn").hits.len(),
        0,
        "personal pod invisible by default"
    );
    let narwhal = search(&store, &lens, "narwhal");
    assert_eq!(
        narwhal.hits.len(),
        0,
        "restricted, team, draft and expired all filtered: {:?}",
        narwhal.hits
    );
    let read: KbReadInput =
        serde_json::from_value(json!({"ref": "pod://personal-sam/law/private.md"})).unwrap();
    assert_eq!(store.read(&lens, read).unwrap_err(), KbError::NotFound);

    let me = store
        .lens(&principal(
            "sam",
            &["personal-sam"],
            &["company"],
            Clearance::General,
        ))
        .unwrap();
    assert_eq!(search(&store, &me, "zebra unicorn").hits.len(), 1);
    assert_eq!(
        search(&store, &me, "wombat").hits.len(),
        0,
        "named pods only"
    );

    let acme = store
        .lens(&principal(
            "acme",
            &["client-acme"],
            &["company"],
            Clearance::General,
        ))
        .unwrap();
    assert_eq!(search(&store, &acme, "refunds").hits.len(), 0);
    assert_eq!(search(&store, &acme, "wombat").hits.len(), 1);

    let exec = store
        .lens(&PrincipalConfig {
            can_debug: true,
            ..principal(
                "exec",
                &["*"],
                &["company", "team:eng"],
                Clearance::Restricted,
            )
        })
        .unwrap();
    assert!(
        !exec.pods.contains(&"personal-sam".to_string()),
        "* never includes personal pods"
    );
    assert_eq!(
        search(&store, &exec, "narwhal").hits.len(),
        2,
        "restricted + team visible; draft and expired still filtered"
    );

    let dbg: DebugSearchRequest =
        serde_json::from_value(json!({"query": "narwhal", "lens": {"principal": "sim", "scopes": ["company"], "clearance": "general"}})).unwrap();
    let d = store.debug_search(&exec, dbg, None).unwrap();
    conforms("DebugSearchResponse", &d);
    assert_eq!(d.hits.len(), 0);
    assert_eq!(
        d.filtered,
        Filtered {
            clearance: 1,
            scope: 1,
            lifecycle: 1,
            validity: 1
        }
    );

    let wide: DebugSearchRequest =
        serde_json::from_value(json!({"query": "narwhal", "lens": {"principal": "sim", "scopes": ["team:ops"], "clearance": "restricted"}})).unwrap();
    assert!(
        matches!(
            store.debug_search(&lens, wide, None),
            Err(KbError::BadRequest(_))
        ),
        "a lens cannot widen the caller"
    );
}

#[test]
fn read_context_proposals_graph_and_bases_match_contract() {
    let (_d, store, config) = setup();
    let lens = default_lens(&store, &config);
    let read: KbReadInput = serde_json::from_value(
        json!({"ref": "pod://archway/law/policies/refunds.md", "anchor": "exceptions"}),
    )
    .unwrap();
    let r = store.read(&lens, read).unwrap();
    conforms("KbReadOutput", &r);
    assert_eq!(r.sections.len(), 1);
    assert_eq!(r.sections[0].breadcrumb, "Refunds > Exceptions");
    assert_eq!(r.document.governs_contracts, ["refund-api"]);

    let ctx: KbContextInput = serde_json::from_value(json!({"task": "handle a refund request", "governs_contracts": ["refund-api"], "token_budget": 256})).unwrap();
    let c = store.context(&lens, ctx, None).unwrap();
    conforms("KbContextOutput", &c);
    assert!(c.tokens_used <= 256 && !c.items.is_empty());
    assert_eq!(c.items[0].why, Why::GovernsContract);
    assert!(
        c.items[0]
            .text
            .starts_with("[archway | policy | active | always | Refunds"),
        "{}",
        c.items[0].text
    );
    let n: i64 = store
        .conn
        .query_row("SELECT count(*) FROM kb_hydrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);

    let p: KbProposeUpdateInput = serde_json::from_value(json!({
        "target": "019B4A2E-0000-7000-8000-000000000001", "proposed_markdown": "# Refunds\n45 days.", "rationale": "Holiday season"
    })).unwrap();
    let out = store.propose(&lens, &Config::default(), p).unwrap();
    conforms("KbProposeUpdateOutput", &out);
    let secret: KbProposeUpdateInput = serde_json::from_value(json!({
        "proposed_markdown": format!("token {}{}", "ghp_", "a".repeat(36)), "rationale": "x"
    }))
    .unwrap();
    assert!(matches!(
        store.propose(&lens, &Config::default(), secret),
        Err(KbError::BadRequest(_))
    ));
    let hidden: KbProposeUpdateInput =
        serde_json::from_value(json!({"target": "pod://personal-sam/law/private.md", "proposed_markdown": "x", "rationale": "y"})).unwrap();
    assert_eq!(
        store
            .propose(&lens, &Config::default(), hidden)
            .unwrap_err(),
        KbError::NotFound
    );

    let list = store
        .list_proposals(&lens, &Config::default(), Some(ProposalStatus::Open), None)
        .unwrap();
    conforms("KbProposalList", &list);
    assert_eq!(list.proposals.len(), 1);
    let dec: ProposalDecision =
        serde_json::from_value(json!({"decision": "decline", "decline_code": "timing_only"}))
            .unwrap();
    let decided = store
        .decide(&lens, &Config::default(), &out.proposal_id, dec)
        .unwrap();
    conforms("KbProposal", &decided);
    assert_eq!(
        decided.decline_code,
        Some(kb_core::model::DeclineCode::TimingOnly)
    );
    let again: ProposalDecision = serde_json::from_value(json!({"decision": "accept"})).unwrap();
    assert!(matches!(
        store.decide(&lens, &Config::default(), &out.proposal_id, again),
        Err(KbError::Conflict(_))
    ));
    assert!(
        serde_json::from_value::<ProposalDecision>(json!({"decision": "decline"})).is_err(),
        "decline needs a code"
    );

    let g = store
        .graph(&lens, "019b4a2e-0000-7000-8000-000000000001", 2)
        .unwrap();
    conforms("KbGraphResponse", &g);
    assert!(g.nodes.len() >= 3, "{:?}", g.nodes);
    let b = store.bases(&lens).unwrap();
    conforms("KbBasesResponse", &b);
    assert_eq!(
        b.bases.iter().map(|b| b.slug.as_str()).collect::<Vec<_>>(),
        ["archway", "client-acme"]
    );
    let events: i64 = store
        .conn
        .query_row("SELECT count(*) FROM kb_retrieval_events", [], |r| r.get(0))
        .unwrap();
    assert!(events >= 2);
}

fn git(root: &Path, args: &[&str]) {
    let ok = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
}

#[test]
fn incremental_index_follows_git() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    vault(root);
    std::fs::remove_file(root.join("archway/law/leak.md")).unwrap();
    git(root, &["init", "-q"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "init"]);
    let config = Config::default();
    let db = root.join(".archway-kb/kb.db");
    let state = kb_store_sqlite::ingest::state_path(&db);
    let mut store = Store::open(&db, &config.org_id()).unwrap();
    let full = store
        .index(root, &config, IndexMode::Full, None, Some(&state))
        .unwrap();
    assert_eq!(full.mode, "full");

    write(
        root,
        "archway/law/policies/refunds.md",
        &doc(
            "Refunds",
            "lifecycle: active\nid: 019b4a2e-0000-7000-8000-000000000001\n",
            "Now capybara forty days.",
        ),
    );
    let r = store
        .index(root, &config, IndexMode::Incremental, None, Some(&state))
        .unwrap();
    assert_eq!(
        (r.mode.as_str(), r.scanned, r.indexed),
        ("incremental", 1, 1),
        "{r:?}"
    );
    let lens = default_lens(&store, &config);
    assert_eq!(search(&store, &lens, "capybara").hits.len(), 1);

    git(root, &["commit", "-qam", "edit"]);
    std::fs::remove_file(root.join("archway/law/team.md")).unwrap();
    git(root, &["commit", "-qam", "rm"]);
    let r = store
        .index(root, &config, IndexMode::Incremental, None, Some(&state))
        .unwrap();
    assert_eq!(r.removed, 1, "{r:?}");

    let r = store
        .index(root, &config, IndexMode::Incremental, None, Some(&state))
        .unwrap();
    assert_eq!((r.scanned, r.indexed), (0, 0), "nothing changed: {r:?}");
}

struct HashEmbedder;

impl Embedder for HashEmbedder {
    fn model(&self) -> &str {
        "test-hash"
    }
    fn dim(&self) -> usize {
        kb_core::embed::DENSE_DIM
    }
    fn embed(&self, texts: &[String]) -> Result<Vec<Vec<f32>>, String> {
        Ok(texts
            .iter()
            .map(|t| {
                let mut v = vec![0f32; self.dim()];
                for w in t
                    .to_lowercase()
                    .split(|c: char| !c.is_alphanumeric())
                    .filter(|w| w.len() > 2)
                {
                    let h = kb_core::ids::sha256_hex(w.as_bytes());
                    let i = usize::from_str_radix(&h[..6], 16).unwrap() % self.dim();
                    v[i] += 1.0;
                }
                v[0] += 0.01;
                v
            })
            .collect())
    }
}

#[test]
fn dense_arm_joins_rrf_when_vectors_exist() {
    let dir = tempfile::tempdir().unwrap();
    vault(dir.path());
    let config = Config::default();
    let mut store = Store::open(&dir.path().join("kb.db"), &config.org_id()).unwrap();
    let r = store
        .index(
            dir.path(),
            &config,
            IndexMode::Full,
            Some(&HashEmbedder),
            None,
        )
        .unwrap();
    assert!(r.embedded > 0);
    let lens = default_lens(&store, &config);
    let req: DebugSearchRequest =
        serde_json::from_value(json!({"query": "refunds thirty days", "intent": "law"})).unwrap();
    let d = store.debug_search(&lens, req, Some(&HashEmbedder)).unwrap();
    conforms("DebugSearchResponse", &d);
    assert!(
        d.hits
            .iter()
            .any(|h| h.stages.dense.is_some() && h.stages.bm25.is_some()),
        "{:?}",
        d.hits.iter().map(|h| &h.stages).collect::<Vec<_>>()
    );
    assert!(
        d.hits.iter().all(|h| h.stages.rerank.is_none()),
        "no reranker"
    );
}

#[test]
fn rejects_unknown_input_fields() {
    assert!(
        serde_json::from_value::<KbSearchInput>(json!({"query": "x", "principal": "root"}))
            .is_err()
    );
    let bad: KbSearchInput = serde_json::from_value(json!({"query": "  ", "limit": 10})).unwrap();
    assert!(bad.validate().is_err());
}

#[test]
fn contract_validator_is_not_vacuous() {
    let bad = json!({"contract": "archway.kb.v1", "as_of": "2026-01-01T00:00:00Z", "hits": [{"document_id": "nope"}]});
    let r = std::panic::catch_unwind(|| conforms("KbSearchOutput", &bad));
    assert!(r.is_err());
}

/// F2: incremental and explicit-path indexing never follow a symlink.
#[cfg(unix)]
#[test]
fn symlinks_are_never_indexed() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = dir.path();
    let active = "lifecycle: active\n";
    write(
        root,
        "archway/law/strategy.md",
        &doc("Strategy", active, "Archway roadmap marmoset."),
    );
    write(
        root,
        "client-northstar/law/northstar.md",
        &doc("Northstar", active, "Timeshare desk."),
    );
    write(
        outside.path(),
        "outside.md",
        &doc("Outside", active, "Outside ocelot."),
    );
    git(root, &["init", "-q"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "init"]);
    let config = Config::default();
    let db = root.join(".archway-kb/kb.db");
    let state = kb_store_sqlite::ingest::state_path(&db);
    let mut store = Store::open(&db, &config.org_id()).unwrap();
    store
        .index(root, &config, IndexMode::Full, None, Some(&state))
        .unwrap();

    symlink(
        "../../archway/law/strategy.md",
        root.join("client-northstar/law/mirror.md"),
    )
    .unwrap();
    symlink(
        outside.path().join("outside.md"),
        root.join("client-northstar/law/outside.md"),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("client-northstar/evidence")).unwrap();
    symlink(
        outside.path(),
        root.join("client-northstar/evidence/escape"),
    )
    .unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "symlinks"]);

    let northstar = store
        .lens(&principal(
            "northstar",
            &["client-northstar"],
            &["company"],
            Clearance::General,
        ))
        .unwrap();
    let leaked = |store: &Store| {
        let mut out = Vec::new();
        for q in ["marmoset", "ocelot"] {
            for h in search(store, &northstar, q).hits {
                out.push(h.uri);
            }
        }
        for uri in [
            "pod://client-northstar/law/mirror.md",
            "pod://client-northstar/law/outside.md",
            "pod://client-northstar/evidence/escape/outside.md",
        ] {
            let input: KbReadInput = serde_json::from_value(json!({ "ref": uri })).unwrap();
            if store.read(&northstar, input).is_ok() {
                out.push(uri.to_string());
            }
        }
        out
    };

    let r = store
        .index(root, &config, IndexMode::Incremental, None, Some(&state))
        .unwrap();
    assert_eq!(r.mode, "incremental", "{r:?}");
    assert_eq!(leaked(&store), Vec::<String>::new(), "incremental: {r:?}");

    let r = store
        .index(
            root,
            &config,
            IndexMode::Paths(vec![
                "client-northstar/law/mirror.md".into(),
                "client-northstar/law/outside.md".into(),
                "client-northstar/evidence/escape/outside.md".into(),
            ]),
            None,
            Some(&state),
        )
        .unwrap();
    assert_eq!(r.indexed, 0, "{r:?}");
    assert_eq!(leaked(&store), Vec::<String>::new(), "paths: {r:?}");

    store
        .index(root, &config, IndexMode::Full, None, Some(&state))
        .unwrap();
    assert_eq!(leaked(&store), Vec::<String>::new(), "full");
}

#[test]
fn full_reindex_clears_a_stale_quarantine_instead_of_deleting_the_doc() {
    let (dir, mut store, config) = setup();
    let uri = "pod://archway/law/policies/refunds.md";
    let text = std::fs::read_to_string(dir.path().join("archway/law/policies/refunds.md")).unwrap();
    let qsha = kb_core::ids::sha256_hex(format!("{uri}\n{text}").as_bytes());
    // What an earlier run left behind when it saw this file twice.
    store
        .conn
        .execute(
            "INSERT INTO kb_ingest_quarantine (id, org_id, source_uri, content_sha256, reason, detail, byte_size)
             VALUES (?1, ?2, ?3, ?4, 'malformed', 'duplicate_id', 1)",
            rusqlite::params![kb_core::ids::new_id(), config.org_id(), uri, qsha],
        )
        .unwrap();
    let r = store
        .index(dir.path(), &config, IndexMode::Full, None, None)
        .unwrap();
    assert_eq!(
        (r.removed, r.quarantined, r.skipped_quarantined),
        (0, 0, 1),
        "only the raw secret stays quarantined: {r:?}"
    );
    let rows = |sql: &str| -> i64 { store.conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        rows("SELECT count(*) FROM kb_law_documents WHERE path = 'policies/refunds.md'"),
        1
    );
    assert_eq!(rows("SELECT count(*) FROM kb_ingest_quarantine"), 1);
    let lens = default_lens(&store, &config);
    let out = search(&store, &lens, "refunds thirty days purchase");
    assert_eq!(out.hits[0].uri, uri);
}
