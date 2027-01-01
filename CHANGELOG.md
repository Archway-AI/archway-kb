# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The **Closed** tab in Proposals replaces **All**. It lists accepted, declined and
  withdrawn proposals.
- Studio shows the selected collection during proposal review and distinguishes unchecked lint
  from a clean result. You can retry a failed document list from the review screen.
- Search tests restore the selected past question and move focus to the search field.
  Recent events show UTC times and stack fields when the panel is narrow.

## [0.1.0] - 2026-12-31

Initial Apache-2.0 open-source release of Archway Knowledge (`archway-kb`).

### Added

- **Single-binary Rust engine (`crates/`):** `kb-core`, `kb-store-sqlite`, `kb-server`, and `kb-cli` (`archway-kb`) with `init`, `pod`, `connect`, `lint`, `index`, `search`, `read`, `context`, `hydrate`, `rename`, `serve`, and `mcp`.
- **SQLite FTS5 index and PostgreSQL 18 contract (`packages/kb-contract`):** Minimal 8-table schema (`kb_pods`, `kb_law_documents`, `kb_law_chunks`, `kb_edges`, `kb_ingest_quarantine`, `kb_proposals`, `kb_retrieval_events`, `kb_hydrations`), Zod schemas, OpenAPI 3.1 spec, MCP JSON Schema, and PostgreSQL 18 DDL with `FORCE ROW LEVEL SECURITY` and `pg_temp` search-path guards.
- **4-tool MCP server and multi-pod isolation:** `kb_search`, `kb_read`, `kb_context`, and `kb_propose_update` over stdio MCP (`archway-kb mcp`), fail-closed `primary`, `shared`, and `personal` pod boundaries, attached external repositories, read-only mounts, and principal lenses.
- **Offline wiki migration codemods (`packages/kb-codemods`):** Deterministic, journaled Markdown migration pipeline (`normalize-lifecycle`, `repair-links-and-edges`, `split-append-logs`, `migrate-wiki-layout`, `scaffold-tldr-and-answers`, `all`, `audit-report`, `rollback`, `manifest`).
- **Browser Knowledge Studio (`apps/studio`):** Reader, interactive link graph, proposals inbox, pod manager, retrieval and principal-lens debugger, time-travel inspection, Day-0 onboarding, live SSE updates, and shared Archway Studio layout over `archway-kb serve`.
