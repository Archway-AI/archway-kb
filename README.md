# Archway Knowledge (`archway-kb`)

[![CI](https://github.com/Archway-AI/archway-kb/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-kb/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Rust 1.89+](https://img.shields.io/badge/Rust-1.89%2B-dea584.svg)](Cargo.toml)
[![PostgreSQL 18 FORCE RLS](https://img.shields.io/badge/PostgreSQL%2018-FORCE%20RLS-336791.svg)](packages/kb-contract/sql/)

**An open-source, governed knowledge engine for AI agents and the people who work with them.** Your knowledge stays in plain Git Markdown. A single Rust binary lints, indexes and searches it in SQLite, serves a 4-tool MCP server to agents and an HTTP API to a browser Studio for people, and ships a PostgreSQL 18 schema for shared, multi-tenant deployments.

Apache-2.0 · Single binary, zero infrastructure · Works offline (BM25 lexical floor with no model weights) · Multi-pod isolation

## What's in this repository

| Component | Path | What it does |
| --- | --- | --- |
| `archway-kb` Rust binary | `crates/` | `init`, `pod`, `connect`, `lint`, `index`, `search`, `read`, `context`, `hydrate`, `rename`, `serve` (HTTP) and `mcp` (stdio) |
| SQLite index | `crates/kb-store-sqlite` | Local, single-file FTS5 BM25 index with optional `sqlite-vec` dense vectors, rebuilt from Git at any time |
| PostgreSQL 18 schema | `packages/kb-contract/sql/` | The same minimal 8-table schema for shared deployments, with `FORCE ROW LEVEL SECURITY`, `uuidv7()`, `tsvector` + `pg_trgm` and optional `halfvec` |
| 4-tool MCP server | `archway-kb mcp` | `kb_search`, `kb_read`, `kb_context`, `kb_propose_update` for Claude Code, Codex, Cursor or any MCP client |
| Browser Knowledge Studio | `apps/studio/` | Reader, link Graph, Proposals review, Pods management, retrieval and principal-lens debugger, hygiene queues and a safe editor, over `archway-kb serve` |
| Contract and codemods | `packages/kb-contract`, `packages/kb-codemods` | Zod/OpenAPI/MCP schemas, and offline codemods that migrate an existing Markdown wiki into pods |

---

## Prerequisites

- **Rust 1.89 or newer** (edition 2024; the locked dependencies need 1.89). Install with [rustup](https://rustup.rs).
- **Node.js 22.18 or newer**, which runs the `.ts` codemods and scripts directly.
- **pnpm 10** (`corepack enable` picks up the pinned version from `package.json`).
- **Git**, for incremental indexing and for `init --git`.

Building `archway-kb` from source requires Rust 1.89 or newer. Node and pnpm are only needed for the codemods and Studio. Prebuilt release binaries (planned starting with `v0.1.1`) will need no Rust toolchain, Node.js, or model weights.

---

## Install

### From source with Cargo (available now)

Install from a source checkout with Rust 1.89 or newer:

```sh
git clone https://github.com/Archway-AI/archway-kb && cd archway-kb
cargo install --path crates/kb-cli --locked
archway-kb --version
```

Or compile the release binary in place without installing to `~/.cargo/bin`:

```sh
git clone https://github.com/Archway-AI/archway-kb && cd archway-kb
cargo build --release --locked -p kb-cli
./target/release/archway-kb --version
```

### Prebuilt release binaries (upcoming, starting with `v0.1.1`)

The `v0.1.0` tag predates [`.github/workflows/release.yml`](.github/workflows/release.yml) and has no prebuilt binary assets attached on [GitHub Releases](https://github.com/Archway-AI/archway-kb/releases). Starting with the upcoming `v0.1.1` release once tagged, each GitHub Release will publish verified archives for `aarch64-apple-darwin` (Apple Silicon macOS), `x86_64-unknown-linux-gnu` (Intel or AMD Linux), and `aarch64-unknown-linux-gnu` (Arm Linux; Linux archives require glibc 2.36 or later, Debian 12+ or Ubuntu 24.04+), alongside `SHA256SUMS.txt` and a standalone `archway-kb.rb` Homebrew formula.

Once `v0.1.1` or a later release tag is published on [GitHub Releases](https://github.com/Archway-AI/archway-kb/releases), replace `tag` and `target` with the published release tag and platform, then verify the archive against `SHA256SUMS.txt` before extracting it:

```sh
(
  set -eu
  tag=v0.1.1 # replace with a published release tag >= v0.1.1 from GitHub Releases
  target=aarch64-apple-darwin
  archive="archway-kb-${tag}-${target}.tar.gz"
  release="https://github.com/Archway-AI/archway-kb/releases/download/${tag}"
  workdir="$(mktemp -d)" &&
  cd "$workdir" &&
  curl -fLO "${release}/${archive}" &&
  curl -fLO "${release}/SHA256SUMS.txt" &&
  awk -v f="$archive" '$2 == f || $2 == "*" f {print; found=1} END {exit !found}' SHA256SUMS.txt > selected.sha256 &&
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c selected.sha256
  else
    shasum -a 256 -c selected.sha256
  fi &&
  tar -xzf "$archive" archway-kb &&
  mkdir -p "$HOME/.local/bin" &&
  install -m 755 archway-kb "$HOME/.local/bin/archway-kb" &&
  "$HOME/.local/bin/archway-kb" --version
) && export PATH="$HOME/.local/bin:$PATH"
```

Starting with `v0.1.1`, each release will also attach a standalone `archway-kb.rb` Homebrew formula that can be downloaded from the release and installed with `brew install --formula ./archway-kb.rb`.

---

## 60-Second Quickstart

```sh
git clone https://github.com/Archway-AI/archway-kb && cd archway-kb
cargo install --path crates/kb-cli --locked          # installs the archway-kb binary
pnpm install --frozen-lockfile                       # only needed for the codemods (step 3) and Studio

# 1. One knowledge base, ready to search
archway-kb init my-kb --git --set-default            # pod "my-kb", starter charter, indexed
archway-kb search "charter"                          # --set-default makes --vault optional
archway-kb lint                                      # 0 errors, 0 warnings

# 2. Or a hub that mounts many pods (one repository each)
archway-kb init kb-hub --hub --set-default
archway-kb pod new acme ../acme-kb --attach --kind primary --git
archway-kb pod new journal ../journal --personal --owner sam --attach   # never in the * lens
archway-kb pod attach /srv/repos/client-site --subdir kb --group Clients --read-only

# 3. Migrate an Obsidian-style Markdown vault (Folder/Page.md -> <pod>/law|evidence/...)
node packages/kb-codemods/src/cli.ts all --vault ./old-notes --pod my-kb            # dry run: plan + audit
node packages/kb-codemods/src/cli.ts all --vault ./old-notes --pod my-kb --apply    # journaled; `rollback` undoes it
archway-kb init ./old-notes --hub && archway-kb --vault ./old-notes lint            # old-notes/my-kb/ is now a pod

# 4. Connect an agent (stdio MCP: kb_search, kb_read, kb_context, kb_propose_update)
archway-kb connect claude --write                    # merges into ./.mcp.json
archway-kb connect cursor --write                    # merges into ./.cursor/mcp.json
archway-kb connect codex                             # prints [mcp_servers.archway-kb]; paste it into your Codex config.toml
```

Each `connect` also prints an 8-line snippet for `AGENTS.md` / `CLAUDE.md` telling the agent to read with `kb_context` / `kb_search` / `kb_read` and to change knowledge only through `kb_propose_update`.

**Agents vs humans.** Agents use MCP (`archway-kb mcp`, which is what `connect` configures). People use Studio: `archway-kb serve` (HTTP on `127.0.0.1:7317`), then `KB_API_URL=http://127.0.0.1:7317 pnpm --filter @archwayai/kb-studio dev` for the reader, link graph, proposal review, pod management, retrieval debugger, hygiene queues and safe editor on `127.0.0.1:4110`.

Commands without `--vault` resolve the vault from `ARCHWAY_KB_VAULT`, then `./archway-kb.toml` in the current directory, then `default_vault` in `~/.config/archway-kb/config.toml` (or `$XDG_CONFIG_HOME`, or `ARCHWAY_KB_CONFIG`), then `.`. Only `init --set-default` writes that file.

---

## Why Archway Knowledge Exists

AI agent "memory" projects routinely fail in production for four predictable reasons:

1. **Vector swamps:** Mixing curated policies, live customer PII, raw tool stdout spam, and source code into one vector index bloats storage `20 to 40x`, leaks private data across tenants, and degrades search precision.
2. **Pull-only retrieval loses to `grep`:** Agents ignore slow search tools with 100+ MCP verbs and fall back to raw `grep`, missing governing decisions or reading stale drafts.
3. **Unmeasured write paths:** Wiki governance enforced only by prose lets agents silently overwrite policy or append chronological logs onto canonical pages until pages bloat to 500 KB and contradict themselves.
4. **Desktop-app lock-in:** Relying on desktop note apps and auto-commit plugins causes two-writer Git hazards, broken wikilink renames, and zero visibility into what agents actually retrieve.

**Archway Knowledge fixes all four structurally:** curated knowledge stays in plain Git Markdown, agents get one small governed front door (`archway.kb.v1`), every write is a reviewable proposal, and a local Rust engine indexes and serves it with no extra infrastructure.

---

## How It Fits Together

```mermaid
flowchart LR
  AGENTS["Claude Code, Codex, Cursor, MCP Clients"] -->|"stdio MCP: archway-kb mcp"| ENGINE["archway-kb Engine (Rust single binary)"]
  PEOPLE["People (Browser)"] --> STUDIO["Knowledge Studio (apps/studio, 127.0.0.1:4110)"]
  STUDIO -->|"HTTP JSON + SSE: archway-kb serve (127.0.0.1:7317)"| ENGINE
  ENGINE <--> GIT["Git Markdown Pods (law and evidence)"]
  ENGINE --> INDEX["Derived Index (SQLite FTS5 + optional vectors, or PostgreSQL 18 FORCE RLS)"]
```

This repository is **Layer 1: Law & Evidence**: curated policies, decisions, runbooks and dated captures, kept as Git Markdown pods and changed only through reviewable `kb_propose_update` proposals.

### Optional Multi-Layer & Hosted Ecosystem (Outside This Repository)

`archway-kb` is designed as one layer of a larger agent knowledge stack. The parts below are **not** in this repository and are **not** needed to use it. They are described so the boundaries make sense:

- **Layer 2, live facts:** orders, tickets and metrics stay in the applications that own them. Numbers should never come from prose.
- **Layer 3, what happened:** sanitized agent-run summaries indexed with plain BM25, never raw tool output.
- **Layer 4, code intelligence:** AST/SCIP and trigram code search, kept physically separate from business knowledge.
- **Hosted extensions:** a hosted gateway with tenant OAuth (Connect), scheduled workflows (Flows) and an approval ledger (Action Ledger) that can wrap `archway-kb` for teams. See [ARCHITECTURE.md §7](ARCHITECTURE.md#7-optional-hosted-extensions-outside-this-repository).

---

## Repository Layout

```text
archway-kb/
├── ARCHITECTURE.md            # System design, 8-table schema, 4-tool front door, Studio
├── SECURITY.md                # Vulnerability reporting, auth model, FORCE RLS, ingestion boundaries
├── bench/                     # Reproducible synthetic latency benchmark results
├── docs/
│   ├── POD-BOUNDARIES.md      # Multi-pod Git isolation and one-way pod:// link rules
│   └── RETRIEVAL.md           # Retrieval stack, ablations, and choices rejected on evidence
├── packages/
│   ├── kb-contract/           # @archwayai/kb-contract: Zod schemas, PG 18 FORCE RLS DDL,
│   │                          # SQLite FTS5 mirror, 4-tool MCP JSON Schema, OpenAPI 3.1 spec
│   └── kb-codemods/           # @archwayai/kb-codemods: offline Markdown wiki -> pod migration
├── crates/                    # Rust engine: kb-core, kb-store-sqlite, kb-server
│                              # (axum HTTP + stdio MCP), kb-cli (the archway-kb binary)
└── apps/
    └── studio/                # Archway Knowledge Studio (@archwayai/ui + @archwayai/docs-ui)
                               # Reader, Retrieval & Lens Debugger, Governance Bases, Safe Editor
```

---

## Core Design Guarantees

- **Tiny 4-tool MCP front door:** `kb_search`, `kb_read`, `kb_context`, `kb_propose_update`, never 100+ raw tools.
- **Zero-infra local, PostgreSQL 18 when shared:** runs fully offline with one Rust binary and SQLite (`FTS5` BM25 plus optional `voyage-4-nano` `1024d` FP16 vectors), and the same model maps onto stock PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`, `uuidv7()`, `tsvector` + `pg_trgm`, optional `halfvec`).
- **Minimal 8-table schema:** `kb_pods`, `kb_law_documents`, `kb_law_chunks`, `kb_edges`, `kb_ingest_quarantine` (one-strike dead-letter, no retry loops), `kb_proposals`, `kb_retrieval_events`, `kb_hydrations`.
- **Two explicit retrieval intents (`law` vs `evidence`):** settled law never competes with raw captures or drafts in one ranked list.
- **Physical multi-pod boundaries (`pod://`):** pods can live in separate Git repositories. `personal` pods are owner-only (`0700`/`0600` on Unix) and never part of a `*` lens, and links are checked fail-closed one way, `primary -> shared` only.
- **Governed writes:** agents and the Studio editor file proposals; people accept or decline them with one of five canonical decline codes. Nothing writes your Markdown behind your back.
- **Browser Studio instead of a desktop note app:** built on the public Apache-2.0 packages `@archwayai/ui` and `@archwayai/docs-ui` (`DsDataTable`), with a live **Retrieval & Principal Lens Debugger** and **Governance Bases**, while the files on disk stay plain Git Markdown.

---

## Documentation Index

- [ARCHITECTURE.md](ARCHITECTURE.md): architecture, 8-table data model, the 4-tool front door, Studio, and optional hosted extensions.
- [docs/POD-BOUNDARIES.md](docs/POD-BOUNDARIES.md): multi-pod Git separation, client handoff, offline laptop sync, and `pod://` one-way link enforcement.
- [docs/RETRIEVAL.md](docs/RETRIEVAL.md): the retrieval pipeline, measured ablations, and what was rejected on evidence.
- [bench/README.md](bench/README.md): reproducible synthetic latency benchmark.
- [SECURITY.md](SECURITY.md): reporting a vulnerability, the local auth model, `FORCE RLS`, `pg_temp` defense, secret scanning and personal-data rules.
- [packages/kb-contract/README.md](packages/kb-contract/README.md): TypeScript contract, SQL migrations, OpenAPI 3.1 and MCP tool schemas.
- [packages/kb-codemods/README.md](packages/kb-codemods/README.md): migrating an existing Markdown wiki into pods.
- [apps/studio/README.md](apps/studio/README.md): running Archway Knowledge Studio.

---

## Rust engine

| Crate | Role |
| --- | --- |
| `crates/kb-core` | Markdown + YAML frontmatter parsing, contract chunker, `pod://` guard, secret/personal-path scan, `lint`, atomic `rename`, `Embedder` trait. `#![forbid(unsafe_code)]`. |
| `crates/kb-store-sqlite` | The contract's eight tables (`sqlite_kb_core.sql` + `sqlite_kb_optional_vec0.sql`, applied verbatim), git-incremental indexing, one-strike quarantine, retrieval pipeline. One `unsafe` block registers sqlite-vec. |
| `crates/kb-server` | axum HTTP JSON + SSE (`openapi-kb-v1.json`) and stdio MCP (`mcp-tools.json`, exactly four tools). `#![forbid(unsafe_code)]`. |
| `crates/kb-cli` | The `archway-kb` binary. `#![forbid(unsafe_code)]`. |

A vault holds one directory per pod, each with `law/` and `evidence/`. A pod slug is any lowercase name such as `globex`, `northstar-cdp` or `archway`; a child directory of the vault counts as a pod when it holds `law/` or `evidence/`, or when `archway-kb.toml` has a `[pods.<slug>]` entry for it. A single-pod checkout sets `pod = "globex"` in `archway-kb.toml`. Paths must be lowercase, as the contract requires.

### Pod kinds

A slug carries no meaning. Each pod has a `kind` that decides how it may link:

| Kind | Links allowed |
| --- | --- |
| `primary` | Inside itself, and to any `shared` pod. The hub's own pod. |
| `shared` | Inside itself only. |
| `personal` | Inside itself only, and never part of a `*` lens. Only `personal` pods may hold `scope: personal:<id>` documents. |

The hub sets `kind` in `[pods.<slug>]`. Without one, `archway` is `primary`, `personal` and `personal-*` are `personal`, and every other pod is `shared`. A single-pod checkout is `primary` unless it sets a top-level `kind` (or is named `personal*`). In the Archway hub, `archway` cites `globex` and `northstar-cdp`, and neither of them may cite `archway` or each other. In a Globex hub with `kind = "primary"` on `globex` and `kind = "shared"` on `shopify-docs`, `globex` may cite `shopify-docs` and not the reverse.

```text
archway-kb init [PATH] [--hub] [--slug s] [--git] [--set-default]
archway-kb pod new <slug> <path> [--personal] [--attach]
archway-kb connect claude|codex|cursor|generic [--write] [--out file]
archway-kb lint --json                      # exit 1 when any error is found
archway-kb index                            # incremental from git; --full to rebuild
archway-kb search "refund window" --json
archway-kb read pod://archway/law/policies/refunds.md
archway-kb context "answer a refund ticket" --contract refund-api
archway-kb hydrate "answer a refund ticket" -o context.md
archway-kb rename --dry-run archway/law/a.md archway/law/b.md
archway-kb serve --addr 127.0.0.1:7317 --watch 5
archway-kb mcp                              # stdio JSON-RPC 2.0
```

Exit codes: `0` ok, `1` findings (lint errors, not found), `2` usage, `3` runtime error.

### Attached pods

A vault can also be a hub that attaches pods from anywhere on disk, such as one git repository per client. Attached pods keep their logical paths (`<pod>/law/...`), `pod://` URIs and boundary rules, so lint, search, read, context, raw reads and rename work across them unchanged.

A pod repository describes itself in its own `archway-kb.toml`, with no mention of any hub:

```toml
# globex-site/kb/archway-kb.toml, inside the pod's repository
pod = "globex"
title = "Globex"
description = "Brand voice, offers and campaign rules"
```

The hub attaches it and may override how it appears locally:

```toml
# archway-kb.toml at the hub root (multi-pod mode: no top-level `pod`)
[pods.archway]
path = "../my-kb"                   # absolute, or relative to the hub

[pods.globex]
path = "/srv/repos/globex-site"
subdir = "kb"                       # the pod lives in kb/ inside that repository
group = "Clients"                   # hub-only display grouping
read_only = true                    # refuse proposals and renames that would write here
# title, description and kind may be set here too; they win over the pod's manifest
```

```sh
archway-kb --vault hub pod attach /srv/repos/globex-site --subdir kb --group Clients --read-only
archway-kb --vault hub pod attach ../northstar-kb --as northstar-cdp --title "Northstar CDP"
archway-kb --vault hub pod attach northstar-cdp ../northstar-kb             # older two-argument form
archway-kb --vault hub pod list --json      # slug, kind, title, description, group, root, external, read_only, document_count
archway-kb --vault hub pod detach northstar-cdp
```

- `pod attach <path>` reads `<path>[/<subdir>]/archway-kb.toml` and mounts the pod under its `pod` slug, or under `--as <slug>`. With neither, it exits `2`. A symlinked `archway-kb.toml` is refused, and nothing is ever written into the attached repository.
- Only the overrides you pass (`--title`, `--description`, `--group`, `--kind`) are written to the hub. An un-overridden title or description keeps following the pod's manifest, read each time the hub loads. `group` is only ever set by the hub.
- The hub never reads `kind` from an attached pod's manifest. A pulled repository that sets `kind = "primary"` still mounts as `shared` (or its inferred kind) until the hub itself sets `kind`. Changing a pod's kind makes the next `index` re-check every document.
- An index created before pod kinds (`kind` generated from the slug) is upgraded in place the first time it is opened: `kb_pods` and `kb_edges` are rebuilt, and documents and proposals are kept.

- `pod attach` stores the canonical absolute path. `attach` and `detach` validate the whole config, rewrite `archway-kb.toml` atomically, and run an incremental index when an index exists. An attached pod is searchable at once. A detached pod's documents, chunks, vectors, edges, quarantine rows and `kb_pods` row are pruned. `detach` refuses (exit `1`) while an open proposal targets one of the pod's documents. If such a pod is removed from the file by hand, `index` keeps it (`detach_blocked`) until those proposals are decided. Rewriting the file drops comments.
- Child directories of the hub that hold `law/` or `evidence/`, or have a `[pods.<slug>]` entry, are still discovered, unless the same slug is attached with `path`.
- `lint`, `index`, `rename`, `serve` and `mcp` validate mounts first and exit `2` when any check fails. `search`, `read` and `context` answer from the index. A `path` must exist and be a directory, and it may not contain the hub. A `subdir` must be relative, with no empty, `.` or `..` segment and no symlink along the way. Mount roots may not overlap or nest. `path` and `subdir` cannot be combined with single-pod `pod = "..."`.
- An id belongs to one document. A newly attached or rescanned pod cannot take over an id already indexed elsewhere, and that file is quarantined as `duplicate_id`.
- `index` tracks git per pod in `kb.db.state.json`. An incremental run diffs each pod's repository against the HEAD it last indexed. It scans a pod in full only when the pod is new, its root moved, or it is not in git, so untouched pods report `unchanged`. State files from before attached pods still load.
- `read_only = true` is enforced fail-closed. HTTP `POST /v1/kb/proposals` and MCP `kb_propose_update` refuse a target in that pod. Accepting a proposal through `POST /v1/kb/proposals/{id}/decision` is refused too. `POST /v1/kb/rename/preview` and CLI `rename` refuse when the source, the destination or any referring document needing a rewrite is in a read-only pod. The API answers `403` `{ "error": { "code": "forbidden" } }`, the CLI exits `2`, and nothing is written. An untargeted proposal is refused when any pod it cites in `evidence_refs` is read-only. With no evidence it belongs to the home pod: the checkout's pod in single-pod mode, else the one `primary` pod in the index, else `archway`.
- `rename` backups always go to the hub's `.archway-kb/backups/`, never into an attached repository.

Retrieval: lens pre-filter (pods, scope, clearance) and lane/lifecycle/validity filter in SQL, FTS5 BM25 plus sqlite-vec dense when vectors exist, RRF `k = 60`, superseded law rerouted along `superseded_by` to its active leaf or demoted, at most two chunks per document, no reranker. Without an embedder it runs as the BM25 lexical floor.

Principals live in `archway-kb.toml` (`[[principals]]` with `pods`, `scopes`, `clearance`, optional `token_sha256` for `serve`, and `can_decide` / `can_debug`, both off unless set). `pods = ["*"]` covers every `primary` and `shared` pod, by the kind stored in the index; `personal` pods must be named, whatever their slug. Without configuration the lens is the local operator: every primary and shared pod, `company` scope, `general` clearance, allowed to decide and debug.

Boundaries:

- Proposals: an author always sees its own. Anyone else needs every `evidence_refs` pod in their lens plus the target document, or, for an untargeted proposal, `can_decide`. An untargeted proposal without evidence belongs to the home pod. Deciding needs `can_decide` (HTTP `403` otherwise).
- `POST /v1/kb/debug/search` needs `can_debug`. Its `filtered` counts only cover the caller's pods.
- Symlinks inside the vault or any attached pod are never followed. `lint` reports each one as `symlink_forbidden`, indexing skips them, and `rename` refuses any path through one.
- `rename` refuses a cross-pod move that would create a `pod_boundary` violation.
- `serve` without tokens binds only `127.0.0.1` or `[::1]` (exit `2` otherwise) and answers only loopback `Host` headers and no foreign `Origin`. With tokens, a foreign `Origin` still cannot mutate. Every `POST` body must be `Content-Type: application/json` (`415` otherwise).
- `GET /v1/kb/docs` lists the caller's documents with gap counts (`size_bytes`, `dated_headers`, `supersession_phrases`, `broken_links`, `unnormalized_edges`) for Studio. Links resolve only inside the caller's view.

Benchmark: `cargo run --release -p kb-cli --example gen_vault -- /tmp/v && (cd /tmp/v && git init -q && git add -A && git commit -qm v) && cargo run --release -p kb-cli --example bench -- /tmp/v`.

Benchmark results and hardware notes are in [bench/README.md](bench/README.md).

---

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, DCO sign-off, and verification commands, and [AGENTS.md](AGENTS.md) for architecture boundaries. Report security issues privately as described in [SECURITY.md](SECURITY.md#reporting-a-vulnerability).

---

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
