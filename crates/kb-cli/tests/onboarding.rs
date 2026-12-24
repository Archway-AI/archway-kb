//! Day-0 onboarding: `init`, `init --hub`, `pod new`, `connect`, and
//! `default_vault` resolution. Every run gets a private user-config path so
//! nothing on the machine running the tests is read or written.

use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_archway-kb");

struct Env {
    _dir: tempfile::TempDir,
    base: PathBuf,
    config: PathBuf,
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    Env {
        config: base.join("user/archway-kb/config.toml"),
        base,
        _dir: dir,
    }
}

impl Env {
    fn cmd(&self, cwd: &Path, args: &[&str]) -> Command {
        let mut c = Command::new(BIN);
        c.current_dir(cwd)
            .env_remove("ARCHWAY_KB_VAULT")
            .env_remove("XDG_CONFIG_HOME")
            .env("ARCHWAY_KB_CONFIG", &self.config)
            .env("HOME", self.base.join("home"))
            .args(args);
        c
    }

    /// `(exit code, stdout JSON, stderr)` for `archway-kb --json <args>` run in `cwd`.
    fn run(&self, cwd: &Path, args: &[&str]) -> (i32, Value, String) {
        self.run_cmd(self.cmd(cwd, &[&["--json"], args].concat()))
    }

    fn run_cmd(&self, mut c: Command) -> (i32, Value, String) {
        let out = c.output().unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        (
            out.status.code().unwrap_or(-1),
            serde_json::from_str(stdout.trim()).unwrap_or(Value::Null),
            String::from_utf8_lossy(&out.stderr).to_string(),
        )
    }

    fn text(&self, cwd: &Path, args: &[&str]) -> (i32, String) {
        let out = self.cmd(cwd, args).output().unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).to_string(),
        )
    }

    fn ok(&self, cwd: &Path, args: &[&str]) -> Value {
        let (code, v, err) = self.run(cwd, args);
        assert_eq!(code, 0, "{args:?}: {err}");
        v
    }

    fn refused(&self, cwd: &Path, args: &[&str]) -> String {
        let (code, _, err) = self.run(cwd, args);
        assert_eq!(code, 2, "{args:?} should be refused: {err}");
        err
    }

    /// Slugs of `pod list` resolved with no `--vault`.
    fn slugs(&self, mut c: Command) -> Vec<String> {
        c.args(["--json", "pod", "list"]);
        let (code, v, err) = self.run_cmd(c);
        assert_eq!(code, 0, "{err}");
        v.as_array()
            .unwrap()
            .iter()
            .map(|r| r["slug"].as_str().unwrap().to_string())
            .collect()
    }
}

fn lint_clean(e: &Env, vault: &Path) {
    let v = e.ok(&e.base, &["--vault", vault.to_str().unwrap(), "lint"]);
    assert_eq!(v["errors"], 0, "{v}");
    assert_eq!(v["warnings"], 0, "{v}");
    assert!(v["files"].as_u64().unwrap() >= 1, "{v}");
}

fn read(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap()
}

fn uris(search: &Value) -> Vec<String> {
    search["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["uri"].as_str().unwrap().to_string())
        .collect()
}

#[cfg(unix)]
fn mode(p: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).unwrap().permissions().mode() & 0o777
}

#[test]
fn init_single_pod_lints_clean_is_searchable_and_never_overwrites() {
    let e = env();
    let v = e.ok(&e.base, &["init", "My KB", "--git"]);
    let root = e.base.join("My KB");
    assert_eq!(v["action"], "initialized");
    assert_eq!(v["mode"], "pod");
    assert_eq!(v["slug"], "my-kb");
    assert_eq!(v["title"], "My Kb");
    assert_eq!(v["vault"], root.to_str().unwrap());
    assert_eq!(v["starter_created"], true);
    assert_eq!(v["git_initialized"], true);
    assert_eq!(v["default_vault_set"], false);
    assert_eq!(v["index"]["indexed"], 1);
    assert!(root.join(".git").is_dir());
    for d in [
        "law/decisions",
        "law/patterns",
        "law/runbooks",
        "law/concepts",
        "evidence",
    ] {
        assert!(root.join(d).is_dir(), "{d}");
    }
    let manifest = read(&root.join("archway-kb.toml"));
    assert!(manifest.contains("pod = \"my-kb\""), "{manifest}");
    let org: String = v["org_id"].as_str().unwrap().into();
    assert!(manifest.contains(&format!("org_id = \"{org}\"")));
    assert_eq!(&org[14..15], "7", "UUIDv7 org_id: {org}");
    let starter = read(&root.join("law/decisions/0001-knowledge-base-charter.md"));
    for line in [
        "type: decision",
        "lifecycle: active",
        "lane: law",
        "authority: my-kb/core",
        "scope: company",
        "clearance: general",
    ] {
        assert!(starter.contains(line), "{line} in {starter}");
    }
    assert_eq!(read(&root.join(".gitignore")), ".archway-kb/\n");
    lint_clean(&e, &root);

    // Indexed by init itself: search needs no further step.
    let hits = e.ok(
        &e.base,
        &["--vault", root.to_str().unwrap(), "search", "charter"],
    );
    assert!(
        uris(&hits).contains(&"pod://my-kb/law/decisions/0001-knowledge-base-charter.md".into()),
        "{hits}"
    );

    // A second run refuses, and changes nothing.
    let before = read(&root.join("archway-kb.toml"));
    let err = e.refused(&e.base, &["init", "My KB"]);
    assert!(err.contains("already exists"), "{err}");
    assert_eq!(read(&root.join("archway-kb.toml")), before);
    // init never touches the user config unless asked.
    assert!(!e.config.exists());
}

#[test]
fn init_keeps_gitignore_lines_and_honours_flags() {
    let e = env();
    let root = e.base.join("notes");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join(".gitignore"), "target/\n*.log").unwrap();
    let v = e.ok(
        &e.base,
        &[
            "init",
            "notes",
            "--slug",
            "ops-notes",
            "--title",
            "Ops: notes",
            "--description",
            "Runbooks for the ops team",
            "--no-starter",
        ],
    );
    assert_eq!(v["slug"], "ops-notes");
    assert_eq!(v["starter_created"], false);
    assert_eq!(v["git_initialized"], false);
    assert!(!root.join(".git").exists());
    assert_eq!(
        read(&root.join(".gitignore")),
        "target/\n*.log\n.archway-kb/\n"
    );
    let pods = e.ok(&e.base, &["--vault", root.to_str().unwrap(), "pod", "list"]);
    assert_eq!(pods[0]["title"], "Ops: notes");
    assert_eq!(pods[0]["description"], "Runbooks for the ops team");

    e.refused(&e.base, &["init", "x", "--slug", "Not A Slug"]);
    e.refused(&e.base, &["init", "2024"]);
    assert!(!e.base.join("x").exists() && !e.base.join("2024").exists());

    // A personal slug gets personal scope and restricted clearance, still lint-clean.
    let p = e.base.join("personal-sam");
    e.ok(&e.base, &["init", "personal-sam"]);
    let starter = read(&p.join("law/decisions/0001-knowledge-base-charter.md"));
    assert!(starter.contains("scope: personal:local"), "{starter}");
    assert!(starter.contains("clearance: restricted"), "{starter}");
    lint_clean(&e, &p);
}

#[cfg(unix)]
#[test]
fn init_refuses_symlinks() {
    let e = env();
    let real = e.base.join("real");
    std::fs::create_dir_all(&real).unwrap();
    std::os::unix::fs::symlink(&real, e.base.join("link")).unwrap();
    let err = e.refused(&e.base, &["init", "link"]);
    assert!(err.contains("symlink"), "{err}");
    std::os::unix::fs::symlink(real.join("elsewhere"), real.join(".gitignore")).unwrap();
    e.refused(&e.base, &["init", "real"]);
    assert!(!real.join("archway-kb.toml").exists());
}

#[test]
fn init_hub_refuses_slug_and_takes_new_pods() {
    let e = env();
    let err = e.refused(&e.base, &["init", "hub", "--hub", "--slug", "x"]);
    assert!(err.contains("--slug"), "{err}");
    assert!(!e.base.join("hub").exists());

    let v = e.ok(&e.base, &["init", "hub", "--hub", "--git"]);
    let hub = e.base.join("hub");
    assert_eq!(v["mode"], "hub");
    assert_eq!(v["slug"], Value::Null);
    assert_eq!(v["index"], Value::Null);
    assert!(hub.join(".git").is_dir());
    let manifest = read(&hub.join("archway-kb.toml"));
    for line in [
        "default_principal = \"local\"",
        "[[principals]]",
        "name = \"local\"",
        "pods = [\"*\"]",
        "scopes = [\"company\"]",
        "clearance = \"general\"",
        "can_decide = true",
        "can_debug = true",
    ] {
        assert!(manifest.contains(line), "{line} in {manifest}");
    }
    assert!(!manifest.contains("pod ="), "{manifest}");
    assert_eq!(read(&hub.join(".gitignore")), ".archway-kb/\n");

    let h = hub.to_str().unwrap();
    let tn = e.base.join("team-notes");
    let v = e.ok(
        &e.base,
        &[
            "--vault",
            h,
            "pod",
            "new",
            "team-notes",
            tn.to_str().unwrap(),
            "--attach",
            "--group",
            "Teams",
        ],
    );
    assert_eq!(v["attached"]["slug"], "team-notes");
    assert_eq!(v["attached"]["pods"][0]["kind"], "shared");
    assert_eq!(v["attached"]["pods"][0]["group"], "Teams");
    assert_eq!(v["attached"]["index"]["indexed"], 1);
    assert_eq!(v["attached"]["index"]["pods"]["team-notes"]["scanned"], 1);
    lint_clean(&e, &hub);
    let hits = e.ok(&e.base, &["--vault", h, "search", "charter"]);
    assert!(
        uris(&hits).contains(&"pod://team-notes/law/charter.md".into()),
        "{hits}"
    );
}

#[test]
fn default_vault_resolution_order() {
    let e = env();
    let v = e.ok(&e.base, &["init", "main-kb", "--set-default"]);
    let main = e.base.join("main-kb");
    assert_eq!(v["default_vault_set"], true);
    assert_eq!(v["config_path"], e.config.to_str().unwrap());
    assert_eq!(
        read(&e.config),
        format!("default_vault = {:?}\n", main.to_str().unwrap())
    );
    e.ok(&e.base, &["init", "env-kb"]);
    e.ok(&e.base, &["init", "cwd-kb"]);
    e.ok(&e.base, &["init", "flag-kb"]);
    let empty = e.base.join("empty");
    std::fs::create_dir_all(&empty).unwrap();

    // 4. default_vault from the user config.
    assert_eq!(e.slugs(e.cmd(&empty, &[])), ["main-kb"]);
    // 3. ./archway-kb.toml beats the user default.
    assert_eq!(e.slugs(e.cmd(&e.base.join("cwd-kb"), &[])), ["cwd-kb"]);
    // 2. ARCHWAY_KB_VAULT beats the cwd.
    let mut c = e.cmd(&e.base.join("cwd-kb"), &[]);
    c.env("ARCHWAY_KB_VAULT", e.base.join("env-kb"));
    assert_eq!(e.slugs(c), ["env-kb"]);
    // An empty ARCHWAY_KB_VAULT is ignored.
    let mut c = e.cmd(&empty, &[]);
    c.env("ARCHWAY_KB_VAULT", "");
    assert_eq!(e.slugs(c), ["main-kb"]);
    // 1. --vault beats everything.
    let mut c = e.cmd(&e.base.join("cwd-kb"), &["--vault", "../flag-kb"]);
    c.env("ARCHWAY_KB_VAULT", e.base.join("env-kb"));
    assert_eq!(e.slugs(c), ["flag-kb"]);

    // `~/` expands from $HOME.
    let home = e.base.join("home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::rename(e.base.join("env-kb"), home.join("env-kb")).unwrap();
    std::fs::write(&e.config, "default_vault = \"~/env-kb\"\n").unwrap();
    assert_eq!(e.slugs(e.cmd(&empty, &[])), ["env-kb"]);

    // A default that is not a directory, or a broken config, fails closed.
    std::fs::write(&e.config, "default_vault = \"/nonexistent/kb\"\n").unwrap();
    let (code, _, err) = e.run_cmd(e.cmd(&empty, &["pod", "list"]));
    assert_eq!(code, 2, "{err}");
    std::fs::write(&e.config, "default_vault = 3\n").unwrap();
    let (code, _, _) = e.run_cmd(e.cmd(&empty, &["pod", "list"]));
    assert_eq!(code, 2);
}

#[cfg(unix)]
#[test]
fn symlinked_user_config_is_refused() {
    let e = env();
    e.ok(&e.base, &["init", "kb"]);
    let real = e.base.join("real.toml");
    std::fs::write(
        &real,
        format!(
            "default_vault = {:?}\n",
            e.base.join("kb").to_str().unwrap()
        ),
    )
    .unwrap();
    std::fs::create_dir_all(e.config.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&real, &e.config).unwrap();
    let empty = e.base.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    let (code, _, err) = e.run_cmd(e.cmd(&empty, &["pod", "list"]));
    assert_eq!(code, 2, "{err}");
    assert!(err.contains("symlink"), "{err}");
    let err = e.refused(&e.base, &["init", "other", "--set-default"]);
    assert!(err.contains("symlink"), "{err}");
    assert_eq!(
        read(&real),
        format!(
            "default_vault = {:?}\n",
            e.base.join("kb").to_str().unwrap()
        )
    );
}

#[test]
fn pod_new_standalone_and_personal() {
    let e = env();
    let std_pod = e.base.join("acme");
    let v = e.ok(
        &e.base,
        &["pod", "new", "acme", std_pod.to_str().unwrap(), "--git"],
    );
    assert_eq!(v["action"], "created");
    assert_eq!(v["slug"], "acme");
    assert_eq!(v["title"], "Acme");
    assert_eq!(v["starter"], "law/charter.md");
    assert_eq!(v["git_initialized"], true);
    assert_eq!(v["attached"], Value::Null);
    assert!(std_pod.join("law").is_dir() && std_pod.join("evidence").is_dir());
    let charter = read(&std_pod.join("law/charter.md"));
    assert!(charter.contains("authority: acme/core"), "{charter}");
    assert!(charter.contains("scope: company"), "{charter}");
    lint_clean(&e, &std_pod);

    let me = e.base.join("me");
    let v = e.ok(
        &e.base,
        &[
            "pod",
            "new",
            "journal",
            me.to_str().unwrap(),
            "--personal",
            "--owner",
            "sam",
        ],
    );
    assert_eq!(v["kind"], "personal");
    let charter = read(&me.join("law/charter.md"));
    for line in [
        "scope: personal:sam",
        "clearance: restricted",
        "authority: journal/self",
    ] {
        assert!(charter.contains(line), "{line} in {charter}");
    }
    assert!(read(&me.join("archway-kb.toml")).contains("kind = \"personal\""));
    lint_clean(&e, &me);
    #[cfg(unix)]
    {
        for d in ["", "law", "evidence"] {
            assert_eq!(mode(&me.join(d)), 0o700, "{d}/");
        }
        assert_eq!(mode(&me.join("archway-kb.toml")), 0o600);
        assert_eq!(mode(&me.join("law/charter.md")), 0o600);
    }

    // Refusals, before anything is written.
    let p = e.base.join("nope");
    let ps = p.to_str().unwrap();
    for args in [
        &["pod", "new", "Bad", ps][..],
        &["pod", "new", "nope", ps, "--personal", "--kind", "primary"],
        &[
            "pod",
            "new",
            "nope",
            ps,
            "--personal",
            "--kind",
            "shared",
            "--attach",
        ],
        &[
            "pod",
            "new",
            "personal-x",
            ps,
            "--kind",
            "primary",
            "--attach",
        ],
        &["pod", "new", "nope", ps, "--group", "G"],
        &["pod", "new", "nope", ps, "--read-only"],
        &["pod", "new", "nope", ps, "--as", "other"],
        &["pod", "new", "nope", ps, "--owner", "sam"],
        &["pod", "new", "nope", ps, "--personal", "--owner", "Not Ok"],
        &["pod", "new", "acme", std_pod.to_str().unwrap()],
    ] {
        e.refused(&e.base, args);
    }
    assert!(!p.exists());
}

#[test]
fn personal_pod_attached_to_a_hub_stays_out_of_the_star_lens() {
    let e = env();
    e.ok(&e.base, &["init", "hub", "--hub"]);
    let hub = e.base.join("hub");
    let h = hub.to_str().unwrap();
    let team = e.base.join("team");
    e.ok(
        &e.base,
        &[
            "--vault",
            h,
            "pod",
            "new",
            "team",
            team.to_str().unwrap(),
            "--attach",
        ],
    );
    let me = e.base.join("me");
    let v = e.ok(
        &e.base,
        &[
            "--vault",
            h,
            "pod",
            "new",
            "journal",
            me.to_str().unwrap(),
            "--personal",
            "--attach",
            "--as",
            "sam-journal",
        ],
    );
    assert_eq!(v["attached"]["slug"], "sam-journal");
    let rows = v["attached"]["pods"].as_array().unwrap();
    let row = rows.iter().find(|r| r["slug"] == "sam-journal").unwrap();
    assert_eq!(row["kind"], "personal", "--personal defaults the hub kind");
    let manifest = read(&hub.join("archway-kb.toml"));
    assert!(manifest.contains("[pods.sam-journal]"), "{manifest}");
    lint_clean(&e, &hub);

    let hits = uris(&e.ok(
        &e.base,
        &["--vault", h, "search", "charter", "--limit", "50"],
    ));
    assert!(
        hits.iter().any(|u| u.starts_with("pod://team/")),
        "{hits:?}"
    );
    assert!(
        !hits.iter().any(|u| u.starts_with("pod://sam-journal/")),
        "the local principal's * lens must not include a personal pod: {hits:?}"
    );

    // Duplicate mounts and single-pod hubs are refused before the pod is created.
    let again = e.base.join("again");
    e.refused(
        &e.base,
        &[
            "--vault",
            h,
            "pod",
            "new",
            "team",
            again.to_str().unwrap(),
            "--attach",
        ],
    );
    e.ok(&e.base, &["init", "single"]);
    let err = e.refused(
        &e.base,
        &[
            "--vault",
            e.base.join("single").to_str().unwrap(),
            "pod",
            "new",
            "extra",
            again.to_str().unwrap(),
            "--attach",
        ],
    );
    assert!(err.contains("single-pod"), "{err}");
    let bare = e.base.join("bare");
    std::fs::create_dir_all(&bare).unwrap();
    e.refused(
        &e.base,
        &[
            "--vault",
            bare.to_str().unwrap(),
            "pod",
            "new",
            "extra",
            again.to_str().unwrap(),
            "--attach",
        ],
    );
    assert!(!again.exists());
    assert!(!bare.join("archway-kb.toml").exists());
}

#[test]
fn connect_prints_and_merges_mcp_config() {
    let e = env();
    e.ok(&e.base, &["init", "kb"]);
    let kb = e.base.join("kb");
    let k = kb.to_str().unwrap();
    let bin = std::fs::canonicalize(BIN).unwrap();
    let bin = bin.to_str().unwrap();
    let server = json!({ "command": bin, "args": ["mcp", "--vault", k] });

    for target in ["claude", "cursor", "generic"] {
        let v = e.ok(&e.base, &["--vault", k, "connect", target]);
        assert_eq!(v["target"], target);
        assert_eq!(v["name"], "archway-kb");
        assert_eq!(v["binary"], bin);
        assert_eq!(v["vault"], k);
        assert_eq!(v["written_path"], Value::Null);
        assert_eq!(
            v["mcp_config"],
            json!({ "mcpServers": { "archway-kb": server } })
        );
        let snippet = v["agents_snippet"].as_str().unwrap();
        assert_eq!(snippet.lines().count(), 8, "{snippet}");
        for tool in ["kb_search", "kb_read", "kb_context", "kb_propose_update"] {
            assert!(snippet.contains(tool), "{tool}");
        }
    }
    let v = e.ok(
        &e.base,
        &["--vault", k, "connect", "codex", "--name", "kb.main"],
    );
    assert_eq!(
        v["mcp_config"].as_str().unwrap(),
        format!(
            "[mcp_servers.\"kb.main\"]\ncommand = {bin:?}\nargs = [\"mcp\", \"--vault\", {k:?}]\n"
        )
    );
    // Human output: the config followed by the snippet.
    let (code, text) = e.text(&kb, &["connect", "codex"]);
    assert_eq!(code, 0);
    assert!(text.contains("[mcp_servers.archway-kb]\n"), "{text}");
    assert!(text.contains("kb_propose_update"), "{text}");

    // --write merges into an existing config without losing anything.
    let proj = e.base.join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    let existing = json!({
        "mcpServers": { "other": { "command": "other-mcp", "args": [] } },
        "theme": "dark"
    });
    std::fs::write(proj.join(".mcp.json"), existing.to_string()).unwrap();
    let v = e.ok(&proj, &["--vault", k, "connect", "claude", "--write"]);
    assert_eq!(v["written_path"], ".mcp.json");
    let merged: Value = serde_json::from_str(&read(&proj.join(".mcp.json"))).unwrap();
    assert_eq!(merged["theme"], "dark");
    assert_eq!(
        merged["mcpServers"]["other"],
        existing["mcpServers"]["other"]
    );
    assert_eq!(merged["mcpServers"]["archway-kb"], server);
    // Re-running is idempotent.
    e.ok(&proj, &["--vault", k, "connect", "claude", "--write"]);
    assert_eq!(
        serde_json::from_str::<Value>(&read(&proj.join(".mcp.json"))).unwrap(),
        merged
    );
    // cursor's default creates .cursor/.
    e.ok(&proj, &["--vault", k, "connect", "cursor", "--write"]);
    let cursor: Value = serde_json::from_str(&read(&proj.join(".cursor/mcp.json"))).unwrap();
    assert_eq!(cursor, json!({ "mcpServers": { "archway-kb": server } }));
    // generic needs --out, and honours it.
    e.refused(&proj, &["--vault", k, "connect", "generic", "--write"]);
    let out = proj.join("nested/dir/mcp.json");
    let v = e.ok(
        &proj,
        &[
            "--vault",
            k,
            "connect",
            "generic",
            "--write",
            "--out",
            out.to_str().unwrap(),
            "--name",
            "kb_2",
        ],
    );
    assert_eq!(v["written_path"], out.to_str().unwrap());
    let g: Value = serde_json::from_str(&read(&out)).unwrap();
    assert_eq!(g["mcpServers"]["kb_2"], server);

    // The vault resolves like every other command: here, from the cwd.
    let v = e.ok(&kb, &["connect", "claude"]);
    assert_eq!(v["vault"], k);
}

#[test]
fn connect_refusals() {
    let e = env();
    e.ok(&e.base, &["init", "kb"]);
    let k = e.base.join("kb");
    let k = k.to_str().unwrap();
    let proj = e.base.join("proj");
    std::fs::create_dir_all(&proj).unwrap();

    let err = e.refused(&proj, &["--vault", k, "connect", "codex", "--write"]);
    assert!(err.contains("never writes"), "{err}");
    e.refused(
        &proj,
        &["--vault", k, "connect", "claude", "--name", "bad name"],
    );
    e.refused(
        &proj,
        &["--vault", k, "connect", "claude", "--name", &"x".repeat(65)],
    );
    e.refused(
        &proj,
        &["--vault", k, "connect", "claude", "--out", "x.json"],
    );
    let err = e.refused(&proj, &["connect", "claude"]);
    assert!(err.contains("archway-kb init"), "{err}");
    let err = e.refused(
        &proj,
        &[
            "--vault",
            proj.to_str().unwrap(),
            "connect",
            "claude",
            "--write",
        ],
    );
    assert!(err.contains("archway-kb init"), "{err}");
    assert!(!proj.join(".mcp.json").exists());

    for bad in ["{not json", "[1, 2]", "{\"mcpServers\": []}", ""] {
        std::fs::write(proj.join(".mcp.json"), bad).unwrap();
        e.refused(&proj, &["--vault", k, "connect", "claude", "--write"]);
        assert_eq!(read(&proj.join(".mcp.json")), bad);
    }
    #[cfg(unix)]
    {
        let real = proj.join("real.json");
        std::fs::write(&real, "{}").unwrap();
        std::os::unix::fs::symlink(&real, proj.join("link.json")).unwrap();
        let err = e.refused(
            &proj,
            &[
                "--vault",
                k,
                "connect",
                "generic",
                "--write",
                "--out",
                "link.json",
            ],
        );
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(read(&real), "{}");
    }
}
