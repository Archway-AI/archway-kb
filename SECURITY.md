# Security Policy & Tenancy Invariants

`archway-kb` is designed fail-closed at every database, ingestion and transport boundary.

---

## Reporting a Vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub Private Vulnerability Reporting: <https://github.com/Archway-AI/archway-kb/security/advisories/new>.

- We aim to acknowledge every report within **72 hours**.
- Include the affected version or commit, the steps to reproduce, and the impact you expect. A minimal vault or request that triggers the issue helps most.
- We will keep you updated while we investigate, agree a disclosure date with you, and credit you in the advisory unless you ask us not to.

Security fixes land on `main`. There are no separately maintained release branches yet.

---

## 1. Local Server Authentication (`archway-kb serve`)

The shipped engine has no user accounts and no OAuth. Who a caller is comes from `archway-kb.toml`:

- **Principals.** Each `[[principals]]` entry names the `pods`, `scopes` and `clearance` that caller may read, plus `can_decide` and `can_debug` (both off unless set). An optional `token_sha256` holds the hex SHA-256 of a bearer token. The token itself is never stored.
- **Bearer tokens.** When any principal has `token_sha256`, every HTTP request must send `Authorization: Bearer <token>`. The server hashes the token and matches it against the configured hashes. A missing or unknown token gets `401`.
- **Loopback-only default.** With no tokens configured, `serve` binds only `127.0.0.1` or `[::1]` and exits `2` for any other address. It answers only loopback `Host` headers and refuses a foreign `Origin`. Every caller is the default principal (`default_principal`, else the local operator lens).
- **Mutations.** A foreign `Origin` can never mutate, even with tokens. Every `POST` body must be `Content-Type: application/json` (`415` otherwise). Deciding a proposal needs `can_decide`, and `POST /v1/kb/debug/search` needs `can_debug` (`403` otherwise).
- **Stdio MCP.** `archway-kb mcp` runs as the local user with the principal chosen by `--principal`, else `default_principal`, else the local lens. It opens no network port.
- **No caller-asserted scope.** No MCP tool input or HTTP body can set `org_id`, `scope` or `clearance`. They always come from the resolved principal.

Hosted deployments may put `archway-kb` behind an external gateway that verifies OAuth or OIDC claims and maps them to principals. That gateway is outside this repository.

---

## 2. PostgreSQL 18 Multi-Tenant Isolation (`packages/kb-contract/sql/`)

- **Fail-closed `FORCE ROW LEVEL SECURITY`:** Every table in `kb.*` enables and forces RLS bound to `org_id = (SELECT kb.current_org_id())`, where `kb.current_org_id()` parses `NULLIF(btrim(current_setting('app.org_id', true)), '')` strictly as a lowercase UUIDv7 and returns `NULL` on unset, empty or malformed values (producing `0` rows on read and `42501` on write).
- **Least-privilege runtime role:** Application services connect as a `NOSUPERUSER NOBYPASSRLS` role (`kb_app`, `sql/setup-kb-app-role.sql`). Schema migrations run under a separate owner role whose credentials never enter runtime environments. `REVOKE ALL FROM PUBLIC` applies to the `kb` schema, all 8 tables and all functions.
- **Composite tenant foreign keys:** All cross-table references use composite `(org_id, id)` foreign keys, so cross-tenant links fail at the constraint layer (`23503`).
- **`pg_temp` hijack defense on all functions:** Every function in `kb.*`, especially `SECURITY DEFINER` search helpers, declares `SET search_path = pg_catalog, pg_temp` (with `pg_temp` **last**) and schema-qualifies type casts (`::pg_catalog.text`, `::pg_catalog.uuid`), so a caller holding `TEMP` cannot shadow built-in types with `CREATE DOMAIN pg_temp.*`. Production deployments should also `REVOKE TEMP ON DATABASE <db> FROM PUBLIC`.
- **Session-derived tenant:** `app.org_id` is set per transaction by the trusted service from its own authenticated session, never from tool input.

The PostgreSQL 18 conformance suite that exercises these rules lives in the companion `Archway-AI/archway-content` repository (`tests/kb-pg/`).

---

## 3. Ingestion & Privacy Boundaries

- **One-strike dead-letter quarantine (`kb_ingest_quarantine`):** Malformed, oversized, secret-bearing, home-directory-path or `pod://`-violating inputs are quarantined on first failure with content hash, reason and redacted detail only. Raw payloads are never stored, and a quarantined input is never retried in a loop.
- **Home-directory paths:** Text containing a home-directory path (`/Users/<name>`, `/home/<name>`, `C:\Users\`, or a leading `~/`) fails lint as `personal_path` and is quarantined, because it leaks a machine layout and usually a name.
- **Personal scope stays in personal pods:** Only a `personal` pod may hold `scope: personal:<id>` documents, and `personal` pods are never part of a `*` lens. `archway-kb pod new --personal` creates them with `0700`/`0600` owner-only permissions on Unix.
- **Linear-time secret scanning:** Both TypeScript (`planIngest()`) and Rust (`kb-core`) scan inputs fail-closed using linear-time regular expressions (no catastrophic backtracking). Secret values are never logged or stored in quarantine metadata.
- **One-way `pod://` links by pod kind:** A link may stay inside one pod, or go from a `primary` pod to a `shared` pod. Everything else is refused fail-closed: `shared -> primary`, `shared -> shared`, `primary -> primary`, and any link into or out of a `personal` pod. Lint, indexing, `rename` and the PostgreSQL `kb_edges` triggers apply the same rule. See [docs/POD-BOUNDARIES.md](docs/POD-BOUNDARIES.md).
- **No symlinks:** Symlinks inside a vault or an attached pod are never followed.
- **Read-only pods:** A pod mounted with `read_only = true` refuses proposals, accepted decisions and renames that would write into it (`403`, CLI exit `2`).

---

## 4. Clean-Room Open-Source Rule

This repository is clean-room Apache-2.0 software. Never commit real customer records, client-confidential vault files, personal archives, `.env` files or API credentials into this repository or its test fixtures.
