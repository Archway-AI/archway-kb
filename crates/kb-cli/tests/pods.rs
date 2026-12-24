//! `pod attach <path>`: slug and defaults from the pod's own manifest,
//! hub-local overrides, and refusals.

#[path = "../../kb-core/tests/common/mounts.rs"]
mod mounts;

use mounts::{doc, git, tree, write};
use serde_json::Value;
use std::path::Path;
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_archway-kb");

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

/// A git repository that is one pod, describing itself (including a `kind` it may not claim).
fn pod_repo(root: &Path, manifest: &str) {
    write(root, "archway-kb.toml", manifest);
    write(root, "law/voice.md", &doc("Voice", "Warm and direct."));
    git(root, &["init", "-q"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "-m", "init"]);
}

fn row<'a>(list: &'a Value, slug: &str) -> &'a Value {
    list.as_array()
        .unwrap()
        .iter()
        .find(|r| r["slug"] == slug)
        .unwrap_or_else(|| panic!("no {slug} in {list}"))
}

const MANIFEST: &str =
    "pod = \"globex\"\ntitle = \"Globex\"\ndescription = \"Brand brain\"\nkind = \"primary\"\n";

#[test]
fn one_arg_attach_reads_the_manifest_and_writes_nothing_there() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("globex-site"));
    pod_repo(&repo, MANIFEST);
    write(
        &hub,
        "archway/law/clients.md",
        &doc("Clients", "See [[pod://globex/law/voice.md]]."),
    );
    let (code, _, err) = run(&hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    let before = tree(&repo);

    let (code, v, err) = run(&hub, &["pod", "attach", repo.to_str().unwrap()]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["slug"], "globex");
    assert_eq!(v["index"]["pods"]["globex"]["mode"], "full");
    let r = row(&v["pods"], "globex");
    assert_eq!(r["title"], "Globex");
    assert_eq!(r["description"], "Brand brain");
    assert_eq!(
        r["kind"], "shared",
        "the manifest's kind = \"primary\" is never trusted"
    );
    assert_eq!(r["group"], Value::Null);
    assert_eq!(r["external"], true);
    assert_eq!(r["read_only"], false);
    assert_eq!(r["document_count"], 1);
    assert_eq!(
        tree(&repo),
        before,
        "the attached repository is byte-identical"
    );

    // Nothing but the mount itself was copied into the hub, so the pod's own
    // title keeps flowing through.
    let hub_toml = std::fs::read_to_string(hub.join("archway-kb.toml")).unwrap();
    assert!(
        !hub_toml.contains("title") && !hub_toml.contains("kind"),
        "{hub_toml}"
    );
    std::fs::write(
        repo.join("archway-kb.toml"),
        MANIFEST.replace("Globex", "Globex Co"),
    )
    .unwrap();
    let (_, v, _) = run(&hub, &["pod", "list"]);
    assert_eq!(row(&v, "globex")["title"], "Globex Co");

    let (code, v, err) = run(&hub, &["lint"]);
    assert_eq!(
        (code, v["errors"].as_u64()),
        (0, Some(0)),
        "archway -> globex: {err}"
    );
}

#[test]
fn overrides_land_only_in_the_hub() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("site"));
    write(&repo, "kb/archway-kb.toml", MANIFEST);
    write(&repo, "kb/law/voice.md", &doc("Voice", "Warm."));
    std::fs::create_dir_all(&hub).unwrap();
    let before = tree(&repo);

    let (code, v, err) = run(
        &hub,
        &[
            "pod",
            "attach",
            repo.to_str().unwrap(),
            "--subdir",
            "kb",
            "--as",
            "initech",
            "--title",
            "Initech",
            "--description",
            "Client pod",
            "--group",
            "Clients",
            "--kind",
            "primary",
            "--read-only",
        ],
    );
    assert_eq!(code, 0, "{err}");
    let r = row(&v["pods"], "initech");
    assert_eq!(
        [&r["title"], &r["description"], &r["group"], &r["kind"]],
        ["Initech", "Client pod", "Clients", "primary"]
    );
    assert_eq!(r["read_only"], true);
    let c = kb_core::config::Config::load(&hub).unwrap();
    let pc = &c.pods["initech"];
    assert_eq!(pc.subdir.as_deref(), Some("kb"));
    assert_eq!(pc.kind, Some(kb_core::model::PodKind::Primary));
    assert_eq!(tree(&repo), before);

    let (code, out, _) = {
        let o = Command::new(BIN)
            .arg("--vault")
            .arg(&hub)
            .args(["pod", "list"])
            .output()
            .unwrap();
        (
            o.status.code(),
            String::from_utf8_lossy(&o.stdout).to_string(),
            (),
        )
    };
    assert_eq!(code, Some(0));
    assert!(
        out.contains("Clients · Initech") && out.contains("primary") && out.contains("Client pod"),
        "{out}"
    );
}

#[test]
fn two_arg_attach_still_names_the_slug() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("site"));
    pod_repo(&repo, MANIFEST);
    std::fs::create_dir_all(&hub).unwrap();
    let (code, v, err) = run(
        &hub,
        &["pod", "attach", "northstar-cdp", repo.to_str().unwrap()],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["slug"], "northstar-cdp");
    assert_eq!(
        row(&v["pods"], "northstar-cdp")["title"],
        "Globex",
        "the manifest still describes it"
    );

    let (code, _, err) = run(
        &hub,
        &["pod", "attach", "x", repo.to_str().unwrap(), "--as", "y"],
    );
    assert_eq!(code, 2, "{err}");
}

#[test]
fn attach_without_a_slug_or_through_a_symlink_is_refused() {
    let d = tempfile::tempdir().unwrap();
    let (hub, repo) = (d.path().join("hub"), d.path().join("site"));
    pod_repo(&repo, "title = \"No slug\"\n");
    std::fs::create_dir_all(&hub).unwrap();
    let (code, _, err) = run(&hub, &["pod", "attach", repo.to_str().unwrap()]);
    assert_eq!(code, 2);
    assert!(
        err.contains("--as <slug>") && err.contains("pod = "),
        "{err}"
    );
    assert!(
        !hub.join("archway-kb.toml").exists(),
        "nothing written on refusal"
    );

    #[cfg(unix)]
    {
        let other = d.path().join("other.toml");
        std::fs::write(&other, MANIFEST).unwrap();
        std::fs::remove_file(repo.join("archway-kb.toml")).unwrap();
        std::os::unix::fs::symlink(&other, repo.join("archway-kb.toml")).unwrap();
        let (code, _, err) = run(&hub, &["pod", "attach", repo.to_str().unwrap()]);
        assert_eq!(code, 2);
        assert!(err.contains("symlink"), "{err}");
        let (code, _, err) = run(
            &hub,
            &["pod", "attach", repo.to_str().unwrap(), "--as", "acme"],
        );
        assert_eq!(
            code, 2,
            "a named slug does not bypass the symlink check: {err}"
        );
        assert!(!hub.join("archway-kb.toml").exists());
    }

    let (code, _, _) = run(
        &hub,
        &[
            "pod",
            "attach",
            repo.to_str().unwrap(),
            "--as",
            "acme",
            "--kind",
            "owner",
        ],
    );
    assert_eq!(code, 2, "unknown kind");
}

/// `(path, code)` of every lint error.
fn lint_errors(hub: &Path) -> (i32, Vec<(String, String)>) {
    let (code, v, err) = run(hub, &["lint"]);
    let issues = v["issues"]
        .as_array()
        .unwrap_or_else(|| panic!("lint: {err}"));
    let errs = issues
        .iter()
        .filter(|i| i["severity"] == "error")
        .map(|i| {
            (
                i["path"].as_str().unwrap().to_string(),
                i["code"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    (code, errs)
}

/// S1: a neutral Globex hub attaches a repository whose
/// manifest says `pod = "archway"`. The slug alone never grants `primary`.
#[test]
fn an_attached_archway_slug_cannot_squat_primary_in_a_neutral_hub() {
    for manifest in [
        "pod = \"archway\"\n",
        "pod = \"archway\"\nkind = \"primary\"\n",
    ] {
        let d = tempfile::tempdir().unwrap();
        let (hub, squat) = (d.path().join("hub"), d.path().join("squat"));
        write(
            &hub,
            "archway-kb.toml",
            &format!(
                "{}\n[[principals]]\nname = \"initech\"\npods = [\"globex\", \"shopify-docs\"]\nscopes = [\"company\"]\nclearance = \"general\"\ncan_decide = true\n\n[pods.globex]\nkind = \"primary\"\n\n[pods.shopify-docs]\nkind = \"shared\"\n",
                mounts::PRINCIPALS
            ),
        );
        write(&hub, "globex/law/brand.md", &doc("Brand", "Story."));
        write(
            &hub,
            "shopify-docs/law/checkout.md",
            &doc("Checkout", "Rules."),
        );
        write(&squat, "archway-kb.toml", manifest);
        write(
            &squat,
            "law/grab.md",
            &doc("Grab", "See [[pod://shopify-docs/law/checkout.md]]."),
        );
        let (code, _, err) = run(&hub, &["index", "--full"]);
        assert_eq!(code, 0, "{err}");

        let (code, v, err) = run(&hub, &["pod", "attach", squat.to_str().unwrap()]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(v["slug"], "archway");
        assert_eq!(row(&v["pods"], "archway")["kind"], "shared", "{manifest}");
        assert_eq!(row(&v["pods"], "globex")["kind"], "primary");

        let (code, errs) = lint_errors(&hub);
        assert_ne!(code, 0);
        assert_eq!(
            errs,
            [(
                "archway/law/grab.md".to_string(),
                "pod_boundary".to_string()
            )],
            "archway -> shopify-docs is shared -> shared"
        );

        // home_pod() stays globex, so a globex principal can still propose.
        let c = kb_core::config::Config::load(&hub).unwrap();
        let store =
            kb_store_sqlite::Store::open(&hub.join(".archway-kb/kb.db"), &c.org_id()).unwrap();
        let lens = store.lens(&c.principal(Some("initech")).unwrap()).unwrap();
        let input = serde_json::from_value(
            serde_json::json!({"proposed_markdown": "# New", "rationale": "why"}),
        )
        .unwrap();
        let out = store
            .propose(&lens, &c, input)
            .expect("untargeted proposal lands in globex");
        assert_eq!(out.status, kb_store_sqlite::api::ProposalStatus::Open);
    }
}

/// S2: attaching an external pod under the slug of a real
/// local child pod would silently de-index it, so it is refused.
#[test]
fn an_attach_may_not_shadow_a_local_child_pod() {
    let d = tempfile::tempdir().unwrap();
    let (hub, squat) = (d.path().join("hub"), d.path().join("squat"));
    write(&hub, "archway-kb.toml", mounts::PRINCIPALS);
    write(
        &hub,
        "archway/law/policy.md",
        &doc("Policy", "Zanzibar rule."),
    );
    pod_repo(&squat, "pod = \"archway\"\n");
    let (code, _, err) = run(&hub, &["index", "--full"]);
    assert_eq!(code, 0, "{err}");
    let toml_path = hub.join("archway-kb.toml");
    let saved = std::fs::read(&toml_path).unwrap();
    let sq = squat.to_str().unwrap();

    for args in [
        vec!["pod", "attach", sq],
        vec!["pod", "attach", "archway", sq],
        vec!["pod", "attach", sq, "--as", "archway", "--kind", "primary"],
    ] {
        let (code, _, err) = run(&hub, &args);
        assert_eq!(code, 2, "{args:?}: {err}");
        assert!(err.contains("shadow"), "{err}");
        assert_eq!(std::fs::read(&toml_path).unwrap(), saved, "{args:?}");
    }
    let (_, v, _) = run(&hub, &["search", "zanzibar"]);
    let hits: Vec<&str> = v["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap())
        .collect();
    assert_eq!(hits, ["pod://archway/law/policy.md"], "still indexed");

    // A hand-edited hub fails closed the same way.
    std::fs::write(
        &toml_path,
        format!("{}\n[pods.archway]\npath = {sq:?}\n", mounts::PRINCIPALS),
    )
    .unwrap();
    for cmd in [&["lint"][..], &["index"], &["pod", "list"]] {
        let (code, _, err) = run(&hub, cmd);
        assert_eq!(code, 2, "{cmd:?}: {err}");
        assert!(err.contains("shadow local pod directory archway"), "{err}");
    }

    // Pointing the mount at the local directory itself is not shadowing.
    std::fs::write(
        &toml_path,
        format!(
            "{}\n[pods.archway]\npath = \"archway\"\n",
            mounts::PRINCIPALS
        ),
    )
    .unwrap();
    let (code, _, err) = run(&hub, &["pod", "list"]);
    assert_eq!(code, 0, "{err}");
}
