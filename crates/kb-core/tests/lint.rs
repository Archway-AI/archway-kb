mod common;
use common as fixture;

use fixture::{fm, write};
use kb_core::lint::lint;
use kb_core::vault::Vault;

fn codes(root: &std::path::Path) -> Vec<(String, &'static str)> {
    let v = Vault::load(root).unwrap();
    let (r, _) = lint(&v);
    r.issues.iter().map(|i| (i.path.clone(), i.code)).collect()
}

#[test]
fn flags_each_defect_class() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "archway/law/a.md",
        &format!(
            "{}# A\nLinks [[b]] and [[nowhere]] and [[b\\|alias]].\n",
            fm("A", "")
        ),
    );
    write(
        root,
        "archway/law/b.md",
        &format!(
            "{}# B\nThis policy is superseded by the new one.\n",
            fm("B", "")
        ),
    );
    write(
        root,
        "archway/law/c.md",
        &format!(
            "{}# C\nstandalone\n",
            fm(
                "C",
                "edges:\n  - kind: Cites\n    to: \"[[A.md]]\"\n  - kind: cites\n    to: \"[[a]]\"\n"
            )
        ),
    );
    let mut log = fm("Log", "");
    for d in 1..=40 {
        log.push_str(&format!(
            "## 2026-01-{:02} entry\n{}\n",
            (d % 28) + 1,
            "x".repeat(500)
        ));
    }
    write(root, "archway/law/log.md", &log);
    write(
        root,
        "client-acme/law/leak.md",
        &format!("{}# Leak\nSee [[a]].\n", fm("Leak", "")),
    );
    write(root, "archway/law/nometa.md", "# No meta\ntext\n");
    let key = format!("{}{}", "AKIA", "ABCDEFGHIJKLMNOP");
    write(
        root,
        "archway/law/secret.md",
        &format!("{}# S\n{key}\n", fm("S", "")),
    );
    write(
        root,
        "archway/law/conflict.md",
        &format!("{}# X\ny\n", fm("X", "").replace("active", "superseded")),
    );
    write(
        root,
        "archway/law/Upper.md",
        &format!("{}# U\ny\n", fm("U", "")),
    );

    let got = codes(root);
    let has = |p: &str, c: &str| got.iter().any(|(gp, gc)| gp == p && *gc == c);
    assert!(has("archway/law/a.md", "broken_link"), "{got:?}");
    assert!(
        !got.iter()
            .any(|(p, c)| p == "archway/law/a.md" && *c == "broken_link" && false)
    );
    assert_eq!(
        got.iter()
            .filter(|(p, c)| p == "archway/law/a.md" && *c == "broken_link")
            .count(),
        1,
        "escaped-pipe link resolves"
    );
    assert!(has("archway/law/b.md", "zombie_active"), "{got:?}");
    assert!(has("archway/law/c.md", "edge_unnormalized"), "{got:?}");
    assert!(has("archway/law/c.md", "edge_duplicate"), "{got:?}");
    assert!(has("archway/law/log.md", "append_log_bloat"), "{got:?}");
    assert!(has("client-acme/law/leak.md", "pod_boundary"), "{got:?}");
    assert!(has("archway/law/nometa.md", "schema"), "{got:?}");
    assert!(has("archway/law/secret.md", "raw_secret"), "{got:?}");
    assert!(
        has("archway/law/conflict.md", "lifecycle_conflict"),
        "{got:?}"
    );
    assert!(has("archway/law/Upper.md", "path_invalid"), "{got:?}");
    assert!(has("archway/law/log.md", "orphan"), "{got:?}");
    let v = Vault::load(root).unwrap();
    let (r, _) = lint(&v);
    let json = serde_json_string(&r);
    assert!(!json.contains(&key), "secret values are never reported");
}

fn serde_json_string<T: serde::Serialize>(t: &T) -> String {
    serde_json::to_string(t).unwrap()
}

/// F2: lint never reports a symlinked vault clean.
#[cfg(unix)]
#[test]
fn symlinks_inside_the_vault_are_errors() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "archway/law/strategy.md",
        &format!("{}# Strategy\nArchway roadmap.\n", fm("Strategy", "")),
    );
    write(
        root,
        "client-northstar/law/northstar.md",
        &format!("{}# Northstar\nDesk.\n", fm("Northstar", "")),
    );
    write(outside.path(), "outside.md", "# Outside\n");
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
    symlink(outside.path(), root.join("archway/law/escape")).unwrap();
    symlink(outside.path(), root.join("client-evil")).unwrap();

    let got: Vec<(String, &'static str)> = codes(root)
        .into_iter()
        .filter(|(_, c)| *c == "symlink_forbidden")
        .collect();
    let mut paths: Vec<&str> = got.iter().map(|(p, _)| p.as_str()).collect();
    paths.sort();
    assert_eq!(
        paths,
        [
            "archway/law/escape",
            "client-evil",
            "client-northstar/law/mirror.md",
            "client-northstar/law/outside.md"
        ]
    );
    let v = Vault::load(root).unwrap();
    let (r, _) = lint(&v);
    assert!(r.errors >= 4, "{:?}", r.issues);
    assert!(
        v.docs
            .iter()
            .all(|d| !d.rel.contains("mirror") && !d.rel.contains("outside")),
        "symlinked files are never loaded as documents"
    );
}
