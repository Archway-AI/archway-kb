//! Hub-assigned pod kinds in the SQLite index: stored metadata, the `kb_edges`
//! boundary triggers, `*` lens expansion, and the neutral home pod.

use kb_core::config::Config;
use kb_core::ids;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::*;
use kb_store_sqlite::ingest::{IndexMode, IndexReport};
use kb_store_sqlite::lens::Lens;
use rusqlite::params;
use serde_json::json;
use std::path::Path;

fn write(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

fn doc(title: &str, body: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: policy\nauthority: ops\nlifecycle: active\n---\n# {title}\n{body}\n"
    )
}

const PRINCIPALS: &str = r#"default_principal = "ops"

[embedder]
kind = "none"

[[principals]]
name = "ops"
pods = ["*"]
scopes = ["company"]
clearance = "general"
can_decide = true

[[principals]]
name = "story-lead"
pods = ["globex"]
scopes = ["company"]
clearance = "general"
can_decide = true

[[principals]]
name = "with-notes"
pods = ["*", "notes"]
scopes = ["company"]
clearance = "general"
"#;

struct Hub {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    store: Store,
}

impl Hub {
    /// A Globex hub: no `archway` pod at all.
    fn new(pods_toml: &str) -> Self {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().to_path_buf();
        write(
            &root,
            "globex/law/brand.md",
            &doc("Brand", "See [[pod://shopify-docs/law/checkout.md]]."),
        );
        write(
            &root,
            "shopify-docs/law/checkout.md",
            &doc("Checkout", "Checkout rules."),
        );
        write(&root, "notes/law/diary.md", &doc("Diary", "Zebra notes."));
        let h = Hub {
            store: Store::open(&root.join(".archway-kb/kb.db"), &Config::default().org_id())
                .unwrap(),
            _dir: d,
            root,
        };
        h.set(pods_toml);
        h
    }
    fn set(&self, pods_toml: &str) {
        write(
            &self.root,
            "archway-kb.toml",
            &format!("{PRINCIPALS}\n{pods_toml}"),
        );
    }
    fn config(&self) -> Config {
        Config::load(&self.root).unwrap()
    }
    fn index(&mut self) -> IndexReport {
        let c = self.config();
        self.store
            .index(&self.root, &c, IndexMode::Incremental, None, None)
            .unwrap()
    }
    fn lens(&self, who: &str) -> Lens {
        self.store
            .lens(&self.config().principal(Some(who)).unwrap())
            .unwrap()
    }
    fn count(&self, sql: &str) -> i64 {
        self.store.conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }
}

const NEUTRAL: &str = r#"
[pods.globex]
kind = "primary"
title = "Globex"
description = "Brand brain"

[pods.shopify-docs]
kind = "shared"
group = "Vendors"

[pods.notes]
kind = "personal"
"#;

#[test]
fn index_stores_hub_metadata_and_updates_it_in_place() {
    let mut h = Hub::new(NEUTRAL);
    let r = h.index();
    assert_eq!((r.indexed, r.quarantined), (3, 0));
    let bases = h.store.bases(&h.lens("ops")).unwrap();
    let got: Vec<_> = bases
        .bases
        .iter()
        .map(|b| {
            (
                b.slug.as_str(),
                b.kind.as_str(),
                b.title.as_str(),
                b.description.as_str(),
                b.group.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("globex", "primary", "Globex", "Brand brain", None),
            (
                "shopify-docs",
                "shared",
                "shopify-docs",
                "",
                Some("Vendors")
            ),
        ]
    );
    let v = serde_json::to_value(&bases).unwrap();
    assert!(v["bases"][0].get("group").is_none(), "no group, no key");

    h.set(
        &NEUTRAL
            .replace("title = \"Globex\"", "title = \"Globex HQ\"")
            .replace("group = \"Vendors\"", "group = \"Partners\""),
    );
    h.index();
    let row: (String, Option<String>) = h
        .store
        .conn
        .query_row("SELECT title, (SELECT pod_group FROM kb_pods WHERE slug = 'shopify-docs') FROM kb_pods WHERE slug = 'globex'", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(row, ("Globex HQ".into(), Some("Partners".into())));
    assert_eq!(
        h.count("SELECT count(*) FROM kb_pods"),
        3,
        "upsert, not a second row"
    );
}

#[test]
fn a_kind_change_rechecks_every_link() {
    let mut h = Hub::new(NEUTRAL);
    h.index();
    assert_eq!(h.count("SELECT count(*) FROM kb_edges"), 1);
    // Both pods primary: globex -> shopify-docs is no longer a permitted crossing.
    h.set(&NEUTRAL.replace("kind = \"shared\"", "kind = \"primary\""));
    let r = h.index();
    assert_eq!(r.mode, "full", "a kind change forces a full re-check");
    assert_eq!(r.quarantined, 1);
    assert_eq!(
        h.count("SELECT count(*) FROM kb_ingest_quarantine WHERE reason = 'pod_boundary'"),
        1
    );
    assert_eq!(h.count("SELECT count(*) FROM kb_edges"), 0);
}

#[test]
fn edge_triggers_enforce_primary_to_shared_on_direct_writes() {
    let mut h = Hub::new(NEUTRAL);
    h.index();
    let org = h.config().org_id();
    let src: String = h
        .store
        .conn
        .query_row("SELECT d.id FROM kb_law_documents d JOIN kb_pods p ON p.id = d.pod_id WHERE p.slug = 'shopify-docs'", [], |r| r.get(0))
        .unwrap();
    let insert = |src_uri: &str, dst_uri: &str| {
        h.store.conn.execute(
            "INSERT INTO kb_edges (id, org_id, src_document_id, src_uri, dst_uri, kind) VALUES (?1, ?2, ?3, ?4, ?5, 'cites')",
            params![ids::new_id(), org, src, src_uri, dst_uri],
        )
    };
    let refused = |r: rusqlite::Result<usize>| r.unwrap_err().to_string();
    assert!(
        refused(insert(
            "pod://shopify-docs/law/checkout.md",
            "pod://globex/law/brand.md"
        ))
        .contains("kb_edges_pod_boundary")
    );
    assert!(
        refused(insert(
            "pod://shopify-docs/law/checkout.md",
            "pod://notes/law/diary.md"
        ))
        .contains("kb_edges_pod_boundary")
    );
    assert!(
        refused(insert(
            "pod://globex/law/brand.md",
            "pod://notes/law/diary.md"
        ))
        .contains("kb_edges_pod_boundary"),
        "notes is personal by assignment, not by slug"
    );
    // An unmounted pod falls back to the inferred kind: personal-* stays sealed.
    assert!(
        refused(insert(
            "pod://globex/law/brand.md",
            "pod://personal-x/law/a.md"
        ))
        .contains("kb_edges_pod_boundary")
    );
    insert(
        "pod://globex/law/brand.md",
        "pod://unmounted-vendor/law/a.md",
    )
    .unwrap();
    insert(
        "pod://shopify-docs/law/checkout.md",
        "pod://shopify-docs/law/other.md",
    )
    .unwrap();

    let update = h.store.conn.execute(
        "UPDATE kb_edges SET dst_uri = 'pod://notes/law/diary.md' WHERE dst_uri = 'pod://shopify-docs/law/checkout.md'",
        [],
    );
    assert!(refused(update).contains("kb_edges_pod_boundary"));
    assert!(refused(insert("pod://Globex/law/a.md", "pod://Globex/law/b.md")).contains("CHECK"));
}

#[test]
fn wildcard_lens_never_includes_a_pod_marked_personal() {
    let mut h = Hub::new(NEUTRAL);
    h.index();
    assert_eq!(h.lens("ops").pods, ["globex", "shopify-docs"]);
    assert_eq!(
        h.lens("with-notes").pods,
        ["globex", "notes", "shopify-docs"]
    );
    // The slug says nothing: a shared `notes` joins `*`, a personal `shopify-docs` leaves it.
    h.set(
        &NEUTRAL
            .replace(
                "[pods.notes]\nkind = \"personal\"",
                "[pods.notes]\nkind = \"shared\"",
            )
            .replace("kind = \"shared\"\ngroup", "kind = \"personal\"\ngroup"),
    );
    h.index();
    assert_eq!(h.lens("ops").pods, ["globex", "notes"]);
}

#[test]
fn untargeted_proposals_land_in_the_single_primary_pod() {
    let mut h = Hub::new(NEUTRAL);
    h.index();
    let c = h.config();
    let untargeted: KbProposeUpdateInput = serde_json::from_value(
        json!({ "proposed_markdown": "# New\nText.", "rationale": "Because" }),
    )
    .unwrap();
    let out = h
        .store
        .propose(&h.lens("ops"), &c, untargeted.clone())
        .unwrap();
    let seen = h
        .store
        .list_proposals(&h.lens("story-lead"), &c, None, None)
        .unwrap();
    assert_eq!(
        seen.proposals
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        [out.proposal_id.as_str()],
        "a globex decider sees the hub's untargeted proposal"
    );
    // Read-only on the home pod blocks it, proving where it would land.
    h.set(&NEUTRAL.replace(
        "description = \"Brand brain\"",
        "description = \"Brand brain\"\nread_only = true",
    ));
    let ro = h.config();
    assert_eq!(
        h.store
            .propose(&h.lens("ops"), &ro, untargeted)
            .unwrap_err(),
        KbError::ReadOnly("pod globex is attached read-only".into())
    );
}

#[test]
fn legacy_index_migrates_in_place() {
    const V0: &str = include_str!("fixtures/sqlite_kb_core_v0.sql");
    // Registers sqlite-vec for every later connection.
    drop(Store::open_in_memory(&Config::default().org_id()).unwrap());
    let d = tempfile::tempdir().unwrap();
    let db = d.path().join("kb.db");
    let org = Config::default().org_id();
    let (archway, acme) = (
        ids::pod_id(&org, "archway"),
        ids::pod_id(&org, "client-acme"),
    );
    let doc_id = ids::doc_id(&org, "archway", "law", "a.md");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(&format!(
            "BEGIN;\n{V0}\n{}\nCOMMIT;",
            kb_store_sqlite::VEC_SQL
        ))
        .unwrap();
        conn.execute("INSERT INTO kb_pods (id, org_id, slug, title) VALUES (?1, ?2, 'archway', 'Archway'), (?3, ?2, 'client-acme', 'Acme')", params![archway, org, acme]).unwrap();
        conn.execute(
            "INSERT INTO kb_law_documents (id, org_id, pod_id, path, title, type, lane, authority, content_sha256) VALUES (?1, ?2, ?3, 'a.md', 'A', 'policy', 'law', 'ops', ?4)",
            params![doc_id, org, archway, "a".repeat(64)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_edges (id, org_id, src_document_id, src_uri, dst_uri, kind) VALUES (?1, ?2, ?3, 'pod://archway/law/a.md', 'pod://client-acme/law/b.md', 'cites')",
            params![ids::new_id(), org, doc_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO kb_proposals (id, org_id, target_document_id, proposed_by, proposed_markdown, rationale) VALUES (?1, ?2, ?3, 'ops', '# A', 'why')",
            params![ids::new_id(), org, doc_id],
        )
        .unwrap();
    }
    let store = Store::open(&db, &org).unwrap();
    let q = |sql: &str| -> String { store.conn.query_row(sql, [], |r| r.get(0)).unwrap() };
    assert_eq!(
        q(
            "SELECT group_concat(slug || ':' || kind, ',') FROM (SELECT * FROM kb_pods ORDER BY slug)"
        ),
        "archway:primary,client-acme:shared"
    );
    assert_eq!(
        q("SELECT dst_uri FROM kb_edges"),
        "pod://client-acme/law/b.md"
    );
    assert_eq!(
        q("SELECT target_document_id FROM kb_proposals"),
        doc_id,
        "proposals keep their target"
    );
    let fk: i64 = store
        .conn
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(fk, 0);
    store
        .conn
        .execute("INSERT INTO kb_pods (id, org_id, slug, kind, title) VALUES (?1, ?2, 'globex', 'shared', 'Globex')", params![ids::pod_id(&org, "globex"), org])
        .unwrap();
    drop(store);
    Store::open(&db, &org).expect("a migrated index reopens without migrating again");
}
