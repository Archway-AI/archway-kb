#[path = "../../kb-core/tests/common/mounts.rs"]
mod mounts;

use kb_core::config::Config;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::*;
use kb_store_sqlite::ingest::{IndexMode, IndexReport, state_path};
use kb_store_sqlite::lens::Lens;
use mounts::*;
use serde_json::json;
use std::path::{Path, PathBuf};

struct Indexed {
    h: Hub,
    store: Store,
    state: PathBuf,
}

impl Indexed {
    fn new(h: Hub) -> Self {
        let db = h.hub.join(".archway-kb/kb.db");
        let store = Store::open(&db, &config(&h.hub).org_id()).unwrap();
        Indexed {
            state: state_path(&db),
            h,
            store,
        }
    }
    fn index(&mut self, mode: IndexMode) -> IndexReport {
        let c = config(&self.h.hub);
        self.store
            .index(&self.h.hub, &c, mode, None, Some(&self.state))
            .unwrap()
    }
    fn lens(&self) -> Lens {
        let c = config(&self.h.hub);
        self.store.lens(&c.principal(None).unwrap()).unwrap()
    }
    fn hits(&self, q: &str) -> Vec<String> {
        let input: KbSearchInput = serde_json::from_value(json!({ "query": q })).unwrap();
        self.store
            .search(&self.lens(), &input.validate().unwrap(), None)
            .unwrap()
            .hits
            .into_iter()
            .map(|h| h.uri)
            .collect()
    }
    fn count(&self, sql: &str) -> i64 {
        self.store.conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }
}

fn config(hub: &Path) -> Config {
    Config::load(hub).unwrap()
}

fn modes(r: &IndexReport) -> Vec<(String, &'static str, usize)> {
    r.pods
        .iter()
        .map(|(k, v)| (k.clone(), v.mode, v.scanned))
        .collect()
}

fn pods(rows: &[(&str, &'static str, usize)]) -> Vec<(String, &'static str, usize)> {
    rows.iter()
        .map(|(k, m, n)| (k.to_string(), *m, *n))
        .collect()
}

#[test]
fn full_index_spans_every_attached_pod() {
    let mut ix = Indexed::new(hub());
    let r = ix.index(IndexMode::Full);
    assert_eq!((r.mode.as_str(), r.scanned, r.indexed), ("full", 5, 5));
    assert_eq!(
        modes(&r),
        pods(&[
            ("archway", "full", 2),
            ("client-globex", "full", 1),
            ("client-northstar", "full", 2)
        ])
    );

    assert_eq!(
        ix.hits("timeshare resort"),
        ["pod://client-northstar/law/refunds.md"]
    );
    assert_eq!(
        ix.hits("receipt fourteen"),
        ["pod://client-globex/law/returns.md"]
    );
    assert!(
        ix.hits("subdir").is_empty(),
        "files outside subdir stay out"
    );

    // Cross-pod links resolve to edges across repositories.
    assert_eq!(
        ix.count(
            "SELECT count(*) FROM kb_edges WHERE src_uri = 'pod://archway/law/handbook.md'
               AND dst_uri IN ('pod://client-northstar/law/refunds.md', 'pod://client-globex/law/returns.md')"
        ),
        2
    );

    let lens = ix.lens();
    let read: KbReadInput =
        serde_json::from_value(json!({ "ref": "pod://client-globex/law/returns.md" })).unwrap();
    let out = ix.store.read(&lens, read).unwrap();
    assert_eq!(out.document.title, "Returns");
    let ctx: KbContextInput =
        serde_json::from_value(json!({ "task": "timeshare refunds escalation" })).unwrap();
    let out = ix.store.context(&lens, ctx, None).unwrap();
    assert!(
        out.items
            .iter()
            .any(|i| i.uri == "pod://client-northstar/law/refunds.md"),
        "{:?}",
        out.items
    );

    let c = config(&ix.h.hub);
    for (uri, file) in [
        (
            "pod://client-globex/law/returns.md",
            ix.h.globex_repo.join("kb/law/returns.md"),
        ),
        (
            "pod://client-northstar/law/refunds.md",
            ix.h.northstar.join("law/refunds.md"),
        ),
    ] {
        let id = ix.store.visible_doc(&lens, uri).unwrap().0.id;
        let raw = ix.store.raw_doc(&lens, &id, &ix.h.hub, &c).unwrap();
        assert_eq!(raw.markdown, std::fs::read_to_string(file).unwrap());
    }
    let listed = ix.store.list_docs(&lens, &ix.h.hub, &c).unwrap();
    assert_eq!(listed.docs.len(), 5);
    assert!(listed.docs.iter().all(|d| d.broken_links == 0));
}

#[test]
fn incremental_index_reads_only_the_changed_pod() {
    let mut ix = Indexed::new(hub());
    ix.index(IndexMode::Full);
    let r = ix.index(IndexMode::Incremental);
    assert_eq!((r.mode.as_str(), r.scanned), ("incremental", 0));
    assert_eq!(
        modes(&r),
        pods(&[
            ("archway", "unchanged", 0),
            ("client-globex", "unchanged", 0),
            ("client-northstar", "unchanged", 0)
        ])
    );

    write(
        &ix.h.northstar,
        "law/refunds.md",
        &doc("Refunds", "Timeshare refunds now take a capybara review."),
    );
    let t = std::time::Instant::now();
    let r = ix.index(IndexMode::Incremental);
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    assert_eq!((r.scanned, r.indexed, r.removed), (1, 1, 0), "{r:?}");
    assert_eq!(
        modes(&r),
        pods(&[
            ("archway", "unchanged", 0),
            ("client-globex", "unchanged", 0),
            ("client-northstar", "incremental", 1)
        ])
    );
    eprintln!("incremental index of one changed file across three pods: {ms:.1} ms");
    assert!(ms < 50.0, "incremental index took {ms:.1} ms");
    assert_eq!(
        ix.hits("capybara"),
        ["pod://client-northstar/law/refunds.md"]
    );

    // A commit and a deletion in another repository only touch that pod.
    git(&ix.h.northstar, &["commit", "-qam", "edit"]);
    std::fs::remove_file(ix.h.archway.join("law/team.md")).unwrap();
    git(&ix.h.archway, &["commit", "-qam", "rm team"]);
    let r = ix.index(IndexMode::Incremental);
    assert_eq!(r.removed, 1, "{r:?}");
    assert_eq!(r.pods["client-globex"].mode, "unchanged");
    assert_eq!(ix.count("SELECT count(*) FROM kb_law_documents"), 4);
}

#[test]
fn a_moved_pod_root_rescans_only_that_pod() {
    let mut ix = Indexed::new(hub());
    ix.index(IndexMode::Full);
    // Same repository and HEAD, new place: only the root differs.
    let copy = ix.h.northstar.with_file_name("client-northstar-copy");
    let ok = std::process::Command::new("cp")
        .arg("-R")
        .arg(&ix.h.northstar)
        .arg(&copy)
        .status()
        .unwrap();
    assert!(ok.success());
    let toml = ix.h.toml(false).replace(
        &format!("{:?}", ix.h.northstar.display().to_string()),
        &format!("{:?}", copy.display().to_string()),
    );
    ix.h.set_toml(&toml);
    let r = ix.index(IndexMode::Incremental);
    assert_eq!(
        modes(&r),
        pods(&[
            ("archway", "unchanged", 0),
            ("client-globex", "unchanged", 0),
            ("client-northstar", "full", 2)
        ])
    );
    assert_eq!(r.indexed, 0, "same bytes: nothing rewritten");
}

#[test]
fn detaching_a_pod_prunes_its_rows() {
    let mut ix = Indexed::new(hub());
    write(&ix.h.northstar, "law/broken.md", "no frontmatter at all\n");
    let r = ix.index(IndexMode::Full);
    assert_eq!(r.quarantined, 1);
    // An open proposal on an archway document holds archway in the index: pruning
    // would null its target and turn it into an untargeted archway proposal.
    let c = config(&ix.h.hub);
    let lens = ix.lens();
    let p: KbProposeUpdateInput = serde_json::from_value(json!({
        "target": "pod://archway/law/team.md", "proposed_markdown": "# Team\nNew.", "rationale": "Reorg"
    }))
    .unwrap();
    let open = ix.store.propose(&lens, &c, p).unwrap();

    let without = |toml: &str, slug: &str| {
        let start = toml.find(&format!("[pods.{slug}]")).unwrap();
        let end = toml[start + 1..]
            .find("[pods.")
            .map_or(toml.len(), |i| start + 1 + i);
        format!("{}{}", &toml[..start], &toml[end..])
    };
    let toml = without(&without(&ix.h.toml(false), "client-northstar"), "archway");
    ix.h.set_toml(&toml);
    let r = ix.index(IndexMode::Incremental);
    assert_eq!(r.pods["client-northstar"].mode, "detached");
    assert_eq!(r.pods["archway"].mode, "detach_blocked");
    assert_eq!(r.pods["client-globex"].mode, "unchanged");
    assert_eq!(r.removed, 2, "{r:?}");
    assert_eq!(ix.count("SELECT count(*) FROM kb_law_documents"), 3);
    assert_eq!(
        ix.count("SELECT count(*) FROM kb_proposals WHERE target_document_id IS NOT NULL"),
        1,
        "the open proposal keeps its target"
    );

    let decline: ProposalDecision =
        serde_json::from_value(json!({ "decision": "decline", "decline_code": "timing_only" }))
            .unwrap();
    ix.store
        .decide(&lens, &c, &open.proposal_id, decline)
        .unwrap();
    let r = ix.index(IndexMode::Incremental);
    assert_eq!(r.pods["archway"].mode, "detached");
    assert_eq!(r.removed, 2, "{r:?}");

    assert!(ix.hits("timeshare").is_empty());
    assert_eq!(ix.hits("receipt"), ["pod://client-globex/law/returns.md"]);
    assert_eq!(ix.count("SELECT count(*) FROM kb_law_documents"), 1);
    assert_eq!(ix.count("SELECT count(*) FROM kb_ingest_quarantine"), 0);
    assert_eq!(
        ix.count(
            "SELECT count(*) FROM kb_edges e JOIN kb_law_documents d ON d.id = e.src_document_id"
        ),
        ix.count("SELECT count(*) FROM kb_edges")
    );
    let slugs: Vec<String> = {
        let mut st = ix
            .store
            .conn
            .prepare("SELECT slug FROM kb_pods ORDER BY slug")
            .unwrap();
        st.query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    assert_eq!(slugs, ["client-globex"], "detached pod rows are gone");
    let fk: i64 = ix
        .store
        .conn
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(fk, 0);
}

#[test]
fn a_pre_mount_state_file_stays_incremental() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    write(&root, "archway/law/a.md", &doc("A", "Alpha [[b]]."));
    write(&root, "archway/law/b.md", &doc("B", "Beta [[a]]."));
    write(&root, "client-x/law/c.md", &doc("C", "Gamma."));
    git(&root, &["init", "-q"]);
    std::fs::write(root.join(".gitignore"), ".archway-kb/\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let db = root.join(".archway-kb/kb.db");
    let state = state_path(&db);
    let c = Config::default();
    let mut store = Store::open(&db, &c.org_id()).unwrap();
    store
        .index(&root, &c, IndexMode::Full, None, Some(&state))
        .unwrap();

    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    std::fs::write(&state, json!({ "git_head": head, "dirty": [] }).to_string()).unwrap();
    write(&root, "archway/law/a.md", &doc("A", "Alpha changed [[b]]."));
    let r = store
        .index(&root, &c, IndexMode::Incremental, None, Some(&state))
        .unwrap();
    assert_eq!(
        (r.mode.as_str(), r.scanned, r.indexed),
        ("incremental", 1, 1),
        "{r:?}"
    );
    assert_eq!(r.git_head.as_deref(), Some(head.as_str()));
    let saved: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state).unwrap()).unwrap();
    assert_eq!(saved["pods"]["client-x"]["git_head"], json!(head));
    assert_eq!(saved["pods"]["archway"]["dirty"], json!(["law/a.md"]));
}

#[test]
fn read_only_pods_refuse_proposals_and_acceptance() {
    let mut ix = Indexed::new(hub());
    ix.index(IndexMode::Full);
    let lens = ix.lens();
    let c = config(&ix.h.hub);
    let propose = |target: &str| -> KbProposeUpdateInput {
        serde_json::from_value(json!({
            "target": target, "proposed_markdown": "# New\nText.", "rationale": "Because"
        }))
        .unwrap()
    };
    let e = ix
        .store
        .propose(&lens, &c, propose("pod://client-globex/law/returns.md"))
        .unwrap_err();
    assert_eq!(
        e,
        KbError::ReadOnly("pod client-globex is attached read-only".into())
    );
    assert_eq!(e.code(), "forbidden");
    assert_eq!(
        ix.count("SELECT count(*) FROM kb_proposals"),
        0,
        "nothing stored"
    );

    let open = ix
        .store
        .propose(&lens, &c, propose("pod://client-northstar/law/refunds.md"))
        .unwrap();
    let untargeted: KbProposeUpdateInput = serde_json::from_value(json!({
        "proposed_markdown": "# New\nText.", "rationale": "Because"
    }))
    .unwrap();
    ix.store.propose(&lens, &c, untargeted.clone()).unwrap();
    let cites_ms: KbProposeUpdateInput = serde_json::from_value(json!({
        "proposed_markdown": "# New\nText.", "rationale": "Because",
        "evidence_refs": ["pod://client-northstar/law/refunds.md", "pod://client-globex/law/returns.md"]
    }))
    .unwrap();
    assert_eq!(
        ix.store.propose(&lens, &c, cites_ms).unwrap_err(),
        KbError::ReadOnly("pod client-globex is attached read-only".into()),
        "an untargeted proposal citing a read-only pod's evidence"
    );

    // client-northstar flips to read-only after the proposal was filed: accepting it is refused.
    let mut ro = c.clone();
    ro.pods.get_mut("client-northstar").unwrap().read_only = true;
    ro.pods.get_mut("archway").unwrap().read_only = true;
    let accept: ProposalDecision = serde_json::from_value(json!({ "decision": "accept" })).unwrap();
    let e = ix
        .store
        .decide(&lens, &ro, &open.proposal_id, accept.clone())
        .unwrap_err();
    assert_eq!(
        e,
        KbError::ReadOnly("pod client-northstar is attached read-only".into())
    );
    assert_eq!(
        ix.store.propose(&lens, &ro, untargeted).unwrap_err(),
        KbError::ReadOnly("pod archway is attached read-only".into()),
        "an untargeted proposal belongs to archway"
    );
    let decline: ProposalDecision =
        serde_json::from_value(json!({ "decision": "decline", "decline_code": "timing_only" }))
            .unwrap();
    let d = ix
        .store
        .decide(&lens, &ro, &open.proposal_id, decline)
        .unwrap();
    assert_eq!(
        d.status,
        ProposalStatus::Declined,
        "declining writes nothing and stays allowed"
    );
}

#[test]
fn a_newly_attached_pod_cannot_take_over_an_indexed_id() {
    let mut ix = Indexed::new(hub());
    ix.index(IndexMode::Full);
    let team_id: String = ix
        .store
        .conn
        .query_row(
            "SELECT id FROM kb_law_documents WHERE path = 'team.md'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let thief = ix.h.northstar.with_file_name("client-new");
    write(
        &thief,
        "law/x.md",
        &format!(
            "---\nid: {team_id}\ntitle: X\ntype: policy\nauthority: ops\nlifecycle: active\n---\n# X\nMarmoset.\n"
        ),
    );
    ix.h.set_toml(&format!(
        "{}\n[pods.client-new]\npath = {:?}\n",
        ix.h.toml(false),
        thief.display().to_string()
    ));
    let r = ix.index(IndexMode::Incremental);
    assert_eq!(r.pods["client-new"].mode, "full");
    assert_eq!((r.indexed, r.quarantined), (0, 1), "{r:?}");
    let at: (String, String) = ix
        .store
        .conn
        .query_row(
            "SELECT p.slug, d.path FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id WHERE d.id = ?1",
            [&team_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(at, ("archway".to_string(), "team.md".to_string()));
    assert!(ix.hits("marmoset").is_empty());
}
