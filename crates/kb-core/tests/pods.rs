//! Neutral pod slugs, hub-assigned kinds, and attached-pod manifests.

use kb_core::analyze::Severity;
use kb_core::config::Config;
use kb_core::lint::lint;
use kb_core::model::PodKind;
use kb_core::vault::Vault;
use std::path::Path;

fn write(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

fn doc(title: &str, extra: &str, body: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: policy\nauthority: ops\nlifecycle: active\n{extra}---\n# {title}\n{body}\n"
    )
}

/// `(path, code)` for every lint error.
fn errors(root: &Path) -> Vec<(String, &'static str)> {
    let v = Vault::load(root).unwrap();
    lint(&v)
        .0
        .issues
        .into_iter()
        .filter(|i| i.severity == Severity::Error)
        .map(|i| (i.path, i.code))
        .collect()
}

fn kind_of(root: &Path, slug: &str) -> PodKind {
    Vault::load(root).unwrap().pod_kind(slug)
}

/// A Globex hub: `globex` is the hub's own pod, `shopify-docs` is shared.
#[test]
fn neutral_hub_allows_primary_to_shared_only() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(
        r,
        "archway-kb.toml",
        "[pods.globex]\nkind = \"primary\"\ntitle = \"Globex\"\n\n[pods.shopify-docs]\nkind = \"shared\"\n",
    );
    write(
        r,
        "globex/law/brand.md",
        &doc("Brand", "", "See [[pod://shopify-docs/law/checkout.md]]."),
    );
    write(
        r,
        "shopify-docs/law/checkout.md",
        &doc("Checkout", "", "Checkout rules."),
    );
    assert_eq!(errors(r), []);
    assert_eq!(kind_of(r, "globex"), PodKind::Primary);
    assert_eq!(kind_of(r, "shopify-docs"), PodKind::Shared);

    write(
        r,
        "shopify-docs/law/checkout.md",
        &doc("Checkout", "", "Per [[pod://globex/law/brand.md]]."),
    );
    assert_eq!(
        errors(r),
        [("shopify-docs/law/checkout.md".to_string(), "pod_boundary")]
    );
}

/// The Archway hub: `archway` infers primary; neutral client slugs infer shared.
#[test]
fn archway_hub_infers_kinds_from_neutral_slugs() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(
        r,
        "archway/law/clients.md",
        &doc(
            "Clients",
            "",
            "See [[pod://globex/law/a.md]] and [[pod://northstar-cdp/law/b.md]].",
        ),
    );
    write(r, "globex/law/a.md", &doc("A", "", "Story."));
    write(r, "northstar-cdp/law/b.md", &doc("B", "", "Data."));
    assert_eq!(errors(r), []);
    assert_eq!(kind_of(r, "archway"), PodKind::Primary);
    assert_eq!(kind_of(r, "globex"), PodKind::Shared);

    write(
        r,
        "globex/law/a.md",
        &doc(
            "A",
            "",
            "Per [[pod://archway/law/clients.md]] and [[pod://northstar-cdp/law/b.md]].",
        ),
    );
    let errs = errors(r);
    assert_eq!(
        errs,
        [
            ("globex/law/a.md".to_string(), "pod_boundary"),
            ("globex/law/a.md".to_string(), "pod_boundary"),
        ],
        "shared -> primary and shared -> shared are both refused"
    );
}

#[test]
fn legacy_slugs_keep_their_meaning() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(
        r,
        "archway/law/a.md",
        &doc("A", "", "See [[pod://client-acme/law/b.md]]."),
    );
    write(r, "client-acme/law/b.md", &doc("B", "", "Acme."));
    write(
        r,
        "personal-sam/law/c.md",
        &doc("C", "scope: personal:sam\n", "Mine."),
    );
    assert_eq!(errors(r), []);
    assert_eq!(kind_of(r, "client-acme"), PodKind::Shared);
    assert_eq!(kind_of(r, "personal-sam"), PodKind::Personal);

    write(
        r,
        "archway/law/a.md",
        &doc("A", "", "See [[pod://personal-sam/law/c.md]]."),
    );
    assert_eq!(
        errors(r),
        [("archway/law/a.md".to_string(), "pod_boundary")]
    );
}

#[test]
fn personal_scope_follows_the_assigned_kind_not_the_slug() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(r, "archway-kb.toml", "[pods.notes]\nkind = \"personal\"\n");
    write(
        r,
        "notes/law/a.md",
        &doc("A", "scope: personal:sam\n", "Mine."),
    );
    write(
        r,
        "acme/law/b.md",
        &doc("B", "scope: personal:sam\n", "Not mine."),
    );
    assert_eq!(errors(r), [("acme/law/b.md".to_string(), "pod_boundary")]);
}

#[test]
fn single_pod_checkout_defaults_to_primary() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(
        r,
        "archway-kb.toml",
        "pod = \"globex\"\ntitle = \"Globex\"\ndescription = \"Brand brain\"\n",
    );
    write(
        r,
        "law/brand.md",
        &doc(
            "Brand",
            "evidence_refs:\n  - pod://shopify-docs/evidence/a.md\n",
            "Voice.",
        ),
    );
    assert_eq!(errors(r), []);
    let v = Vault::load(r).unwrap();
    let m = &v.mounts[0];
    assert_eq!(
        (
            m.slug.as_str(),
            m.kind,
            m.title.as_str(),
            m.description.as_str()
        ),
        ("globex", PodKind::Primary, "Globex", "Brand brain")
    );

    write(
        r,
        "archway-kb.toml",
        "pod = \"globex\"\nkind = \"shared\"\n",
    );
    assert_eq!(kind_of(r, "globex"), PodKind::Shared);
    assert_eq!(errors(r), [("law/brand.md".to_string(), "pod_boundary")]);

    write(r, "archway-kb.toml", "pod = \"personal\"\n");
    assert_eq!(kind_of(r, "personal"), PodKind::Personal);
}

/// An external pod repository with its own `archway-kb.toml` manifest.
fn pod_repo(root: &Path, manifest: &str) {
    write(root, "archway-kb.toml", manifest);
    write(root, "law/voice.md", &doc("Voice", "", "Warm and direct."));
}

#[test]
fn attached_manifest_supplies_defaults_and_never_its_kind() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("globex"));
    pod_repo(
        &repo,
        "pod = \"globex\"\ntitle = \"Globex\"\ndescription = \"Brand brain\"\nkind = \"primary\"\n",
    );
    write(
        &hub,
        "archway/law/a.md",
        &doc("A", "", "See [[pod://globex/law/voice.md]]."),
    );
    let attach = |extra: &str| {
        write(
            &hub,
            "archway-kb.toml",
            &format!(
                "[pods.globex]\npath = {:?}\n{extra}",
                repo.display().to_string()
            ),
        );
        let v = Vault::load(&hub).unwrap();
        v.mounts.into_iter().find(|m| m.slug == "globex").unwrap()
    };

    let m = attach("");
    assert_eq!(
        (
            m.kind,
            m.title.as_str(),
            m.description.as_str(),
            m.group.as_deref()
        ),
        (PodKind::Shared, "Globex", "Brand brain", None),
        "the pod's own kind = \"primary\" is ignored"
    );
    assert_eq!(errors(&hub), [], "archway -> globex stays allowed");

    let m = attach(
        "title = \"Globex Co\"\ndescription = \"Client\"\ngroup = \"Clients\"\nkind = \"primary\"\nread_only = true\n",
    );
    assert_eq!(
        (
            m.kind,
            m.title.as_str(),
            m.description.as_str(),
            m.group.as_deref(),
            m.read_only
        ),
        (
            PodKind::Primary,
            "Globex Co",
            "Client",
            Some("Clients"),
            true
        ),
        "only the hub can promote a pod"
    );
    assert_eq!(
        errors(&hub),
        [("archway/law/a.md".to_string(), "pod_boundary")],
        "primary -> primary is not a permitted crossing"
    );
}

#[test]
fn manifest_pods_table_is_a_title_fallback_and_absence_uses_the_slug() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("repo"));
    pod_repo(&repo, "[pods.acme]\ntitle = \"Acme Corp\"\n");
    write(
        &hub,
        "archway-kb.toml",
        &format!("[pods.acme]\npath = {:?}\n", repo.display().to_string()),
    );
    let v = Vault::load(&hub).unwrap();
    assert_eq!(v.mounts[0].title, "Acme Corp");

    std::fs::remove_file(repo.join("archway-kb.toml")).unwrap();
    let v = Vault::load(&hub).unwrap();
    assert_eq!(
        (v.mounts[0].title.as_str(), v.mounts[0].description.as_str()),
        ("acme", "")
    );
}

#[cfg(unix)]
#[test]
fn symlinked_or_corrupt_manifests_are_refused() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("repo"));
    write(&repo, "law/voice.md", &doc("Voice", "", "Warm."));
    write(d.path(), "elsewhere.toml", "title = \"Spoofed\"\n");
    std::os::unix::fs::symlink(
        d.path().join("elsewhere.toml"),
        repo.join("archway-kb.toml"),
    )
    .unwrap();
    write(
        &hub,
        "archway-kb.toml",
        &format!("[pods.acme]\npath = {:?}\n", repo.display().to_string()),
    );
    let e = Config::load(&hub).unwrap().validate(&hub).unwrap_err();
    assert!(e.contains("symlink"), "{e}");

    std::fs::remove_file(repo.join("archway-kb.toml")).unwrap();
    write(&repo, "archway-kb.toml", "title = [not toml");
    let e = Config::load(&hub).unwrap().validate(&hub).unwrap_err();
    assert!(e.contains("pods.acme"), "{e}");

    write(
        &repo,
        "archway-kb.toml",
        &format!("title = {:?}\n", "x".repeat(301)),
    );
    let e = Config::load(&hub).unwrap().validate(&hub).unwrap_err();
    assert!(e.contains("title"), "{e}");
}

#[test]
fn plain_directories_at_the_hub_root_are_not_pods() {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(r, "docs/readme.md", "# Readme\n");
    write(r, "scripts/run.md", "# Run\n");
    write(r, "acme/evidence/a.md", &doc("A", "", "Acme."));
    write(
        r,
        "archway-kb.toml",
        "[pods.empty]\ntitle = \"Configured\"\n",
    );
    std::fs::create_dir_all(r.join("empty")).unwrap();
    let v = Vault::load(r).unwrap();
    let slugs: Vec<&str> = v.mounts.iter().map(|m| m.slug.as_str()).collect();
    assert_eq!(slugs, ["acme", "empty"]);
}
