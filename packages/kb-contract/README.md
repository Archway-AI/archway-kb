# @archwayai/kb-contract

The `archway.kb.v1` contract. One source for every service that reads or writes the Archway knowledge base.

| File | What it is |
| --- | --- |
| `src/envelope.ts` | Zod schema for document metadata (`KbDocumentMeta`) and its enums. |
| `src/pod-uri.ts` | `pod://<pod>/<law\|evidence>/<path>` parser and the one-way boundary guard. |
| `src/ingest.ts` | `planIngest()`: accept, quarantine once, or skip a payload that already failed. |
| `src/chunks.ts` | H1 > H2 > H3 section chunker with a deterministic breadcrumb and anchor. |
| `src/tools.ts` | MCP tool and HTTP request and response schemas. |
| `schema/*.json` | Generated JSON Schema, MCP tool descriptors and OpenAPI 3.1. Do not edit by hand. |
| `sql/0001_kb_core.sql` | PostgreSQL 18 core schema: 8 tables, `FORCE ROW LEVEL SECURITY`, `uuidv7()`, `tsvector`, `pg_trgm`. |
| `sql/0002_kb_optional_halfvec.sql` | Optional `halfvec(1024)` + HNSW on law chunks. Does nothing without pgvector. |
| `sql/setup-kb-app-role.sql` | `kb_app`: a `NOSUPERUSER NOBYPASSRLS` runtime role with least privilege. |
| `sql/sqlite_kb_core.sql` | SQLite mirror with FTS5 (porter and trigram). `sqlite_kb_optional_vec0.sql` adds sqlite-vec. |
| `fixtures/boundary-cases.json` | URI and link verdicts every implementation must reproduce. |

## Pod boundary

A pod slug is any lowercase name: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64 characters (`globex`, `northstar-cdp`, `acme`, and the older `archway`, `client-acme`, `personal-sam`). A slug carries no kind. The hub that mounts a pod assigns its `kind`: `primary` (the hub's own pod), `shared`, or `personal`. A pod nobody assigned gets `inferPodKind()`: `archway` is primary, `personal` and `personal-*` are personal, everything else is shared.

A link may stay inside one pod, or go from a `primary` pod to a `shared` pod. Every other direction is rejected: shared to primary, shared to shared, primary to primary, and anything into or out of a personal pod. `podLinkAllowed()`, `checkPodLink(src, dst, kinds?)` and the SQL function `kb.pod_link_allowed()` apply the same rule. `kb_pods.kind` stores the assigned kind. `kb_edges` checks URI syntax in a CHECK and the boundary in `BEFORE INSERT` and `BEFORE UPDATE` triggers that look each pod's kind up in `kb_pods`, inferring it for a pod that is not mounted. PostgreSQL also derives an edge's source URI from the stored document, so a writer cannot forge it.

## Tenancy

Every table has `org_id` and one policy: `org_id = kb.current_org_id()`, read from `app.org_id`. An unset, blank or malformed value matches no rows. Set it per transaction:

```sql
SET LOCAL app.org_id = '019b4a2e-0000-7000-8000-00000000000a';
```

Caller identity, scopes and clearance come from the authenticated session. No tool input can widen them.

## Search

`kb.search_chunks(query, intent, as_of, max_clearance, scopes, max_results, pod_ids, doc_types)` is the one hybrid retrieval query: `ts_rank_cd` over `tsv` and trigram similarity over `breadcrumb`, fused by reciprocal rank (k = 60). It returns chunk ids, document ids and per-arm ranks, never text.

Under RLS, PostgreSQL will not use a GIN index for `@@` or `<%`, because those operators are not `LEAKPROOF`. So the function is `SECURITY DEFINER` and owned by `kb_search`: a `NOLOGIN BYPASSRLS` role with column grants on ids, filter columns, `tsv` and `breadcrumb` only. The function filters on `kb.current_org_id()` itself and returns nothing when `app.org_id` is unset. Read the matching text through the RLS-protected tables.

## Commands

Run from the repository root:

```sh
pnpm --filter @archwayai/kb-contract generate    # rewrite schema/*.json from the Zod source
pnpm --filter @archwayai/kb-contract typecheck   # tsc --noEmit (also part of root `pnpm typecheck`)
cargo test --locked                              # Rust engine tests, which apply sql/sqlite_*.sql verbatim and validate schema/*.json
```

The TypeScript drift checks that compare this contract with its consumers run under root `pnpm test` (for example `packages/kb-codemods/test/contract-parity.test.ts`).

The PostgreSQL 18 `FORCE ROW LEVEL SECURITY` conformance and benchmark suite for `sql/0001_kb_core.sql` is not part of this repository. It lives in the companion `Archway-AI/archway-content` repository under `tests/kb-pg/`.
