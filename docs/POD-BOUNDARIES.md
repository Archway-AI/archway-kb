# Pod Boundaries (`pod://`) & Multi-Tenant Separation

**Core principle:** ownership, commercial confidentiality and client handoff are **physical directory or Git repository boundaries**, never frontmatter labels inside one shared repository. A pod is one directory holding `law/` and `evidence/`; a hub mounts many pods and composes read lenses over them.

---

## 1. Slugs are names, kinds are policy

A pod slug is any lowercase kebab-case name (`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64 bytes): `acme-agency`, `globex`, `northstar-cdp`, `shopify-docs`, `personal-sam`. The slug carries no permissions. Each mounted pod has a **kind**, and the kind decides how it may link and who sees it:

| Kind | May link to | In a `pods = ["*"]` lens? | Typical contents |
| --- | --- | :---: | --- |
| `primary` | itself, and any `shared` pod | yes | The operating company's own pod: strategy, ADRs, runbooks, and internal account overlays (SOWs, retainers, staffing, margins, pre-share drafts) |
| `shared` | itself only | yes | A client-shareable or vendor pod: brand voice, CX SOPs, order ops, help-center MDX, tracking and semantic-layer contracts |
| `personal` | itself only | **never**; a principal must name it | One person's notes, career ledger, preferences. The only kind that may hold `scope: personal:<id>` documents |

Where the kind comes from:

- **Hub-attached pods:** only the hub sets `kind`, in `[pods.<slug>]` or with `pod attach --kind`. The hub never reads `kind` from an attached pod's own `archway-kb.toml`, so a pulled repository cannot promote itself to `primary`. Without a hub `kind`, `personal` and `personal-*` mount as `personal` and every other attached pod as `shared`.
- **Local child directories of a hub:** `[pods.<slug>] kind`, else `archway` is `primary`, `personal*` is `personal`, anything else `shared`.
- **Single-pod checkouts** (`pod = "..."` at the top of `archway-kb.toml`): the top-level `kind`, else `primary` (`personal` for `personal*` slugs). `archway-kb pod new --personal` writes `kind = "personal"`.

## 2. One-way linking rule (fail-closed)

Enforced identically in TypeScript (`checkPodLink()` in `packages/kb-contract/src/pod-uri.ts`), PostgreSQL 18 (`kb.pod_link_allowed()`), SQLite CHECKs and Rust (`archway-kb lint` / `index`):

| Source kind | Target | Allowed? | Rationale |
| --- | --- | :---: | --- |
| any | same pod | **yes** | Normal internal cross-references |
| `primary` | a `shared` pod | **yes** | Internal account notes cite the canonical client spec instead of copying it |
| `shared` | `primary` | **deny** | Agency URLs, internal ids and private context never leak into a client-owned repository |
| `shared` | another `shared` pod | **deny** | No cross-client contamination |
| `primary` | another `primary` pod | **deny** | Two operating companies stay apart |
| anything | a `personal` pod, or `personal` → anything | **deny** | Personal knowledge never reaches handoff-able work |

A violating wikilink, `edges:` entry, `evidence_refs` entry or supersession link is a `pod_boundary` lint error, and indexing quarantines the document. A `scope: personal:<id>` document outside a `personal` pod is a `pod_boundary` error too.

## 3. Hub-local overrides

A pod describes itself in its own manifest, with no mention of any hub:

```toml
# globex-site/kb/archway-kb.toml
org_id = "01a2a8b7-ae4b-76cc-9482-443dce1a02c9"   # fresh UUIDv7 from `archway-kb init` / `pod new`
pod = "globex"
title = "Globex"
description = "Brand voice, offers and campaign rules"
```

The hub decides how that pod appears and behaves locally. Only the overrides you set are stored. Anything not overridden keeps following the pod's manifest each time the hub loads:

```toml
# archway-kb.toml at the hub root (no top-level `pod`)
[pods.globex]
path = "/srv/repos/globex-site"
subdir = "kb"
group = "Clients"        # hub-only display grouping
title = "Globex (client)"   # optional; wins over the pod's own title
description = "..."      # optional
kind = "shared"          # hub-only; never read from the pod
read_only = true         # refuse proposals and renames that would write here
```

| Field | Set by | Effect |
| --- | --- | --- |
| `title`, `description` | the pod's manifest, overridable by the hub | Display only |
| `group` | hub only | Display grouping, such as `Clients` or `Teams` |
| `kind` | hub only | Linking rule and `*` lens membership (section 1) |
| `read_only` | hub only | Proposals, accepted decisions and renames that would write into the pod are refused (`403` / exit `2`) |

## 4. Deployment shapes

The same binary and the same rules cover every shape below. Read lenses are composed at the read gateway (`archway-kb serve` / `mcp` with `[[principals]]` locally, Archway Connect profiles remotely), never by merging files into one repository.

**Agency hub.** The agency's own pod is `primary`; each client is a separate repository attached as `shared` and usually `read_only`.

```sh
archway-kb init agency-hub --hub --git --set-default
archway-kb pod new acme-agency ~/kb/acme-agency --attach --kind primary --git
archway-kb pod attach /srv/repos/globex-site --subdir kb --group Clients --read-only
archway-kb pod attach ../northstar-kb --as northstar-cdp --group Clients
```

`acme-agency/law/accounts/northstar.md` may cite `pod://northstar-cdp/law/refunds.md`. Nothing in `northstar-cdp` may cite `acme-agency`, and `northstar-cdp` and `globex` may never cite each other.

**Client staff and client ops bots.** A principal scoped to one pod (`pods = ["globex"]`) sees only that pod. The agency pod and personal pods are absent from its lens, and for a handed-off deployment absent from the disk and database too.

**Offline corporate laptop.** Clone only the engagement's own pod repository and run it as a single-pod vault: `archway-kb init` (or the pod's existing manifest), the BM25 lexical floor with zero model weights, and `git pull --rebase` to sync. No agency tools, billing or other clients are present.

**Personal pod.** `archway-kb pod new journal ~/kb/journal --personal --owner sam --attach` writes a pod with `scope: personal:sam`, `clearance: restricted`, owner-only `0700`/`0600` permissions on Unix, and mounts it in the hub as `personal`. It is never part of `*`; only a principal that lists `journal` by name (with `personal:sam` in `scopes` and `clearance = "restricted"`) can read it.

**Clean client handoff.** Transferring a client's knowledge is one repository (plus an optional index export). Agency hours and personal notes never lived in it, so nothing needs scrubbing.

## 5. Operator retrieval telemetry

`GET /v1/kb/telemetry/retrieval` (Studio's Retrieval → Telemetry and Event Replay) is for operators only (`can_decide = true`). It reads the org's `kb_retrieval_events` and `kb_hydrations`, so its scope differs from a normal lens read:

- **Query text is org-wide.** `zero_hit_queries`, `top_queries` and `recent_events[].query` for `kb_search`, `kb_context` and `debug_search` aggregate free-text queries from **every principal in the org**, including principals whose lens covers pods the operator cannot see. Treat search text as operator-visible. Grant `can_decide` only to people who may read every principal's questions.
- **Document identity is lens-filtered.** Every recorded chunk resolves through the operator's own lens (pods, clearance, scopes). A document outside that lens never appears in `hot_docs`, `deadwood` or `recent_events[].sections`. Its URI, title, breadcrumb and chunk text are all withheld. `hit_count` still reports how many chunks the call returned.
- **`kb_read` targets are redacted out of lens.** A `kb_read` event's query is the document reference itself (`pod://…` URI or document id). It is returned only when at least one chunk that read returned is visible to the operator. Otherwise it is `""`, and Studio shows `—`. A `pods = ["*"]` operator therefore never sees `pod://personal-…` reads unless their principal names that personal pod.
