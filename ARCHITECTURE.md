# Archway Knowledge (`archway.kb.v1`) — System Architecture

This document is the technical reference for **`archway-kb`**: the standalone, Apache-2.0 knowledge engine in this repository. Everything in §§1–6 ships here. Optional hosted services that can sit around it are listed separately in §7 and are not part of this repository.

---

## 1. Architectural Invariants

1. **Git Markdown is canonical; databases are disposable derived indexes.** Every pod can be rebuilt from its files with `archway-kb index --full` with no data loss.
2. **One small front door.** Agents call four MCP tools (`kb_search`, `kb_read`, `kb_context`, `kb_propose_update`) over stdio (`archway-kb mcp`). People use the HTTP API (`archway-kb serve`) through the browser Studio. Both run the same engine and the same principal lens.
3. **Rust for the engine, SQL for the schema, TypeScript for contracts and UI.**
   - Rust (`crates/kb-*`) owns parsing, frontmatter validation, linear-time secret and home-directory-path scanning, heading-section chunking, the `pod://` boundary guard, atomic wikilink/edge `rename`, incremental git-aware indexing into SQLite, retrieval, `context`/`hydrate` packing, and local HTTP and MCP serving.
   - SQL (`packages/kb-contract/sql/`) defines the same eight tables twice: a PostgreSQL 18 schema for shared multi-tenant deployments (`FORCE ROW LEVEL SECURITY`, `uuidv7()`, `tsvector` + `pg_trgm` RRF, optional `halfvec`) and the SQLite mirror the Rust engine applies verbatim.
   - TypeScript (`packages/kb-contract`, `packages/kb-codemods`, `apps/studio`) owns the Zod/OpenAPI/MCP contracts, offline vault migration codemods and the browser Knowledge Studio.
4. **No LLM inside the storage engine.** The engine never calls a model to write, summarize or rank. Embeddings are optional, and without them retrieval runs as the BM25 lexical floor.
5. **Strict schema budget:** at most 8 tables in a minimal 8-table schema (`0001_kb_core.sql`).

---

## 2. Minimal 8-Table Relational Model (PG 18 + SQLite Parity)

Defined canonically in [packages/kb-contract/sql/0001_kb_core.sql](packages/kb-contract/sql/0001_kb_core.sql) and mirrored in [packages/kb-contract/sql/sqlite_kb_core.sql](packages/kb-contract/sql/sqlite_kb_core.sql):

| Table | Role | Key Guarantees |
| --- | --- | --- |
| `kb_pods` | Mounted pods (`slug`, `kind`, `title`, `description`, `pod_group`) | Isolated per `org_id` via `FORCE RLS`; stores the hub-assigned pod kind (`primary`, `shared`, `personal`) that drives the one-way link rule and `*` lens. Per-pod git state lives beside the SQLite index in `kb.db.state.json` |
| `kb_law_documents` | Document metadata (`id` UUIDv7, `path`, `title`, `tldr`, `answers[]`, `aliases[]`, `lifecycle`, `lane`, `authority`, `scope`, `clearance`, `valid_from/until`, `supersedes/superseded_by`) | `lifecycle ∈ {draft, proposed, active, superseded, retired}`; `lane ∈ {law, evidence}`; cross-field CHECKs prevent self-supersession or invalid date spans |
| `kb_law_chunks` | Heading-section slices (`H1 > H2 > H3`) with deterministic breadcrumb, `tsv` (`tsvector`), `pg_trgm` breadcrumb index, optional `halfvec(1024)` (`0002_kb_optional_halfvec.sql`) | Inherits `lane` via composite FK `(org_id, document_id, lane)`; dense vectors populated for `lane = 'law'` only |
| `kb_edges` | Normalized typed cross-references (`cites`, `supersedes`, `governs`, `evidence`, `related`) | Composite `(org_id, id)` FKs; `pod://` one-way boundary enforced fail-closed |
| `kb_ingest_quarantine` | Dead-letter table for malformed, oversized, secret-bearing, personal-path, or boundary-violating inputs | **1-strike quarantine** (stores content hash + reason + redacted detail only, never raw payload; structurally eliminates infinite WAL rollback retry loops) |
| `kb_proposals` | Governed `kb_propose_update` drafts: optional target document, proposed Markdown, rationale, `evidence_refs`, `status` (`open`, `accepted`, `declined`, `withdrawn`), the decider, and one of 5 canonical decline codes | Agents propose; a principal with `can_decide` accepts or declines. Secret and home-directory-path checks run on write |
| `kb_retrieval_events` | Lightweight query telemetry (`tool`, `principal`, `intent`, `query`, `as_of`, `result_chunk_ids`, `latency_ms`) | Input for search-miss review and retrieval evals |
| `kb_hydrations` | One row per `kb_context` / `hydrate` packet: `principal`, `task`, `intent`, `as_of`, `token_budget`, `tokens_used`, `chunk_ids` | An auditable record of exactly which chunks an agent was handed |

---

## 3. The 4-Tool Front Door (`packages/kb-contract/schema/mcp-tools.json`)

Every MCP client (Claude Code, Codex, Cursor or any other MCP client) gets the same four tools from `archway-kb mcp`. `archway-kb connect` writes the client config.

| Tool | Mode | What the shipped engine does |
| --- | --- | --- |
| **`kb_search`** | Read-only | Hybrid search: FTS5 BM25 plus optional dense vectors fused by RRF (`k = 60`), at most two chunks per document, no reranker. Takes `query`, `intent` (`law`, `evidence` or `both`), `as_of`, `limit` and filters. Never accepts caller-supplied `clearance` or `scope`; those come from the principal. |
| **`kb_read`** | Read-only | Reads one document or section by `pod://...` URI or id, with `tldr`, `lifecycle`, a `superseded_by` banner, `content_sha256` and `as_of`. |
| **`kb_context`** | Read-only | Assembles the governing `law` (and, on request, `evidence`) for a task inside a token budget (`token_budget`, 256–32,000, default 4,000). Documents linked by `governs` edges to the named `governs_contracts` or `governs_symbols` come first, then search hits for the task. Each item says why it was included. Every packet is recorded in `kb_hydrations`. `archway-kb hydrate` writes the same packet as Markdown. |
| **`kb_propose_update`** | Draft-only | Stores a governed proposal (new document or change to a target) in `kb_proposals`, in SQLite locally or PostgreSQL when shared. It refuses raw secrets, home-directory paths, targets outside the caller's lens and read-only pods. It never edits files. |

Studio files proposals from its Safe Editor and Rename dialog, and every proposal the caller may see is listed by `GET /v1/kb/proposals` for human review. A principal with `can_decide` decides one with `POST /v1/kb/proposals/{id}/decision`: accept, or decline with one of the five canonical decline codes (`missing_business_rule`, `wrong_judgment`, `wrong_tone_or_creative`, `bad_or_stale_data`, `timing_only`). Accepting records the decision; the change reaches the canonical Markdown through your normal Git review, and the next `index` picks it up.

---

## 4. Operating Loops (Shipped)

1. **Context before work:** an agent calls `kb_context` (or a session hook runs `archway-kb hydrate "<task>" -o context.md`) to get the governing law for its task within a fixed token budget, instead of searching blindly.
2. **Governed writes:** agents (and Studio's editor) change knowledge only through `kb_propose_update`. A person reviews the proposal and accepts it, or declines it with a decline code, through the HTTP decision endpoint. Merged Markdown changes are re-indexed incrementally from git (`archway-kb index`, or `serve --watch`).
3. **Hygiene and measurement:** `archway-kb lint` and Studio's Governance Bases surface broken links, zombie-active pages, append-log bloat, missing `tldr`/`answers` and documents still in `draft` or `proposed`. `kb_retrieval_events` and declined-proposal codes record what agents asked for and what humans rejected, ready for retrieval evals.

---

## 5. Browser Knowledge Studio (`apps/studio/`)

A Next.js app built on the public Apache-2.0 packages `@archwayai/ui` and `@archwayai/docs-ui` (`DocsReadingLayout`, `DsDataTable`, `DsToc`):

- **Local mode:** `archway-kb serve` exposes the HTTP JSON + SSE API on `http://127.0.0.1:7317` (loopback-only unless principals carry `token_sha256` bearer tokens) over the local SQLite index. Studio runs beside it on `http://127.0.0.1:4110` with `KB_API_URL=http://127.0.0.1:7317` and proxies only `/v1/kb/*`, so the browser stays same-origin. Studio is the human surface; agents connect through stdio MCP.
- **Four surfaces:**
  1. **Reader & Typed Inspector** (supersession banners, frontmatter chips, typed backlinks and edges).
  2. **Retrieval & Principal Lens Debugger** (per-stage BM25, dense and RRF scores, chunk-cap inspection, a principal lens simulator, and a `kb_context` packet preview).
  3. **Governance Bases (`DsDataTable`)** (hygiene queues: zombie-active pages, append-log bloat, draft and proposed queue, broken links, missing `tldr`/`answers`).
  4. **Safe Editor & Atomic Rename** (live schema lint and a dry-run rename preview covering `[[wikilinks]]`, `edges:`, `supersedes:` and `superseded_by:`). Edits and renames file `kb_propose_update` proposals; Studio never writes files.

---

## 6. Pods, Hubs & the Shipped CLI

A **pod** is one directory with `law/` and `evidence/`, described by its own `archway-kb.toml` (`org_id`, `pod`, `title`, `description`). A **hub** is a vault whose `archway-kb.toml` has no top-level `pod`; it mounts child-directory pods and attached pods (`[pods.<slug>] path`, optional `subdir`) and owns every hub-local override: `group`, `title`, `description`, `kind`, `read_only`. Kinds are `primary | shared | personal`: `primary` may cite `shared`, nothing else crosses a pod, and `personal` pods never join a `*` lens. See [docs/POD-BOUNDARIES.md](docs/POD-BOUNDARIES.md).

| Command | What it does |
| --- | --- |
| `archway-kb init [PATH]` | New single pod: fresh UUIDv7 `org_id`, `law/{decisions,patterns,runbooks,concepts}/`, `evidence/`, `.gitignore` entry for `.archway-kb/`, a starter charter that lints with 0 errors and 0 warnings, and a full index so `search` works at once. `--slug`, `--title`, `--description`, `--no-starter`, `--git`. Refuses an existing manifest or a symlinked target. |
| `archway-kb init --hub [PATH]` | Thin hub: `org_id`, `default_principal = "local"` and a `local` principal over `*` (company scope, general clearance, may decide and debug). |
| `archway-kb pod new <SLUG> <PATH>` | Standalone pod with starter `law/charter.md`. `--personal [--owner <id>]` gives `personal:<id>` scope, restricted clearance and `0700`/`0600` Unix permissions. `--attach [--as] [--group] [--kind] [--read-only]` mounts it in the resolved hub through the same validated pipeline as `pod attach`, then re-indexes. |
| `archway-kb pod attach / list / detach` | Mount, list or unmount pods; only explicit overrides are written to the hub. |
| `archway-kb connect claude\|codex\|cursor\|generic` | Prints the stdio MCP server config (`<binary> mcp --vault <vault>`) and an 8-line `AGENTS.md` / `CLAUDE.md` snippet. `--write` merges into `.mcp.json`, `.cursor/mcp.json` or `--out <file>` atomically, keeping other servers. Never writes Codex's global config. |
| `lint`, `index`, `search`, `read`, `context`, `hydrate`, `rename`, `serve`, `mcp` | Validation, indexing, retrieval, context packs, atomic rename, HTTP API and stdio MCP. |

**Vault resolution** for every command that takes `--vault`: the explicit flag, else `ARCHWAY_KB_VAULT`, else `.` when `./archway-kb.toml` exists, else `default_vault` from the user config (`ARCHWAY_KB_CONFIG`, else `$XDG_CONFIG_HOME/archway-kb/config.toml`, else `$HOME/.config/archway-kb/config.toml`; a symlinked config is refused), else `.`. Only `init --set-default` writes the user config.

---

## 7. Optional Hosted Extensions (Outside This Repository)

`archway-kb` runs fully on its own. Archway AI also operates hosted services that can sit around it; none of them ships in this repository, and none is needed to use it:

- A hosted gateway that verifies tenant OAuth/OIDC sessions and maps them to principals and `app.org_id` for the PostgreSQL 18 schema.
- A hosted console that can embed Studio (`KnowledgeStudioWorkspace`, described by `apps/studio/console-app.manifest.json`).
- Workflow and approval services that can turn proposals into Git pull requests and run scheduled hygiene and retrieval evals.
- Separate stores for live business facts, agent run history and code intelligence, kept out of the knowledge index by design.
