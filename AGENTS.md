# Archway Knowledge (`archway-kb`): Contributor & Agent Guide

This guide is for human contributors and coding agents working in `Archway-AI/archway-kb`. Read [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md) and [docs/POD-BOUNDARIES.md](docs/POD-BOUNDARIES.md) before you change behavior.

## Clean-room rule

- This is an Apache-2.0 repository. Never commit client data, client-confidential fixtures, real customer or organization names, internal ticket IDs, local home-directory paths, private vault paths or raw secrets. That applies to code, docs and tests.
- Use fictional example organizations in docs and fixtures, such as `acme`, `globex` and `northstar-cdp`, and generic paths such as `~/my-vault`.

## Architecture boundaries

- Rust (`crates/kb-*`) owns parsing, linting, chunking, indexing, search, hydration and atomic rename. TypeScript (`packages/*`, `apps/studio`) owns contracts, Connect adapters and the Studio UI.
- Keep the hard budget: at most 8 SQL tables, exactly 4 knowledge MCP tools (`kb_search`, `kb_read`, `kb_context`, `kb_propose_update`), no embedded LLM daemons inside the storage engine, and fail-closed `pod://` boundary guards.
- Default retrieval pipeline: heading-section chunker, deterministic breadcrumb, FTS5/PG18 BM25 fused via RRF (`k=60`) with `voyage-4-nano` (`1024d` FP16), a max-2-chunks-per-doc cap and no reranker. The lexical-only BM25 floor works with no model weights. See [docs/RETRIEVAL.md](docs/RETRIEVAL.md).

## Workflow

- Work on a feature branch. Never push directly to `main`. A linked worktree (`git worktree add ../archway-kb-<task> -b <branch>`) keeps parallel tasks isolated.
- Do not edit `Cargo.lock` or `pnpm-lock.yaml` unless the change is a deliberate dependency update.
- Before opening a pull request, run:

```sh
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --locked
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```
