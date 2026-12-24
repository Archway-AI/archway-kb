mod common;
use common as fixture;

use kb_core::lint::lint;
use kb_core::rename;
use kb_core::vault::Vault;

fn errors(root: &std::path::Path) -> Vec<String> {
    let v = Vault::load(root).unwrap();
    let (r, _) = lint(&v);
    r.issues
        .iter()
        .filter(|i| i.severity == kb_core::analyze::Severity::Error)
        .map(|i| format!("{} {} {}", i.path, i.code, i.message))
        .collect()
}

#[test]
fn rename_rewrites_every_reference_form_and_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fixture::rename_vault(root);
    assert_eq!(errors(root), Vec::<String>::new(), "fixture starts clean");

    let v = Vault::load(root).unwrap();
    let old_id = v
        .docs
        .iter()
        .find(|d| d.rel == "archway/law/policies/refunds.md")
        .unwrap()
        .id
        .clone();
    let plan = rename::plan(
        &v,
        "archway/law/policies/refunds.md",
        "archway/law/policy/refund-rules.md",
    )
    .unwrap();
    let diff = rename::unified_diff(&plan);
    assert!(
        diff.contains("+++ b/archway/law/policy/refund-rules.md"),
        "{diff}"
    );
    assert!(
        root.join("archway/law/policies/refunds.md").exists(),
        "dry run writes nothing"
    );

    let report = rename::apply(&v, &plan).unwrap();
    assert!(!report.noop);
    assert!(!root.join("archway/law/policies/refunds.md").exists());
    assert!(
        root.join(report.backup.as_ref().unwrap())
            .join("archway/law/policies/refunds.md")
            .exists()
    );

    let hb = std::fs::read_to_string(root.join("archway/law/handbook.md")).unwrap();
    for want in [
        "Plain [[refund-rules]]",
        "[[refund-rules|the refund rule]]",
        "[[refund-rules#Refunds]]",
        "path [[policy/refund-rules]]",
        "lane [[law/policy/refund-rules.md]]",
        "[[refund-rules\\|Refund policy]]",
        "`[[refunds]]` in code stays",
        "to: \"[[refund-rules]]\"",
        "to: pod://archway/law/policy/refund-rules.md",
    ] {
        assert!(hb.contains(want), "missing {want:?} in\n{hb}");
    }
    let old = std::fs::read_to_string(root.join("archway/law/policies/refunds-v0.md")).unwrap();
    assert!(old.contains("superseded_by: \"[[refund-rules]]\""), "{old}");
    let t = std::fs::read_to_string(root.join("archway/evidence/tickets/t-1.md")).unwrap();
    assert!(t.contains("to: law/policy/refund-rules\n"), "{t}");
    assert!(
        t.contains("[[pod://archway/law/policy/refund-rules.md|refunds]]"),
        "{t}"
    );

    let v2 = Vault::load(root).unwrap();
    let moved = v2
        .docs
        .iter()
        .find(|d| d.rel == "archway/law/policy/refund-rules.md")
        .unwrap();
    assert_eq!(moved.id, old_id, "identity survives the move");
    assert_eq!(
        errors(root),
        Vec::<String>::new(),
        "zero broken links after rename"
    );

    let snapshot = |r: &std::path::Path| {
        let v = Vault::load(r).unwrap();
        v.docs
            .iter()
            .map(|d| (d.rel.clone(), d.text.clone()))
            .collect::<Vec<_>>()
    };
    let before_again = snapshot(root);
    let again = rename::plan(
        &v2,
        "archway/law/policies/refunds.md",
        "archway/law/policy/refund-rules.md",
    )
    .unwrap();
    assert!(again.noop);
    rename::apply(&v2, &again).unwrap();
    assert_eq!(snapshot(root), before_again, "second run changes nothing");
}

#[test]
fn rename_refuses_to_overwrite_and_detects_concurrent_edits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fixture::rename_vault(root);
    let v = Vault::load(root).unwrap();
    assert!(
        rename::plan(
            &v,
            "archway/law/policies/refunds.md",
            "archway/law/handbook.md"
        )
        .is_err()
    );
    assert!(
        rename::plan(
            &v,
            "archway/law/policies/refunds.md",
            "archway/law/Bad Name.md"
        )
        .is_err()
    );

    let plan = rename::plan(&v, "archway/law/policies/refunds.md", "archway/law/r2.md").unwrap();
    std::fs::write(root.join("archway/law/handbook.md"), "changed underneath").unwrap();
    assert!(rename::apply(&v, &plan).is_err());
    assert!(
        root.join("archway/law/policies/refunds.md").exists(),
        "nothing moved"
    );
    assert!(!root.join("archway/law/r2.md").exists());
}

#[test]
fn moving_a_document_keeps_its_own_relative_links_working() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fixture::rename_vault(root);
    let v = Vault::load(root).unwrap();
    let plan = rename::plan(
        &v,
        "archway/law/handbook.md",
        "archway/evidence/notes/handbook.md",
    )
    .unwrap();
    rename::apply(&v, &plan).unwrap();
    let hb = std::fs::read_to_string(root.join("archway/evidence/notes/handbook.md")).unwrap();
    assert!(hb.contains("path [[law/policies/refunds]]"), "{hb}");
    assert_eq!(errors(root), Vec::<String>::new());
}

fn tree(root: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    fn walk(base: &std::path::Path, dir: &std::path::Path, out: &mut Vec<(String, Vec<u8>)>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let e = e.unwrap();
            let p = e.path();
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().to_string();
            let ft = e.file_type().unwrap();
            if ft.is_symlink() {
                out.push((
                    rel,
                    std::fs::read_link(&p)
                        .unwrap()
                        .to_string_lossy()
                        .as_bytes()
                        .to_vec(),
                ));
            } else if ft.is_dir() {
                walk(base, &p, out);
            } else {
                out.push((rel, std::fs::read(&p).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out.sort();
    out
}

/// F2: rename never writes through a symlinked directory.
#[cfg(unix)]
#[test]
fn rename_refuses_symlinked_destination_dirs() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = dir.path();
    fixture::rename_vault(root);
    symlink(outside.path(), root.join("archway/law/escape")).unwrap();
    let before = tree(root);

    let v = Vault::load(root).unwrap();
    let planned = rename::plan(
        &v,
        "archway/law/handbook.md",
        "archway/law/escape/handbook.md",
    );
    if let Ok(p) = planned {
        assert!(rename::apply(&v, &p).is_err(), "apply must refuse");
    }
    assert_eq!(
        tree(outside.path()),
        Vec::new(),
        "zero bytes outside the vault"
    );
    assert_eq!(tree(root), before, "vault unchanged");

    // A symlink that appears after planning is caught at apply time.
    let p = rename::plan(
        &v,
        "archway/law/handbook.md",
        "archway/law/later/handbook.md",
    )
    .unwrap();
    symlink(outside.path(), root.join("archway/law/later")).unwrap();
    let before = tree(root);
    assert!(rename::apply(&v, &p).is_err());
    assert_eq!(
        tree(outside.path()),
        Vec::new(),
        "zero bytes outside the vault"
    );
    assert_eq!(tree(root), before, "vault unchanged");

    // A symlinked backup directory is refused too.
    std::fs::remove_file(root.join("archway/law/later")).unwrap();
    std::fs::create_dir_all(root.join(".archway-kb")).unwrap();
    symlink(outside.path(), root.join(".archway-kb/backups")).unwrap();
    let p = rename::plan(&v, "archway/law/handbook.md", "archway/law/hb.md").unwrap();
    let before = tree(root);
    assert!(rename::apply(&v, &p).is_err());
    assert_eq!(
        tree(outside.path()),
        Vec::new(),
        "zero bytes outside the vault"
    );
    assert_eq!(tree(root), before, "vault unchanged");
}

/// P3-2: a cross-pod move that would break the pod boundary is refused up front.
#[test]
fn cross_pod_rename_refuses_new_boundary_violations() {
    use fixture::{fm, write};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "client-northstar/law/a.md",
        &format!("{}# A\nSee [[b]].\n", fm("A", "")),
    );
    write(
        root,
        "client-northstar/law/b.md",
        &format!("{}# B\nSee [[a]].\n", fm("B", "")),
    );
    write(
        root,
        "archway/law/x.md",
        &format!("{}# X\nSee [[y]] and [[lonely]].\n", fm("X", "")),
    );
    write(
        root,
        "archway/law/y.md",
        &format!("{}# Y\nSee [[x]].\n", fm("Y", "")),
    );
    write(
        root,
        "client-northstar/law/lonely.md",
        &format!("{}# Lonely\nNo links.\n", fm("Lonely", "")),
    );
    write(
        root,
        "client-acme/law/acme.md",
        &format!("{}# Acme\nSee [[acme]].\n", fm("Acme", "")),
    );
    assert_eq!(errors(root), Vec::<String>::new(), "fixture starts clean");
    let before = tree(root);
    let v = Vault::load(root).unwrap();

    // Inbound: client-northstar/a links to b; b moving into archway makes a cross client -> archway.
    let e = rename::plan(&v, "client-northstar/law/b.md", "archway/law/b.md").unwrap_err();
    assert!(e.to_string().contains("pod_boundary"), "{e}");
    // Outbound: x links to archway/y; x moving into a client pod would link client -> archway.
    let e = rename::plan(&v, "archway/law/x.md", "client-northstar/law/x.md").unwrap_err();
    assert!(e.to_string().contains("pod_boundary"), "{e}");
    assert_eq!(tree(root), before, "zero disk changes");

    // archway -> client links stay legal, so this cross-pod move is fine.
    let p = rename::plan(
        &v,
        "client-northstar/law/lonely.md",
        "client-acme/law/lonely.md",
    )
    .unwrap();
    rename::apply(&v, &p).unwrap();
    assert_eq!(errors(root), Vec::<String>::new());
}
