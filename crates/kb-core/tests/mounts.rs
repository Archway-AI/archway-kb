#[path = "common/mounts.rs"]
mod mounts;

use kb_core::analyze::Severity;
use kb_core::config::{Config, PodConfig};
use kb_core::lint::lint;
use kb_core::rename::{self, RenameError};
use kb_core::vault::{RelError, Vault};
use mounts::*;
use std::path::Path;

fn errors(v: &Vault) -> Vec<(String, &'static str)> {
    lint(v)
        .0
        .issues
        .iter()
        .filter(|i| i.severity == Severity::Error)
        .map(|i| (i.path.clone(), i.code))
        .collect()
}

fn invalid(hub: &Path, toml: &str) -> String {
    std::fs::write(hub.join("archway-kb.toml"), toml).unwrap();
    let c = Config::load(hub).expect("parses");
    c.validate(hub).expect_err("must be refused")
}

#[test]
fn three_attached_repos_lint_clean_with_logical_paths() {
    let h = hub();
    let v = Vault::load(&h.hub).unwrap();
    let rels: Vec<&str> = v.docs.iter().map(|d| d.rel.as_str()).collect();
    assert_eq!(rels, [HANDBOOK, TEAM, RETURNS, ESCALATION, REFUNDS]);
    assert_eq!(errors(&v), [], "lint is clean across mounted pods");

    let globex = v.mounts.iter().find(|m| m.slug == "client-globex").unwrap();
    assert!(globex.external && globex.read_only);
    assert_eq!(globex.root, h.globex_repo.join("kb"));
    assert_eq!(globex.repo_root, h.globex_repo);
    assert!(v.is_read_only("client-globex") && !v.is_read_only("client-northstar"));
    assert_eq!(
        v.mounts.iter().find(|m| m.slug == "archway").unwrap().root,
        h.archway,
        "hub-relative path resolves against the vault root"
    );

    let (m, file) = v.resolve_rel(RETURNS).unwrap();
    assert_eq!(
        (m.slug.as_str(), file),
        ("client-globex", h.globex_repo.join("kb/law/returns.md"))
    );
    for bad in [
        "client-globex/../client-northstar/law/refunds.md",
        "client-globex/law/./returns.md",
        "client-globex//law/returns.md",
        "client-zz/law/x.md",
        "/etc/passwd",
        "client-globex",
    ] {
        assert!(
            matches!(v.resolve_rel(bad), Err(RelError::OutsidePods(_))),
            "{bad}"
        );
    }

    // client -> archway is a pod-boundary violation even across repositories.
    write(
        &h.northstar,
        "law/escalation.md",
        &doc(
            "Escalation",
            "Escalate per [[refunds]] and [[pod://archway/law/team.md]].",
        ),
    );
    let v = Vault::load(&h.hub).unwrap();
    assert_eq!(errors(&v), [(ESCALATION.to_string(), "pod_boundary")]);
}

#[cfg(unix)]
#[test]
fn symlinks_inside_a_mounted_pod_are_flagged_and_never_followed() {
    use std::os::unix::fs::symlink;
    let h = hub();
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "secret.md", &doc("Secret", "Ocelot."));
    symlink(
        outside.path().join("secret.md"),
        h.northstar.join("law/leak.md"),
    )
    .unwrap();
    symlink(outside.path(), h.globex_repo.join("kb/law/dir")).unwrap();
    let v = Vault::load(&h.hub).unwrap();
    assert_eq!(
        v.symlinks,
        ["client-globex/law/dir", "client-northstar/law/leak.md"]
    );
    assert!(v.docs.iter().all(|d| !d.text.contains("Ocelot")));
    let errs = errors(&v);
    assert!(errs.contains(&("client-northstar/law/leak.md".into(), "symlink_forbidden")));
    assert!(errs.contains(&("client-globex/law/dir".into(), "symlink_forbidden")));
    assert_eq!(
        v.resolve_rel("client-globex/law/dir/secret.md"),
        Err(RelError::Symlink("client-globex/law/dir".into()))
    );
}

#[cfg(unix)]
#[test]
fn unsafe_mount_configs_are_refused() {
    use std::os::unix::fs::symlink;
    let h = hub();
    let globex = h.globex_repo.display().to_string();
    let northstar = h.northstar.display().to_string();
    let pod = |slug: &str, body: &str| format!("[pods.{slug}]\n{body}\n");

    for (sub, why) in [
        ("../escape", "`..`"),
        ("/abs", "`..`"),
        ("kb/./law", "`..`"),
        ("kb//law", "empty"),
        ("", "empty"),
        ("missing", "No such file"),
        ("README.md", "not a directory"),
    ] {
        let e = invalid(
            &h.hub,
            &pod(
                "client-globex",
                &format!("path = {globex:?}\nsubdir = {sub:?}"),
            ),
        );
        assert!(e.contains(why), "subdir {sub:?}: {e}");
    }

    symlink(h.globex_repo.join("kb"), h.globex_repo.join("kb-link")).unwrap();
    std::fs::create_dir_all(h.globex_repo.join("real/kb")).unwrap();
    symlink(h.globex_repo.join("real"), h.globex_repo.join("via")).unwrap();
    for sub in ["kb-link", "via/kb"] {
        let e = invalid(
            &h.hub,
            &pod(
                "client-globex",
                &format!("path = {globex:?}\nsubdir = {sub:?}"),
            ),
        );
        assert!(e.contains("symlink"), "{sub}: {e}");
    }

    let e = invalid(
        &h.hub,
        &format!(
            "{}{}",
            pod("client-northstar", &format!("path = {northstar:?}")),
            pod("client-other", &format!("path = {northstar:?}"))
        ),
    );
    assert!(e.contains("overlap"), "{e}");
    std::fs::create_dir_all(h.northstar.join("nested/law")).unwrap();
    let nested = h.northstar.join("nested").display().to_string();
    let e = invalid(
        &h.hub,
        &format!(
            "{}{}",
            pod("client-northstar", &format!("path = {northstar:?}")),
            pod("client-other", &format!("path = {nested:?}"))
        ),
    );
    assert!(e.contains("overlap"), "{e}");
    // A local pod directory may not hold an attached pod either.
    std::fs::create_dir_all(h.hub.join("client-local/law")).unwrap();
    std::fs::create_dir_all(h.hub.join("client-local/inner/law")).unwrap();
    let e = invalid(
        &h.hub,
        &pod("client-inner", "path = \"client-local/inner\""),
    );
    assert!(e.contains("overlap"), "{e}");
    std::fs::remove_dir_all(h.hub.join("client-local")).unwrap();

    let e = invalid(
        &h.hub,
        &format!(
            "pod = \"archway\"\n{}",
            pod("client-northstar", &format!("path = {northstar:?}"))
        ),
    );
    assert!(e.contains("multi-pod"), "{e}");
    let e = invalid(&h.hub, &pod("client-globex", "subdir = \"kb\""));
    assert!(e.contains("needs pods.client-globex.path"), "{e}");
    let e = invalid(&h.hub, &pod("Client_Bad", &format!("path = {northstar:?}")));
    assert!(e.contains("slug"), "{e}");
    let e = invalid(&h.hub, &pod("client-gone", "path = \"../nope\""));
    assert!(e.contains("client-gone.path"), "{e}");
    let e = invalid(&h.hub, &pod("client-up", "path = \"..\""));
    assert!(e.contains("contains the vault root"), "{e}");

    // A broken config never loads as a vault.
    assert!(Vault::load(&h.hub).is_err());
}

#[test]
fn save_round_trips_every_field() {
    let h = hub();
    let c = Config::load(&h.hub).unwrap();
    let mut next = c.clone();
    next.org_id = Some("019b4a2e-0000-7000-8000-0000000000aa".into());
    next.pods.insert(
        "client-new".into(),
        PodConfig {
            title: Some("New".into()),
            ..Default::default()
        },
    );
    next.save(&h.hub).unwrap();
    let back = Config::load(&h.hub).unwrap();
    assert_eq!(
        toml::to_string(&back).unwrap(),
        toml::to_string(&next).unwrap()
    );
    assert_eq!(back.default_principal.as_deref(), Some("ops"));
    assert_eq!(back.embedder.kind.as_deref(), Some("none"));
    assert_eq!(back.principals.len(), 1);
    assert!(back.principals[0].can_decide);
    assert_eq!(back.pods["client-globex"], c.pods["client-globex"]);
    let leftovers: Vec<_> = std::fs::read_dir(&h.hub)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert_eq!(leftovers, Vec::<String>::new());
}

#[test]
fn rename_inside_a_writable_attached_pod_rewrites_across_repos() {
    let h = hub();
    let v = Vault::load(&h.hub).unwrap();
    let plan = rename::plan(&v, REFUNDS, "client-northstar/law/refund-policy.md").unwrap();
    let edited: Vec<&str> = plan.edits.iter().map(|e| e.rel.as_str()).collect();
    assert_eq!(edited, [HANDBOOK, ESCALATION, REFUNDS]);
    let report = rename::apply(&v, &plan).unwrap();
    assert_eq!(report.links_rewritten, 2);

    assert!(
        read(&h.archway, "law/handbook.md")
            .contains("[[pod://client-northstar/law/refund-policy.md]]")
    );
    assert!(read(&h.northstar, "law/escalation.md").contains("[[refund-policy]]"));
    assert!(h.northstar.join("law/refund-policy.md").exists());
    assert!(!h.northstar.join("law/refunds.md").exists());

    let backup = h.hub.join(report.backup.unwrap());
    assert!(backup.starts_with(h.hub.join(".archway-kb/backups")));
    for rel in [HANDBOOK, ESCALATION, REFUNDS] {
        assert!(backup.join(rel).is_file(), "backup of {rel}");
    }
    for (path, _) in h.repos() {
        assert!(
            !path.contains(".archway-kb") && !path.contains("kb-tmp"),
            "nothing but the edits lands in an attached repo: {path}"
        );
    }
    assert_eq!(
        git(&h.northstar, &["status", "--porcelain"]),
        " M law/escalation.md\n D law/refunds.md\n?? law/refund-policy.md\n"
    );
    assert_eq!(git(&h.globex_repo, &["status", "--porcelain"]), "");
    assert_eq!(errors(&Vault::load(&h.hub).unwrap()), []);
}

#[test]
fn rename_refuses_read_only_sources_targets_and_referrers_before_writing() {
    let h = hub();
    let before = h.repos();

    let v = Vault::load(&h.hub).unwrap();
    assert_eq!(
        rename::plan(&v, RETURNS, "client-globex/law/returns-policy.md").unwrap_err(),
        RenameError::ReadOnly("client-globex".into()),
        "source pod"
    );
    assert_eq!(
        rename::plan(&v, REFUNDS, "client-globex/law/refunds.md").unwrap_err(),
        RenameError::ReadOnly("client-globex".into()),
        "destination pod"
    );
    let writable_plan = rename::plan(&v, REFUNDS, "client-northstar/law/refund-policy.md").unwrap();

    h.set_toml(&h.toml(true));
    let ro = Vault::load(&h.hub).unwrap();
    let e = rename::plan(&ro, REFUNDS, "client-northstar/law/refund-policy.md").unwrap_err();
    assert_eq!(e, RenameError::ReadOnly("archway".into()), "referrer pod");
    assert!(e.to_string().contains("attached read-only"), "{e}");
    let e = rename::apply(&ro, &writable_plan).unwrap_err();
    assert!(e.contains("archway is attached read-only"), "{e}");

    assert_eq!(h.repos(), before, "zero bytes written to any repo");
    assert!(!h.hub.join(".archway-kb").exists(), "no backup either");
}
