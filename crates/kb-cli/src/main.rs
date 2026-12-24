#![forbid(unsafe_code)]
//! `archway-kb`: init, lint, index, search, read, context, hydrate, rename, pod, connect, serve, mcp.
//! Exit codes: 0 ok, 1 findings (lint errors, not found), 2 usage, 3 runtime error.

use clap::{Parser, Subcommand};
use kb_core::config::{CONFIG_FILE, Config};
use kb_core::embed::Embedder;
use kb_core::model::{Intent, PodKind};
use kb_server::App;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::*;
use kb_store_sqlite::embed_http::HttpEmbedder;
use kb_store_sqlite::ingest::{IndexMode, state_path};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Mutex;
use std::time::Instant;

#[derive(Parser)]
#[command(
    name = "archway-kb",
    version,
    about = "archway.kb.v1 knowledge engine: lint, index, search and serve Markdown pods"
)]
struct Cli {
    /// Machine-readable JSON on stdout.
    #[arg(long, global = true)]
    json: bool,
    /// Vault root (holds pod directories, or one pod when archway-kb.toml sets `pod`).
    /// Defaults to $ARCHWAY_KB_VAULT, then `.` when ./archway-kb.toml exists, then
    /// `default_vault` in the user config, then `.`.
    #[arg(long, global = true)]
    vault: Option<PathBuf>,
    /// Index file. Defaults to <vault>/.archway-kb/kb.db.
    #[arg(long, global = true)]
    db: Option<PathBuf>,
    /// Principal from archway-kb.toml. Defaults to `default_principal`, else the local lens.
    #[arg(long, global = true)]
    principal: Option<String>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Create a new pod (default) or thin hub (--hub) at PATH, ready to search.
    Init(InitArgs),
    /// Validate every document: schema, links, supersession, secrets, pod boundaries.
    Lint,
    /// Index the vault. Incremental from git by default.
    Index {
        /// Rebuild from every file instead of the git diff.
        #[arg(long)]
        full: bool,
        /// Index only these files (vault-relative).
        paths: Vec<String>,
    },
    /// Hybrid search (BM25 + optional dense, RRF k=60).
    Search {
        query: String,
        #[arg(long, default_value = "both")]
        intent: String,
        #[arg(long, default_value_t = 10)]
        limit: u32,
        #[arg(long = "pod")]
        pods: Vec<String>,
        #[arg(long = "type")]
        types: Vec<String>,
        #[arg(long)]
        as_of: Option<String>,
    },
    /// Read a document by id or pod:// URI.
    Read {
        reference: String,
        #[arg(long)]
        anchor: Option<String>,
    },
    /// Assemble governing law and evidence for a task (kb_context JSON).
    Context(ContextArgs),
    /// Write a session context pack as Markdown.
    Hydrate {
        #[command(flatten)]
        args: ContextArgs,
        /// Output file. Defaults to stdout.
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
    /// Rename a document and rewrite every reference to it.
    Rename {
        from: String,
        to: String,
        #[arg(long)]
        dry_run: bool,
    },
    /// HTTP JSON + SSE API.
    Serve {
        #[arg(long, default_value = "127.0.0.1:7317")]
        addr: String,
        /// Re-index incrementally every N seconds and push SSE events.
        #[arg(long)]
        watch: Option<u64>,
    },
    /// stdio MCP server with kb_search, kb_read, kb_context, kb_propose_update.
    Mcp,
    /// Create, attach, list or detach pods.
    #[command(subcommand)]
    Pod(PodCmd),
    /// Print (or write) the stdio MCP config that points an agent at this vault.
    Connect(ConnectArgs),
}

#[derive(clap::Args)]
struct InitArgs {
    /// Directory to initialize. Created if missing.
    #[arg(default_value = ".")]
    path: PathBuf,
    /// Pod slug. Defaults to the directory name in kebab-case.
    #[arg(long)]
    slug: Option<String>,
    /// Defaults to the title-cased slug.
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    description: Option<String>,
    /// A thin hub that attaches pods, instead of a pod.
    #[arg(long)]
    hub: bool,
    /// Skip the starter charter document.
    #[arg(long)]
    no_starter: bool,
    /// `git init -b main` when PATH is not already a repository.
    #[arg(long)]
    git: bool,
    /// Record PATH as `default_vault` in the user config.
    #[arg(long)]
    set_default: bool,
}

#[derive(clap::Args)]
struct PodNewArgs {
    slug: String,
    /// Directory for the new pod. Created if missing.
    path: PathBuf,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    description: Option<String>,
    /// Personal pod: personal scope, restricted clearance, owner-only permissions.
    #[arg(long)]
    personal: bool,
    /// Owner in the `personal:<owner>` scope. Defaults to `local`.
    #[arg(long)]
    owner: Option<String>,
    #[arg(long)]
    no_starter: bool,
    #[arg(long)]
    git: bool,
    /// Attach the new pod to the hub vault (--vault, else the resolved default).
    #[arg(long)]
    attach: bool,
    /// Slug to mount the pod as in the hub. Needs --attach.
    #[arg(long = "as", value_name = "HUB_SLUG")]
    as_slug: Option<String>,
    /// Display grouping in the hub. Needs --attach.
    #[arg(long)]
    group: Option<String>,
    /// Kind in the hub. Needs --attach; personal pods are always personal.
    #[arg(long, value_parser = parse_kind)]
    kind: Option<PodKind>,
    /// Mount read-only in the hub. Needs --attach.
    #[arg(long)]
    read_only: bool,
}

#[derive(clap::ValueEnum, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ConnectTarget {
    Claude,
    Codex,
    Cursor,
    Generic,
}

#[derive(clap::Args)]
struct ConnectArgs {
    target: ConnectTarget,
    /// MCP server name.
    #[arg(long, default_value = "archway-kb")]
    name: String,
    /// Merge the server into a JSON MCP config file (not for codex).
    #[arg(long)]
    write: bool,
    /// File for --write. Defaults to ./.mcp.json (claude) or ./.cursor/mcp.json (cursor).
    #[arg(long)]
    out: Option<PathBuf>,
}

fn parse_kind(s: &str) -> Result<PodKind, String> {
    PodKind::parse(s).ok_or_else(|| format!("{s:?} is not primary, shared or personal"))
}

#[derive(Subcommand)]
enum PodCmd {
    /// Scaffold a standalone pod at <PATH>, optionally attaching it to the hub.
    New(PodNewArgs),
    /// Mount an archway.kb.v1 directory or repository: `attach <path>` takes the
    /// slug from the pod's own archway-kb.toml (`pod = "..."`); `attach <slug> <path>`
    /// names it. Title and description keep following the pod's manifest unless
    /// overridden here; group and kind are only ever set by the hub.
    Attach {
        /// `<path>`, or `<slug> <path>`. <path> is the directory holding the pod,
        /// or the repository it lives in (see --subdir).
        #[arg(required = true, num_args = 1..=2, value_names = ["SLUG_OR_PATH", "PATH"])]
        args: Vec<String>,
        /// Slug to mount the pod as, instead of the manifest's `pod`.
        #[arg(long = "as", value_name = "SLUG")]
        slug: Option<String>,
        /// Clean relative path inside <path> that holds law/ and evidence/.
        #[arg(long)]
        subdir: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// Display grouping in this hub, such as `Clients`.
        #[arg(long)]
        group: Option<String>,
        /// primary, shared or personal. Defaults to shared (personal for personal-*).
        #[arg(long, value_parser = parse_kind)]
        kind: Option<PodKind>,
        /// Refuse proposals and renames that would write into this pod.
        #[arg(long)]
        read_only: bool,
    },
    /// Every pod mount, local or attached.
    List,
    /// Remove an attached pod from archway-kb.toml and prune it from the index.
    Detach { slug: String },
}

#[derive(clap::Args)]
struct ContextArgs {
    task: String,
    #[arg(long, default_value = "law")]
    intent: String,
    #[arg(long, default_value_t = 4000)]
    budget: u32,
    #[arg(long = "contract")]
    contracts: Vec<String>,
    #[arg(long = "symbol")]
    symbols: Vec<String>,
    #[arg(long)]
    as_of: Option<String>,
}

enum Fail {
    Findings(String),
    Usage(String),
    Runtime(String),
}

impl From<KbError> for Fail {
    fn from(e: KbError) -> Self {
        match e {
            KbError::NotFound => Fail::Findings("not found".into()),
            KbError::BadRequest(m) | KbError::ReadOnly(m) => Fail::Usage(m),
            other => Fail::Runtime(other.message()),
        }
    }
}

impl From<String> for Fail {
    fn from(e: String) -> Self {
        Fail::Runtime(e)
    }
}

fn emit<T: Serialize>(json: bool, v: &T, human: impl FnOnce(&T) -> String) {
    if json {
        println!("{}", serde_json::to_string(v).unwrap());
    } else {
        print!("{}", human(v));
    }
}

fn intent(s: &str) -> Result<Intent, Fail> {
    Intent::parse(s)
        .ok_or_else(|| Fail::Usage(format!("intent must be law, evidence or both, not {s:?}")))
}

fn embedder(c: &Config) -> Result<Option<Box<dyn Embedder>>, Fail> {
    match c.embedder.kind.as_deref().unwrap_or("none") {
        "none" => Ok(None),
        "http" => Ok(Some(Box::new(HttpEmbedder {
            url: c.embedder.url.clone().ok_or_else(|| {
                Fail::Usage("embedder.url is required for kind = \"http\"".into())
            })?,
            model: c
                .embedder
                .model
                .clone()
                .unwrap_or_else(|| "voyage-4-nano".into()),
            dim: c.embedder.dim.unwrap_or(kb_core::embed::DENSE_DIM),
        }))),
        k => Err(Fail::Usage(format!("unknown embedder kind {k:?}"))),
    }
}

struct Ctx {
    root: PathBuf,
    db: PathBuf,
    config: Config,
}

impl Ctx {
    fn store(&self, emb: Option<&dyn Embedder>) -> Result<Store, Fail> {
        let fresh = !self.db.exists();
        let mut store = Store::open(&self.db, &self.config.org_id())?;
        if fresh {
            store.index(
                &self.root,
                &self.config,
                IndexMode::Full,
                emb,
                Some(&state_path(&self.db)),
            )?;
        }
        Ok(store)
    }
}

const DISPATCHED: &str = "internal: command dispatched before the vault was opened";

fn default_db(root: &Path, db: Option<PathBuf>) -> PathBuf {
    db.unwrap_or_else(|| root.join(".archway-kb/kb.db"))
}

/// The resolved vault, its config and its index path.
fn open_ctx(vault: Option<PathBuf>, db: Option<PathBuf>) -> Result<Ctx, Fail> {
    let root = kb_core::user_config::resolve_vault(vault).map_err(Fail::Usage)?;
    let config = Config::load(&root).map_err(Fail::Usage)?;
    let db = default_db(&root, db);
    Ok(Ctx { root, db, config })
}

fn run(cli: Cli) -> Result<(), Fail> {
    let json = cli.json;
    // These create vaults or only read one's location; they never need its index.
    let cli = match cli.cmd {
        Cmd::Init(a) => return init(json, cli.db, a),
        Cmd::Connect(a) => return connect(json, cli.vault, a),
        Cmd::Pod(PodCmd::New(a)) => return pod_new(json, cli.vault, cli.db, a),
        cmd => Cli { cmd, ..cli },
    };
    let Ctx { root, db, config } = open_ctx(cli.vault.clone(), cli.db.clone())?;
    // Commands that read vault files need every mount; search/read/context use the index.
    if matches!(
        cli.cmd,
        Cmd::Lint | Cmd::Index { .. } | Cmd::Rename { .. } | Cmd::Serve { .. } | Cmd::Mcp
    ) {
        config.validate(&root).map_err(Fail::Usage)?;
    }
    let cx = Ctx { root, db, config };
    let who = || {
        cx.config
            .principal(cli.principal.as_deref())
            .map_err(Fail::Usage)
    };

    match cli.cmd {
        Cmd::Init(_) | Cmd::Connect(_) => return Err(Fail::Runtime(DISPATCHED.into())),
        Cmd::Lint => {
            let t = Instant::now();
            let vault = kb_core::vault::Vault::load_with(&cx.root, cx.config.clone())?;
            let (report, _) = kb_core::lint::lint(&vault);
            let ms = t.elapsed().as_secs_f64() * 1000.0;
            #[derive(Serialize)]
            struct Out<'a> {
                #[serde(flatten)]
                report: &'a kb_core::lint::LintReport,
                elapsed_ms: f64,
            }
            emit(
                json,
                &Out {
                    report: &report,
                    elapsed_ms: ms,
                },
                |o| {
                    let mut s: String = o
                        .report
                        .issues
                        .iter()
                        .map(|i| {
                            format!(
                                "{}:{}: {} {}: {}\n",
                                i.path,
                                i.line,
                                serde_json::to_value(i.severity)
                                    .unwrap()
                                    .as_str()
                                    .unwrap_or(""),
                                i.code,
                                i.message
                            )
                        })
                        .collect();
                    s.push_str(&format!(
                        "{} files, {} errors, {} warnings in {:.0} ms\n",
                        o.report.files, o.report.errors, o.report.warnings, o.elapsed_ms
                    ));
                    s
                },
            );
            if report.errors > 0 {
                return Err(Fail::Findings(String::new()));
            }
        }
        Cmd::Index { full, paths } => {
            let emb = embedder(&cx.config)?;
            let t = Instant::now();
            let mut store = Store::open(&cx.db, &cx.config.org_id())?;
            let mode = match (full, paths.is_empty()) {
                (true, _) => IndexMode::Full,
                (false, false) => IndexMode::Paths(paths),
                (false, true) => IndexMode::Incremental,
            };
            let r = store.index(
                &cx.root,
                &cx.config,
                mode,
                emb.as_deref(),
                Some(&state_path(&cx.db)),
            )?;
            #[derive(Serialize)]
            struct Out {
                #[serde(flatten)]
                r: kb_store_sqlite::ingest::IndexReport,
                elapsed_ms: f64,
            }
            emit(
                json,
                &Out {
                    r,
                    elapsed_ms: t.elapsed().as_secs_f64() * 1000.0,
                },
                |o| {
                    format!(
                        "{}: {} scanned, {} indexed, {} unchanged, {} removed, {} quarantined ({} already) in {:.1} ms\n",
                        o.r.mode,
                        o.r.scanned,
                        o.r.indexed,
                        o.r.unchanged,
                        o.r.removed,
                        o.r.quarantined,
                        o.r.skipped_quarantined,
                        o.elapsed_ms
                    )
                },
            );
        }
        Cmd::Search {
            query,
            intent: i,
            limit,
            pods,
            types,
            as_of,
        } => {
            let emb = embedder(&cx.config)?;
            let store = cx.store(emb.as_deref())?;
            let lens = store.lens(&who()?)?;
            let input = KbSearchInput {
                query,
                intent: intent(&i)?,
                as_of,
                pods: (!pods.is_empty()).then_some(pods),
                types: (!types.is_empty()).then_some(types),
                limit,
            }
            .validate()?;
            let out = store.search(&lens, &input, emb.as_deref())?;
            emit(json, &out, |o| {
                o.hits
                    .iter()
                    .enumerate()
                    .map(|(n, h)| {
                        format!(
                            "{}. {} — {} ({}#{}) [{} {}] {:.4}\n   {}\n",
                            n + 1,
                            h.title,
                            h.breadcrumb,
                            h.uri,
                            h.anchor,
                            h.lane,
                            h.lifecycle,
                            h.score,
                            h.snippet
                        )
                    })
                    .collect()
            });
        }
        Cmd::Read { reference, anchor } => {
            let store = cx.store(None)?;
            let lens = store.lens(&who()?)?;
            let out = store.read(
                &lens,
                KbReadInput {
                    doc_ref: reference,
                    as_of: None,
                    anchor,
                },
            )?;
            emit(json, &out, |o| {
                let mut s = format!(
                    "# {}\n{} · {} · {}\n\n",
                    o.document.title, o.uri, o.document.lifecycle, o.document.authority
                );
                for sec in &o.sections {
                    s.push_str(&format!(
                        "## {} {{#{}}}\n{}\n\n",
                        if sec.breadcrumb.is_empty() {
                            "(preamble)"
                        } else {
                            &sec.breadcrumb
                        },
                        sec.anchor,
                        sec.body
                    ));
                }
                s
            });
        }
        Cmd::Context(a) => {
            let out = context(&cx, &who()?, a)?;
            emit(json, &out, |o| {
                serde_json::to_string_pretty(o).unwrap() + "\n"
            });
        }
        Cmd::Hydrate { args, output } => {
            let out = context(&cx, &who()?, args)?;
            let mut md = format!(
                "<!-- archway.kb.v1 hydration {} as_of {} tokens {}/{} -->\n# Context pack\n\n",
                out.hydration_id, out.as_of, out.tokens_used, out.token_budget
            );
            for i in &out.items {
                md.push_str(&format!(
                    "{}\n\nSource: {} ({:?})\n\n---\n\n",
                    i.text, i.uri, i.why
                ));
            }
            match output {
                Some(p) => std::fs::write(&p, md).map_err(|e| Fail::Runtime(e.to_string()))?,
                None if json => println!("{}", serde_json::to_string(&out).unwrap()),
                None => print!("{md}"),
            }
        }
        Cmd::Rename { from, to, dry_run } => {
            let vault = kb_core::vault::Vault::load_with(&cx.root, cx.config.clone())?;
            let plan = kb_core::rename::plan(&vault, &from, &to)
                .map_err(|e| Fail::Usage(e.to_string()))?;
            if dry_run {
                #[derive(Serialize)]
                struct Out<'a> {
                    plan: &'a kb_core::rename::RenamePlan,
                    diff: String,
                }
                emit(
                    json,
                    &Out {
                        plan: &plan,
                        diff: kb_core::rename::unified_diff(&plan),
                    },
                    |o| {
                        if o.plan.noop {
                            "already renamed; nothing to do\n".into()
                        } else {
                            o.diff.clone()
                        }
                    },
                );
                return Ok(());
            }
            let report = kb_core::rename::apply(&vault, &plan)?;
            if cx.db.exists() && !report.noop {
                let mut store = Store::open(&cx.db, &cx.config.org_id())?;
                // A referring file is edited in place: rel == new_rel.
                let paths: Vec<String> = plan
                    .edits
                    .iter()
                    .flat_map(|e| [e.rel.clone(), e.new_rel.clone()])
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect();
                store.index(
                    &cx.root,
                    &cx.config,
                    IndexMode::Paths(paths),
                    embedder(&cx.config)?.as_deref(),
                    Some(&state_path(&cx.db)),
                )?;
            }
            emit(json, &report, |r| {
                if r.noop {
                    "already renamed; nothing to do\n".into()
                } else {
                    format!(
                        "{} -> {}: {} files, {} links rewritten (backup {})\n",
                        r.from,
                        r.to,
                        r.files_changed,
                        r.links_rewritten,
                        r.backup.as_deref().unwrap_or("-")
                    )
                }
            });
        }
        Cmd::Serve { addr, watch } => serve(cx, &addr, watch)?,
        Cmd::Pod(c) => pod(cx, json, c)?,
        Cmd::Mcp => {
            let emb = embedder(&cx.config)?;
            let store = cx.store(emb.as_deref())?;
            let who = who()?;
            let app = App {
                store: Mutex::new(store),
                config: cx.config,
                embedder: emb,
                root: cx.root,
                db: cx.db,
            };
            let stdin = std::io::stdin();
            kb_server::mcp::run_stdio(&app, &who, stdin.lock(), std::io::stdout().lock())
                .map_err(|e| Fail::Runtime(e.to_string()))?;
        }
    }
    Ok(())
}

#[derive(Serialize)]
struct PodRow {
    slug: String,
    kind: PodKind,
    title: String,
    description: String,
    group: Option<String>,
    root: String,
    external: bool,
    read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    document_count: Option<i64>,
}

fn pod_rows(cx: &Ctx) -> Result<Vec<PodRow>, Fail> {
    let mounts = cx.config.validate(&cx.root).map_err(Fail::Usage)?;
    let counts = if cx.db.exists() {
        let store = Store::open(&cx.db, &cx.config.org_id())?;
        Some(
            store
                .pod_document_counts()
                .map_err(|e| Fail::Runtime(e.to_string()))?,
        )
    } else {
        None
    };
    Ok(mounts
        .into_iter()
        .map(|m| PodRow {
            kind: m.kind,
            title: m.title,
            description: m.description,
            group: m.group,
            document_count: counts
                .as_ref()
                .map(|c| c.get(&m.slug).copied().unwrap_or(0)),
            root: m.root.display().to_string(),
            external: m.external,
            read_only: m.read_only,
            slug: m.slug,
        })
        .collect())
}

/// Validate `next`, write it, and bring an existing index in line with it.
fn save_and_reindex(
    cx: &mut Ctx,
    next: Config,
) -> Result<Option<kb_store_sqlite::ingest::IndexReport>, Fail> {
    next.validate(&cx.root).map_err(Fail::Usage)?;
    next.save(&cx.root).map_err(Fail::Runtime)?;
    cx.config = next;
    if !cx.db.exists() {
        return Ok(None);
    }
    let emb = embedder(&cx.config)?;
    let mut store = Store::open(&cx.db, &cx.config.org_id())?;
    Ok(Some(store.index(
        &cx.root,
        &cx.config,
        IndexMode::Incremental,
        emb.as_deref(),
        Some(&state_path(&cx.db)),
    )?))
}

struct Attach {
    path: PathBuf,
    /// Mount slug; defaults to the pod manifest's `pod`.
    named: Option<String>,
    subdir: Option<String>,
    title: Option<String>,
    description: Option<String>,
    group: Option<String>,
    kind: Option<PodKind>,
    read_only: bool,
}

/// The one validated attach pipeline behind `pod attach` and `pod new --attach`:
/// resolve the slug, refuse a duplicate, record only explicit overrides, then
/// validate (shadowing, overlap, metadata), save and re-index.
fn attach(
    cx: &mut Ctx,
    a: Attach,
) -> Result<(String, Option<kb_store_sqlite::ingest::IndexReport>), Fail> {
    if let Some(p) = &cx.config.pod {
        return Err(Fail::Usage(format!(
            "{} is a single-pod vault (pod = {p:?}); attach pods to a hub made with `archway-kb init --hub`",
            cx.root.display()
        )));
    }
    let path = a
        .path
        .canonicalize()
        .map_err(|e| Fail::Usage(format!("{}: {e}", a.path.display())))?;
    let root = match &a.subdir {
        Some(sub) => kb_core::config::resolve_subdir("--subdir", &path, sub),
        None => Ok(path.clone()),
    }
    .map_err(Fail::Usage)?;
    let manifest = kb_core::config::load_manifest(&root).map_err(Fail::Usage)?;
    let Some(slug) = a.named.or_else(|| manifest.and_then(|m| m.pod)) else {
        return Err(Fail::Usage(format!(
            "{} has no pod slug: pass --as <slug>, or set pod = \"...\" in its {CONFIG_FILE}",
            root.display(),
        )));
    };
    check_attachable(&cx.config, &slug)?;
    let mut next = cx.config.clone();
    let entry = next.pods.entry(slug.clone()).or_default();
    entry.path = Some(path.display().to_string());
    entry.subdir = a.subdir;
    entry.read_only = a.read_only;
    // Only explicit overrides land in the hub; the rest stays live from the pod.
    for (field, value) in [
        (&mut entry.title, a.title),
        (&mut entry.description, a.description),
        (&mut entry.group, a.group),
    ] {
        if value.is_some() {
            *field = value;
        }
    }
    if a.kind.is_some() {
        entry.kind = a.kind;
    }
    let index = save_and_reindex(cx, next)?;
    Ok((slug, index))
}

fn check_attachable(hub: &Config, slug: &str) -> Result<(), Fail> {
    if !kb_core::patterns::is_pod_slug(slug) {
        return Err(Fail::Usage(format!("{slug:?} is not a valid pod slug")));
    }
    if hub.pods.get(slug).is_some_and(|p| p.path.is_some()) {
        return Err(Fail::Usage(format!(
            "pod {slug} is already attached; detach it first"
        )));
    }
    Ok(())
}

fn pod(mut cx: Ctx, json: bool, cmd: PodCmd) -> Result<(), Fail> {
    #[derive(Serialize)]
    struct Changed {
        action: &'static str,
        slug: String,
        pods: Vec<PodRow>,
        index: Option<kb_store_sqlite::ingest::IndexReport>,
    }
    let human = |c: &Changed| {
        let indexed = c.index.as_ref().map_or(String::new(), |r| {
            format!("; index: {} indexed, {} removed\n", r.indexed, r.removed)
        });
        format!(
            "{} {}{}",
            c.action,
            c.slug,
            if indexed.is_empty() { "\n" } else { &indexed }
        )
    };
    match cmd {
        PodCmd::List => {
            let rows = pod_rows(&cx)?;
            emit(json, &rows, |rows| {
                let mut s = String::new();
                for r in rows {
                    let flags = [(r.external, "external"), (r.read_only, "read-only")]
                        .iter()
                        .filter(|(on, _)| *on)
                        .map(|(_, f)| *f)
                        .collect::<Vec<_>>()
                        .join(",");
                    let docs = r
                        .document_count
                        .map_or(String::new(), |n| format!(" {n} docs"));
                    let title = match &r.group {
                        Some(g) => format!("{g} · {}", r.title),
                        None => r.title.clone(),
                    };
                    s.push_str(&format!(
                        "{:<24} {:<9} {:<10}{} {} ({title})\n",
                        r.slug,
                        r.kind,
                        if flags.is_empty() { "local" } else { &flags },
                        docs,
                        r.root,
                    ));
                    if !r.description.is_empty() {
                        s.push_str(&format!("{:<24} {}\n", "", r.description));
                    }
                }
                s
            });
        }
        PodCmd::New(_) => return Err(Fail::Runtime(DISPATCHED.into())),
        PodCmd::Attach {
            args,
            slug,
            subdir,
            title,
            description,
            group,
            kind,
            read_only,
        } => {
            let (named, path) = match (args.as_slice(), slug) {
                ([path], slug) => (slug, PathBuf::from(path)),
                ([slug, path], None) => (Some(slug.clone()), PathBuf::from(path)),
                (_, Some(_)) => {
                    return Err(Fail::Usage(
                        "give the slug once: `pod attach <path> --as <slug>` or `pod attach <slug> <path>`".into(),
                    ));
                }
                _ => return Err(Fail::Usage("pod attach needs <path>".into())),
            };
            let (slug, index) = attach(
                &mut cx,
                Attach {
                    path,
                    named,
                    subdir,
                    title,
                    description,
                    group,
                    kind,
                    read_only,
                },
            )?;
            let out = Changed {
                action: "attached",
                slug,
                pods: pod_rows(&cx)?,
                index,
            };
            emit(json, &out, human);
        }
        PodCmd::Detach { slug } => {
            if !cx.config.pods.get(&slug).is_some_and(|p| p.path.is_some()) {
                return Err(Fail::Findings(format!(
                    "pod {slug} is not attached in {}",
                    kb_core::config::CONFIG_FILE
                )));
            }
            if cx.db.exists() {
                let store = Store::open(&cx.db, &cx.config.org_id())?;
                let open = store
                    .open_proposals_in(&slug)
                    .map_err(|e| Fail::Runtime(e.to_string()))?;
                if open > 0 {
                    return Err(Fail::Findings(format!(
                        "pod {slug} has {open} open proposal(s) targeting its documents; decide them before detaching"
                    )));
                }
            }
            let mut next = cx.config.clone();
            next.pods.remove(&slug);
            let index = save_and_reindex(&mut cx, next)?;
            let out = Changed {
                action: "detached",
                slug,
                pods: pod_rows(&cx)?,
                index,
            };
            emit(json, &out, human);
        }
    }
    Ok(())
}

/// `git init -q -b main` in `root` unless it already has `.git`.
fn git_init(root: &Path) -> Result<bool, Fail> {
    if std::fs::symlink_metadata(root.join(".git")).is_ok() {
        return Ok(false);
    }
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["init", "-q", "-b", "main"])
        .output()
        .map_err(|e| Fail::Runtime(format!("git init: {e}")))?;
    if !out.status.success() {
        return Err(Fail::Runtime(format!(
            "git init in {}: {}",
            root.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(true)
}

/// Full index of a freshly scaffolded vault, so search works immediately.
fn index_full(cx: &Ctx) -> Result<kb_store_sqlite::ingest::IndexReport, Fail> {
    cx.config.validate(&cx.root).map_err(Fail::Usage)?;
    let emb = embedder(&cx.config)?;
    let mut store = Store::open(&cx.db, &cx.config.org_id())?;
    Ok(store.index(
        &cx.root,
        &cx.config,
        IndexMode::Full,
        emb.as_deref(),
        Some(&state_path(&cx.db)),
    )?)
}

fn shown(p: &Path) -> String {
    p.display().to_string()
}

fn init(json: bool, db: Option<PathBuf>, a: InitArgs) -> Result<(), Fail> {
    #[derive(Serialize)]
    struct Out {
        action: &'static str,
        mode: &'static str,
        vault: String,
        slug: Option<String>,
        org_id: String,
        title: Option<String>,
        kind: Option<PodKind>,
        starter_created: bool,
        starter: Option<String>,
        gitignore_updated: bool,
        git_initialized: bool,
        default_vault_set: bool,
        config_path: Option<String>,
        index: Option<kb_store_sqlite::ingest::IndexReport>,
    }
    if a.hub && a.slug.is_some() {
        return Err(Fail::Usage(
            "--slug names a pod; a hub has none (attach pods with `pod new --attach` or `pod attach`)"
                .into(),
        ));
    }
    let mut out = if a.hub {
        let h = kb_core::scaffold::scaffold_hub(&a.path, a.title, a.description)
            .map_err(Fail::Usage)?;
        Out {
            action: "initialized",
            mode: "hub",
            vault: shown(&h.root),
            slug: None,
            org_id: h.org_id,
            title: None,
            kind: None,
            starter_created: false,
            starter: None,
            gitignore_updated: h.gitignore_updated,
            git_initialized: a.git && git_init(&h.root)?,
            default_vault_set: false,
            config_path: None,
            index: None,
        }
    } else {
        let slug = match a.slug {
            Some(s) => s,
            None => kb_core::scaffold::derive_slug(&a.path).map_err(Fail::Usage)?,
        };
        let personal = kb_core::pod_uri::infer_pod_kind(&slug) == PodKind::Personal;
        let s = kb_core::scaffold::scaffold_pod(
            &a.path,
            &kb_core::scaffold::PodSpec {
                slug,
                title: a.title,
                description: a.description,
                personal_owner: personal.then(|| "local".to_string()),
                starter: !a.no_starter,
                layout: kb_core::scaffold::Layout::Init,
            },
        )
        .map_err(Fail::Usage)?;
        let git_initialized = a.git && git_init(&s.root)?;
        let cx = Ctx {
            config: Config::load(&s.root).map_err(Fail::Usage)?,
            db: default_db(&s.root, db),
            root: s.root.clone(),
        };
        let index = index_full(&cx)?;
        Out {
            action: "initialized",
            mode: "pod",
            vault: shown(&s.root),
            slug: Some(s.slug),
            org_id: s.org_id,
            title: Some(s.title),
            kind: Some(s.kind),
            starter_created: s.starter.is_some(),
            starter: s.starter,
            gitignore_updated: s.gitignore_updated,
            git_initialized,
            default_vault_set: false,
            config_path: None,
            index: Some(index),
        }
    };
    if a.set_default {
        let p =
            kb_core::user_config::save_default_vault(Path::new(&out.vault)).map_err(Fail::Usage)?;
        out.default_vault_set = true;
        out.config_path = Some(shown(&p));
    }
    emit(json, &out, |o| {
        let mut s = match &o.slug {
            Some(slug) => format!("initialized pod {slug} at {}\n", o.vault),
            None => format!("initialized hub at {}\n", o.vault),
        };
        if let Some(st) = &o.starter {
            s.push_str(&format!("  starter: {st}\n"));
        }
        if let Some(r) = &o.index {
            s.push_str(&format!("  index: {} indexed\n", r.indexed));
        }
        if o.git_initialized {
            s.push_str("  git: initialized (branch main)\n");
        }
        if let Some(p) = &o.config_path {
            s.push_str(&format!("  default vault recorded in {p}\n"));
        }
        let v = if o.default_vault_set {
            String::new()
        } else {
            format!(" --vault {}", o.vault)
        };
        if o.slug.is_some() {
            s.push_str(&format!(
                "next: archway-kb{v} search charter\n      archway-kb{v} connect claude\n"
            ));
        } else {
            s.push_str(&format!(
                "next: archway-kb{v} pod new <slug> <path> --attach\n      archway-kb{v} pod attach <path>\n"
            ));
        }
        s
    });
    Ok(())
}

fn pod_new(
    json: bool,
    vault: Option<PathBuf>,
    db: Option<PathBuf>,
    a: PodNewArgs,
) -> Result<(), Fail> {
    #[derive(Serialize)]
    struct Attached {
        hub: String,
        slug: String,
        pods: Vec<PodRow>,
        index: Option<kb_store_sqlite::ingest::IndexReport>,
    }
    #[derive(Serialize)]
    struct Out {
        action: &'static str,
        slug: String,
        path: String,
        org_id: String,
        title: String,
        kind: PodKind,
        starter_created: bool,
        starter: Option<String>,
        gitignore_updated: bool,
        git_initialized: bool,
        attached: Option<Attached>,
    }
    if !kb_core::patterns::is_pod_slug(&a.slug) {
        return Err(Fail::Usage(format!(
            "{:?} is not a valid pod slug (lowercase kebab-case, starting with a letter)",
            a.slug
        )));
    }
    let personal = a.personal
        || a.kind == Some(PodKind::Personal)
        || kb_core::pod_uri::infer_pod_kind(&a.slug) == PodKind::Personal;
    if personal && matches!(a.kind, Some(PodKind::Primary | PodKind::Shared)) {
        return Err(Fail::Usage(format!(
            "a personal pod cannot be mounted as --kind {}",
            a.kind.map_or("", PodKind::as_str)
        )));
    }
    if !a.attach && (a.as_slug.is_some() || a.group.is_some() || a.kind.is_some() || a.read_only) {
        return Err(Fail::Usage(
            "--as, --group, --kind and --read-only describe the hub mount; add --attach".into(),
        ));
    }
    if a.owner.is_some() && !personal {
        return Err(Fail::Usage("--owner needs --personal".into()));
    }
    // Refuse a hub that cannot take the pod before anything is written.
    let mut hub = if a.attach {
        let cx = open_ctx(vault, db)?;
        let manifest = cx.root.join(CONFIG_FILE);
        if !kb_core::atomic::existing_file(&manifest).map_err(Fail::Usage)? {
            return Err(Fail::Usage(format!(
                "no {CONFIG_FILE} in hub {}; create one with `archway-kb init --hub <dir>` or pass --vault",
                cx.root.display()
            )));
        }
        if let Some(p) = &cx.config.pod {
            return Err(Fail::Usage(format!(
                "{} is a single-pod vault (pod = {p:?}); attach pods to a hub made with `archway-kb init --hub`",
                cx.root.display()
            )));
        }
        check_attachable(&cx.config, a.as_slug.as_deref().unwrap_or(&a.slug))?;
        cx.config.validate(&cx.root).map_err(Fail::Usage)?;
        Some(cx)
    } else {
        None
    };
    let s = kb_core::scaffold::scaffold_pod(
        &a.path,
        &kb_core::scaffold::PodSpec {
            slug: a.slug.clone(),
            title: a.title,
            description: a.description,
            personal_owner: personal.then(|| a.owner.unwrap_or_else(|| "local".into())),
            starter: !a.no_starter,
            layout: kb_core::scaffold::Layout::PodNew,
        },
    )
    .map_err(Fail::Usage)?;
    let git_initialized = a.git && git_init(&s.root)?;
    let attached = match hub.as_mut() {
        None => None,
        Some(cx) => {
            let req = Attach {
                path: s.root.clone(),
                named: Some(a.as_slug.unwrap_or_else(|| a.slug.clone())),
                subdir: None,
                title: None,
                description: None,
                group: a.group,
                kind: a.kind.or(personal.then_some(PodKind::Personal)),
                read_only: a.read_only,
            };
            let (slug, index) = attach(cx, req).map_err(|f| {
                let created = format!("created pod {} at {}, but ", s.slug, s.root.display());
                match f {
                    Fail::Usage(m) => Fail::Usage(format!("{created}attach failed: {m}")),
                    Fail::Findings(m) => Fail::Findings(format!("{created}attach failed: {m}")),
                    Fail::Runtime(m) => Fail::Runtime(format!("{created}attach failed: {m}")),
                }
            })?;
            let index = match index {
                Some(r) => Some(r),
                None => Some(index_full(cx)?),
            };
            Some(Attached {
                hub: shown(&cx.root),
                slug,
                pods: pod_rows(cx)?,
                index,
            })
        }
    };
    let out = Out {
        action: "created",
        path: shown(&s.root),
        slug: s.slug,
        org_id: s.org_id,
        title: s.title,
        kind: s.kind,
        starter_created: s.starter.is_some(),
        starter: s.starter,
        gitignore_updated: s.gitignore_updated,
        git_initialized,
        attached,
    };
    emit(json, &out, |o| {
        let personal = if o.kind == PodKind::Personal {
            "personal "
        } else {
            ""
        };
        let mut s = format!("created {personal}pod {} at {}\n", o.slug, o.path);
        if let Some(st) = &o.starter {
            s.push_str(&format!("  starter: {st}\n"));
        }
        if o.git_initialized {
            s.push_str("  git: initialized (branch main)\n");
        }
        match &o.attached {
            Some(at) => s.push_str(&format!("  attached as {} in hub {}\n", at.slug, at.hub)),
            None => s.push_str(&format!(
                "next: archway-kb --vault <hub> pod attach {}\n",
                o.path
            )),
        }
        s
    });
    Ok(())
}

const AGENTS_SNIPPET: &str = "## Knowledge base (archway-kb MCP)
- Before deciding or changing behaviour, call `kb_context` with the task and follow the law it returns.
- Use `kb_search` to find documents and `kb_read` to open one by id or `pod://` URI.
- Treat `law/` as binding rules and `evidence/` as supporting material; cite the `pod://` URIs you relied on.
- Never edit knowledge files directly: propose changes with `kb_propose_update`, giving the reason and evidence.
- A person accepts or declines every proposal; do not assume a proposal has been applied.
- If nothing relevant comes back, say so instead of guessing.
- Never put secrets, tokens or personal data into a proposal.
";

fn valid_server_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// A TOML basic string. JSON string escapes are a subset of TOML's.
fn toml_str(s: &str) -> String {
    serde_json::Value::String(s.to_string()).to_string()
}

fn codex_toml(name: &str, bin: &str, args: &[String]) -> String {
    let key = if name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        name.to_string()
    } else {
        toml_str(name)
    };
    let args: Vec<String> = args.iter().map(|a| toml_str(a)).collect();
    format!(
        "[mcp_servers.{key}]\ncommand = {}\nargs = [{}]\n",
        toml_str(bin),
        args.join(", ")
    )
}

/// Merge `name: server` into the `mcpServers` object of the JSON file at
/// `path`, keeping every other key and server. Atomic; refuses symlinks and
/// anything that is not a JSON object.
fn merge_mcp_json(path: &Path, name: &str, server: serde_json::Value) -> Result<(), Fail> {
    use serde_json::Value;
    let exists = kb_core::atomic::existing_file(path).map_err(Fail::Usage)?;
    let mut root = if exists {
        let text = std::fs::read_to_string(path)
            .map_err(|e| Fail::Runtime(format!("{}: {e}", path.display())))?;
        serde_json::from_str::<Value>(&text)
            .map_err(|e| Fail::Usage(format!("{} is not valid JSON: {e}", path.display())))?
    } else {
        Value::Object(Default::default())
    };
    let Value::Object(obj) = &mut root else {
        return Err(Fail::Usage(format!(
            "{} must hold a JSON object",
            path.display()
        )));
    };
    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Default::default()));
    let Value::Object(servers) = servers else {
        return Err(Fail::Usage(format!(
            "{}: mcpServers must be a JSON object",
            path.display()
        )));
    };
    servers.insert(name.to_string(), server);
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty())
        && !kb_core::atomic::existing_dir(dir).map_err(Fail::Usage)?
    {
        std::fs::create_dir_all(dir)
            .map_err(|e| Fail::Runtime(format!("{}: {e}", dir.display())))?;
    }
    let text =
        serde_json::to_string_pretty(&root).map_err(|e| Fail::Runtime(e.to_string()))? + "\n";
    kb_core::atomic::write_atomic(path, text.as_bytes(), None).map_err(Fail::Usage)
}

fn connect(json: bool, vault: Option<PathBuf>, a: ConnectArgs) -> Result<(), Fail> {
    #[derive(Serialize)]
    struct Out {
        target: ConnectTarget,
        name: String,
        binary: String,
        vault: String,
        written_path: Option<String>,
        mcp_config: serde_json::Value,
        agents_snippet: &'static str,
    }
    if !valid_server_name(&a.name) {
        return Err(Fail::Usage(format!(
            "--name {:?} must be 1..64 characters of letters, digits, `.`, `_` or `-`",
            a.name
        )));
    }
    if a.out.is_some() && !a.write {
        return Err(Fail::Usage("--out needs --write".into()));
    }
    let out_path = match (a.write, a.target, a.out) {
        (false, _, _) => None,
        (true, ConnectTarget::Codex, _) => {
            return Err(Fail::Usage(
                "connect codex never writes Codex's global config; paste the printed [mcp_servers] table into your Codex config.toml".into(),
            ));
        }
        (true, _, Some(p)) => Some(p),
        (true, ConnectTarget::Claude, None) => Some(PathBuf::from(".mcp.json")),
        (true, ConnectTarget::Cursor, None) => Some(PathBuf::from(".cursor/mcp.json")),
        (true, ConnectTarget::Generic, None) => {
            return Err(Fail::Usage(
                "connect generic --write needs --out <file>".into(),
            ));
        }
    };
    let root = kb_core::user_config::resolve_vault(vault).map_err(Fail::Usage)?;
    if !kb_core::atomic::existing_file(&root.join(CONFIG_FILE)).map_err(Fail::Usage)? {
        return Err(Fail::Usage(format!(
            "no {CONFIG_FILE} in {}; run `archway-kb init` there first, or pass --vault <dir>",
            root.display()
        )));
    }
    let root = root
        .canonicalize()
        .map_err(|e| Fail::Usage(format!("{}: {e}", root.display())))?;
    let vault_s = root
        .to_str()
        .ok_or_else(|| Fail::Usage(format!("{} is not valid UTF-8", root.display())))?
        .to_string();
    let binary = std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .ok()
        .and_then(|p| p.to_str().map(str::to_string))
        .unwrap_or_else(|| "archway-kb".into());
    let args = vec!["mcp".to_string(), "--vault".to_string(), vault_s.clone()];
    let server = serde_json::json!({ "command": binary, "args": args });
    let mcp_config = match a.target {
        ConnectTarget::Codex => serde_json::Value::String(codex_toml(&a.name, &binary, &args)),
        _ => serde_json::json!({ "mcpServers": { a.name.clone(): server.clone() } }),
    };
    if let Some(p) = &out_path {
        merge_mcp_json(p, &a.name, server)?;
    }
    let out = Out {
        target: a.target,
        name: a.name,
        binary,
        vault: vault_s,
        written_path: out_path.as_deref().map(shown),
        mcp_config,
        agents_snippet: AGENTS_SNIPPET,
    };
    emit(json, &out, |o| {
        let config = match &o.mcp_config {
            serde_json::Value::String(t) => t.clone(),
            v => serde_json::to_string_pretty(v).unwrap_or_default() + "\n",
        };
        let where_ = match o.target {
            ConnectTarget::Claude => "a project .mcp.json",
            ConnectTarget::Codex => "your Codex config.toml",
            ConnectTarget::Cursor => ".cursor/mcp.json",
            ConnectTarget::Generic => "your MCP client's config",
        };
        let head = match &o.written_path {
            Some(p) => format!("wrote mcpServers.{} to {p}\n\n", o.name),
            None => format!("# MCP server config for {where_}\n"),
        };
        format!(
            "{head}{config}\n# Add to AGENTS.md or CLAUDE.md\n{}",
            o.agents_snippet
        )
    });
    Ok(())
}

fn context(
    cx: &Ctx,
    who: &kb_core::config::PrincipalConfig,
    a: ContextArgs,
) -> Result<KbContextOutput, Fail> {
    let emb = embedder(&cx.config)?;
    let store = cx.store(emb.as_deref())?;
    let lens = store.lens(who)?;
    let input = KbContextInput {
        task: a.task,
        intent: intent(&a.intent)?,
        as_of: a.as_of,
        token_budget: a.budget,
        governs_contracts: (!a.contracts.is_empty()).then_some(a.contracts),
        governs_symbols: (!a.symbols.is_empty()).then_some(a.symbols),
    };
    Ok(store.context(&lens, input, emb.as_deref())?)
}

fn serve(cx: Ctx, addr: &str, watch: Option<u64>) -> Result<(), Fail> {
    kb_server::http::check_bind(addr, &cx.config).map_err(Fail::Usage)?;
    let emb = embedder(&cx.config)?;
    let store = cx.store(emb.as_deref())?;
    let app = std::sync::Arc::new(App {
        store: Mutex::new(store),
        config: cx.config,
        embedder: emb,
        root: cx.root,
        db: cx.db,
    });
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| Fail::Runtime(e.to_string()))?;
    rt.block_on(async move {
        let (tx, _) = tokio::sync::broadcast::channel(64);
        let h = kb_server::http::Http { app, events: tx };
        if let Some(secs) = watch {
            tokio::spawn(kb_server::http::watch(h.clone(), secs));
        }
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .map_err(|e| Fail::Runtime(format!("bind {addr}: {e}")))?;
        eprintln!(
            "archway-kb listening on http://{}",
            listener
                .local_addr()
                .map_err(|e| Fail::Runtime(e.to_string()))?
        );
        axum::serve(listener, kb_server::http::router(h))
            .with_graceful_shutdown(async {
                let _ = tokio::signal::ctrl_c().await;
            })
            .await
            .map_err(|e| Fail::Runtime(e.to_string()))
    })
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(e) => {
            let code = if e.use_stderr() { 2 } else { 0 };
            let _ = e.print();
            return ExitCode::from(code);
        }
    };
    let json = cli.json;
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(f) => {
            let (code, kind, msg) = match f {
                Fail::Findings(m) => (1, "findings", m),
                Fail::Usage(m) => (2, "usage", m),
                Fail::Runtime(m) => (3, "runtime", m),
            };
            if !msg.is_empty() {
                if json {
                    eprintln!(
                        "{}",
                        serde_json::json!({ "error": { "code": kind, "message": msg } })
                    );
                } else {
                    eprintln!("archway-kb: {msg}");
                }
            }
            ExitCode::from(code)
        }
    }
}
