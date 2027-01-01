# Archway Knowledge Studio (`@archwayai/kb-studio`)

Use Studio to read documents, review proposed edits and see what agents retrieved.
Studio uses the [archway.kb.v1 HTTP contract](../../packages/kb-contract/schema/openapi-kb-v1.json),
`@archwayai/ui` 0.15.0 and `@archwayai/docs-ui` 1.3.0.

| Route | Screen |
| --- | --- |
| `/` | Home: pod grid, attention strip, health tiles, recent changes (bursts collapsed) and browse by type |
| `/library` | Library: every document with lifecycle tabs and pod, lane, type and sort filters; a tree in the rail |
| `/doc/<pod>/<lane>/<path>` | Document: properties, supersession banner, one rail with contents, typed backlinks, outbound edges and a 1-hop local graph |
| `/new` | New document: pick pod, lane, type and folder, see the `pod://` URI, and file it as a proposal with no target |
| `/graph`, `/graph?focus=<uri>` | Graph: the whole-vault link graph on a Canvas force layout, clustered and colored by pod, with pod, lane, edge-kind and orphan filters, search, and an inspector |
| `/proposals` | [Review a proposal](#review-a-proposal) using status tabs, a line diff, **Approve change** or **Approve new document**, **Decline** with one of five reasons, and **Load more** |
| `/health` | Health: saved hygiene queues plus orphans on `DsDataTable` (`/bases` redirects here) |
| `/retrieval` | Retrieval: BM25, dense, RRF and rerank (unused by default: no reranker ships) per hit, exclusions, a pinned focus document and the `hydrate` context pack (`/debug` redirects here) |
| `/pods` | Pods & settings: mounted pods with kind, origin and counts; for operators, re-index, attach and detach, plus copy-ready MCP snippets for Claude Code, Codex and Cursor |
| `/edit/<pod>/<lane>/<path>` | Safe Editor (CodeMirror 6, live schema lint) and Atomic Rename dry run |

Press `⌘K` (or `/`) anywhere to search documents, sections and actions. `?` lists the other shortcuts. Studio follows the system theme until you pick light or dark; the choice is stored as `ks:theme`. A live event stream (`GET /v1/kb/events`) refreshes proposals and the index when anyone changes them.

## Review a proposal

Open **Proposals** and choose a collection to see changes to documents in that collection.
Choose **All collections** to include new documents and proposals whose target cannot be found.
If the document list fails to load, choose **Try again**. Studio keeps your selection and
returns keyboard focus to the collection picker. Wait for the document list to load
before relying on the counts. For accepted, declined and withdrawn proposals, choose
**Closed**. This tab was previously called **All**.

Check the lint status beside the proposal and the approval control. **Lint not checked**
means Studio has no result. The check needs the document list and a location for the
proposed change. If the warning remains after the list loads, check whether the target
document exists or the proposal specifies a location for a new document.

If the document changed after filing, compare both versions before you decide.
Applying the proposal can overwrite other edits. With decision access, choose
**Approve change** for an existing document or **Approve new document** for a new one.
To decline, choose **Decline** and select a reason.

Approval records the decision. A person must still edit or create the Markdown file
through the collection’s [usual Git review](../../ARCHITECTURE.md). The next index
refresh picks up the reviewed change.

In the [sample demo](#run), approval updates an existing sample document immediately.
A person must still apply a new document. The demo leaves your Markdown files unchanged.

## Revisit a search

Open **Search tests** and choose **Past questions**. Under **Recent events**, select a
question to inspect the sections returned at the time. Event times use UTC.

Choose **Try this question** to return to **Results** with that question in the search
field. This replaces any text you typed there without submitting. Results can change as
the collection changes. Document reads and events with no question have no replay button.

### Surface rule

The page is `data-ds-surface="app"`: Instrument Sans 600 titles and tabular figures. Only two reading containers are `data-ds-surface="docs"` and may set Instrument Serif: the Home intro and hub section titles, and the document title. Document body headings stay Instrument Sans 600, and the property list inside a document is `app` again. Geist Mono is for code, `pod://` URIs, ids, hashes, edge verbs and diffs. Keep new screens on `app`.

## Run

```sh
pnpm dev:demo                                 # synthetic 1,500-doc fixture on :4111 + Studio on 127.0.0.1:4110
KB_API_URL=http://127.0.0.1:7317 pnpm dev     # against `archway-kb serve` (default 127.0.0.1:7317)
pnpm build && pnpm start:demo                 # production build against the fixture
KB_FIXTURE_PORT=48191 STUDIO_PORT=48190 pnpm start:demo   # same, on other ports
pnpm e2e                                      # live headless Chromium scenarios (needs start:demo running)
pnpm check:runtime-api-url                    # proves the build reads KB_API_URL at runtime (needs pnpm build)
```

Studio calls only `/v1/kb/*`. The route handler `src/app/v1/kb/[...path]/route.ts` proxies those paths to `KB_API_URL`, so the browser stays same-origin.

`KB_API_URL` is read on every request, not at build time. Build once, then set it when you start the server: `KB_API_URL=https://kb.example pnpm start`.

- In production (`next start`), an unset or non-http(s) `KB_API_URL` makes `/v1/kb/*` answer `503` and `/readyz` answer `503`. Studio never falls back to a default server.
- In `next dev`, an unset `KB_API_URL` means `http://127.0.0.1:4111`, the fixture.
- The proxy forwards `Accept`, `Authorization`, `Content-Type` and `Last-Event-ID`, and nothing else, so browser cookies stay in the browser. It streams responses, including event streams, and marks every response `Cache-Control: no-store`.
- It rejects any path segment that decodes to `.`, `..` or a slash with `400`.

`/healthz` answers `200` while the process runs. `/readyz` answers `200` once `KB_API_URL` is set; it does not call the API.

## Contract

Every request and response is parsed with the `@archwayai/kb-contract` Zod schemas (`src/kb/client.ts`). Studio files edits and renames as `kb_propose_update` proposals. [Approval](#review-a-proposal) alone does not edit or rename a Markdown file.

Studio also uses `POST /v1/kb/proposals/{id}/decision` from the contract, and these routes that are not in it yet, listed in `KB_GAP_ROUTES` in `src/kb/gaps.ts`: `GET /v1/kb/graph`, `GET /v1/kb/pods`, `POST /v1/kb/pods/attach`, `POST /v1/kb/pods/detach`, `POST /v1/kb/index` and `GET /v1/kb/connect`. A server without one gets an explanatory state on that screen.

Three routes Studio needs were drafted here first and are now in the contract. Their schemas live in `src/kb/gaps.ts`:

- `GET /v1/kb/docs`: the document index with body-derived hygiene facts. A server without it gets an explanatory empty state, not a crash.
- `GET /v1/kb/docs/{id}/raw`: the exact source file, so the editor keeps frontmatter `edges:` and empty headings. A server without it gets Markdown rebuilt from sections and outbound graph edges, with a banner that says so.
- `POST /v1/kb/rename/preview`: the engine's read-only rename plan. A server without it gets Studio's own plan from `graph` and `docs/{id}` reads, which resolves `pod://` URIs, bare stems, aliases, table-escaped pipes, headings and lane-relative paths.

## Embedding in a host app (optional)

`import { KnowledgeStudioWorkspace } from '@archwayai/kb-studio'` renders any screen without a rail or auth, for a host application that supplies its own shell and sign-in. Pass `view` (or `parseStudioPath(pathname, search)`), `search`, `navigate` for the host router, `chrome: 'none' | 'header'`, a host-controlled `mode` (`light` or `dark`; Studio then never stores or applies a theme) and `onAgentContext` to render the agent surface yourself (`KnowledgeAgentPanel` is exported for hosts that do not). `knowledgeNav({ openProposals, docCount })` returns the navigation groups for the host's own rail, and `studioPath(view)` builds links. `console-app.manifest.json` describes Studio to an optional hosted console (`archway.console-app.v1`, tier 1, `storeScope: "optional"`). That console is outside this repository, and standalone Studio does not need it.
