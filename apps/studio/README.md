# Archway Knowledge Studio (`@archwayai/kb-studio`)

Browser workspace over the `archway.kb.v1` HTTP contract (`packages/kb-contract/schema/openapi-kb-v1.json`). It replaces Obsidian for reading, retrieval debugging, hygiene queues and safe edits. Built on `@archwayai/ui` 0.3.0 (Warm Stone tokens) and `@archwayai/docs-ui` 1.3.0.

| Route | Screen |
| --- | --- |
| `/`, `/doc/<pod>/<lane>/<path>` | Reader: typed frontmatter chips, supersession banner, typed backlinks and outbound edges |
| `/debug` | Retrieval and Principal Lens Debugger: BM25, dense, RRF and rerank (unused by default: no reranker ships) per hit, exclusions, `hydrate` context pack |
| `/bases` | Governance Bases: six saved hygiene queues on `DsDataTable` |
| `/edit/<pod>/<lane>/<path>` | Safe Editor (CodeMirror 6, live schema lint) and Atomic Rename dry run |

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

Every request and response is parsed with the `@archwayai/kb-contract` Zod schemas (`src/kb/client.ts`). Edits and renames never write: they file `kb_propose_update` proposals, and the Rust engine applies them.

Three routes Studio needs are not in the frozen contract. They live in `src/kb/gaps.ts`:

- `GET /v1/kb/docs`: the document index with body-derived hygiene facts. A server without it gets an explanatory empty state, not a crash.
- `GET /v1/kb/docs/{id}/raw`: the exact source file, so the editor keeps frontmatter `edges:` and empty headings. A server without it gets Markdown rebuilt from sections and outbound graph edges, with a banner that says so.
- `POST /v1/kb/rename/preview`: the engine's read-only rename plan. A server without it gets Studio's own plan from `graph` and `docs/{id}` reads, which resolves `pod://` URIs, bare stems, aliases, table-escaped pipes, headings and lane-relative paths.

## Embedding in a host app (optional)

`import { KnowledgeStudioWorkspace } from '@archwayai/kb-studio'` renders any screen without chrome or auth, for a host application that supplies its own shell and sign-in. `console-app.manifest.json` describes Studio to an optional hosted console (`archway.console-app.v1`, tier 1, `storeScope: "optional"`). That console is outside this repository, and standalone Studio does not need it.
