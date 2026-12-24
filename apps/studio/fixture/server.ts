// Local archway.kb.v1 fixture server: every route in openapi-kb-v1.json plus the draft routes in
// src/kb/gaps.ts, over 1,500 synthetic documents. Requests are parsed with the contract's schemas;
// a bad body gets the contract's KbError shape.
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import {
  DebugSearchRequest,
  KB_CONTRACT_VERSION,
  KbContextInput,
  KbProposeUpdateInput,
  KbSearchInput,
  ProposalDecision,
  Uuidv7,
  type KbDocumentMeta,
  type KbProposal,
} from '@archwayai/kb-contract'
import type { z } from 'zod'
import { generateFixture, uuidv7, type Fixture } from './generate.ts'
import { buildIndex, clampLens, exclusionReason, search } from './search.ts'
import { KbRenamePreviewRequest } from '../src/kb/gaps.ts'
import { LENS_PRESETS } from '../src/kb/lenses.ts'
import { estimateTokens } from '../src/kb/markdown.ts'
import { rewriteLine, validateRenameTarget } from '../src/kb/rename.ts'

type Json = Record<string, unknown>
type Handler = (req: { method: string; path: string; query: URLSearchParams; body: unknown }) => { status: number; body: Json }

const SESSION = LENS_PRESETS[0].lens

/** Whether the session may see a document at all. Lifecycle and validity hide it from search, not from reads. */
const inView = (meta: KbDocumentMeta) => {
  const why = exclusionReason(meta, SESSION, 0)
  return why !== 'clearance' && why !== 'scope'
}

class HttpError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value)
  if (!r.success) throw new HttpError(400, 'invalid_request', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '))
  return r.data
}

export function createFixtureHandler(fx: Fixture = generateFixture()): Handler {
  const index = buildIndex(fx)
  const proposals: z.infer<typeof KbProposal>[] = []
  const now = () => new Date().toISOString()
  const ok = (body: Json, status = 200) => ({ status, body: { contract: KB_CONTRACT_VERSION, ...body } })
  const docOr404 = (id: string) => {
    const doc = fx.byId.get(parse(Uuidv7, id))
    if (!doc) throw new HttpError(404, 'not_found', 'No document with that id in your view.')
    return doc
  }

  const routes: Array<[string, RegExp, (m: RegExpExecArray, r: Parameters<Handler>[0]) => ReturnType<Handler>]> = [
    ['GET', /^\/v1\/kb\/bases$/, () => ok({ bases: fx.bases })],
    ['GET', /^\/v1\/kb\/docs$/, () => ok({ docs: fx.docs.map((d) => d.index) })],
    [
      'GET',
      /^\/v1\/kb\/docs\/([^/]+)$/,
      (m) => {
        const doc = docOr404(decodeURIComponent(m[1] ?? ''))
        return ok({
          uri: doc.uri,
          document: doc.meta,
          sections: doc.chunks.map((c) => ({ chunk_id: c.chunk_id, ord: c.ord, breadcrumb: c.breadcrumb, anchor: c.anchor, body: c.body })),
        })
      },
    ],
    [
      'GET',
      /^\/v1\/kb\/docs\/([^/]+)\/raw$/,
      (m) => {
        const doc = docOr404(decodeURIComponent(m[1] ?? ''))
        return ok({ id: doc.meta.id, uri: doc.uri, content_sha256: createHash('sha256').update(doc.source).digest('hex'), markdown: doc.source })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/rename\/preview$/,
      (_m, r) => {
        const { from_uri, to_uri } = parse(KbRenamePreviewRequest, r.body)
        const from = fx.byUri.get(from_uri)
        if (!from || !inView(from.meta)) throw new HttpError(404, 'not_found', 'No document at that URI in your view.')
        const error = validateRenameTarget(from_uri, to_uri, new Set(fx.byUri.keys()))
        if (error) throw new HttpError(400, 'invalid_request', error)
        const changes: Json[] = []
        let total = 0
        for (const doc of fx.docs) {
          if (!inView(doc.meta)) continue
          doc.source.split('\n').forEach((before, i) => {
            const { after, count } = rewriteLine(before, from_uri, to_uri, doc.uri)
            if (count === 0) return
            total += count
            changes.push({ uri: doc.uri, title: doc.meta.title, line: i + 1, before, after })
          })
        }
        return ok({ from_uri, to_uri, total_rewrites: total, affected_files: new Set(changes.map((c) => c.uri)).size, changes })
      },
    ],
    [
      'GET',
      /^\/v1\/kb\/graph\/([^/]+)$/,
      (m, r) => {
        const root = docOr404(decodeURIComponent(m[1] ?? ''))
        const depth = Math.min(3, Math.max(1, Number(r.query.get('depth') ?? 1) || 1))
        const seen = new Set([root.uri])
        let frontier = [root.uri]
        const edges = new Map<string, (typeof fx.edges)[number]>()
        for (let d = 0; d < depth; d++) {
          const next: string[] = []
          for (const e of fx.edges) {
            if (!frontier.includes(e.src_uri) && !frontier.includes(e.dst_uri)) continue
            edges.set(`${e.src_uri}>${e.dst_uri}>${e.kind}`, e)
            for (const u of [e.src_uri, e.dst_uri]) {
              if (seen.has(u)) continue
              seen.add(u)
              next.push(u)
            }
          }
          frontier = next
        }
        const nodes = [...seen].map((u) => fx.byUri.get(u)).filter((d) => d !== undefined)
        return ok({
          root: root.meta.id,
          nodes: nodes.map((d) => ({ id: d.meta.id, uri: d.uri, title: d.meta.title, lane: d.meta.lane, lifecycle: d.meta.lifecycle })),
          edges: [...edges.values()],
        })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/search$/,
      (_m, r) => {
        const input = parse(KbSearchInput, r.body)
        const { hits } = search(index, input, SESSION)
        return ok({ as_of: now(), hits: hits.map(({ stages: _s, ...h }) => h) })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/debug\/search$/,
      (_m, r) => {
        const input = parse(DebugSearchRequest, r.body)
        const lens = clampLens(input.lens ?? SESSION, SESSION)
        return ok({ as_of: now(), lens, ...search(index, input, lens) })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/hydrate$/,
      (_m, r) => {
        const input = parse(KbContextInput, r.body)
        const items: Json[] = []
        let used = 0
        const take = (doc: (typeof fx.docs)[number], chunk: (typeof fx.docs)[number]['chunks'][number], why: string) => {
          if (items.some((i) => i.chunk_id === chunk.chunk_id)) return
          const cost = estimateTokens(chunk.body)
          if (used + cost > input.token_budget) return
          used += cost
          items.push({ document_id: doc.meta.id, chunk_id: chunk.chunk_id, uri: doc.uri, breadcrumb: chunk.breadcrumb, lane: doc.meta.lane, text: chunk.body, why })
        }
        for (const c of input.governs_contracts ?? []) {
          for (const doc of fx.docs) if (doc.meta.lifecycle === 'active' && doc.meta.governs_contracts.includes(c) && doc.chunks[0]) take(doc, doc.chunks[0], 'governs_contract')
        }
        for (const hit of search(index, { query: input.task, intent: input.intent, limit: 50 }, SESSION).hits) {
          const doc = fx.byId.get(hit.document_id)
          const chunk = doc?.chunks.find((c) => c.chunk_id === hit.chunk_id)
          if (doc && chunk) take(doc, chunk, 'search')
        }
        return ok({ hydration_id: uuidv7(0x003, Date.now() % 1e9), as_of: now(), token_budget: input.token_budget, tokens_used: used, items })
      },
    ],
    [
      'GET',
      /^\/v1\/kb\/proposals$/,
      (_m, r) => {
        const status = r.query.get('status')
        return ok({ proposals: proposals.filter((p) => !status || p.status === status), next_cursor: null })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/proposals$/,
      (_m, r) => {
        const input = parse(KbProposeUpdateInput, r.body)
        const target = input.target ? (input.target.startsWith('pod://') ? fx.byUri.get(input.target) : fx.byId.get(input.target)) : undefined
        if (input.target && !target) throw new HttpError(404, 'not_found', 'Target document is not in your view.')
        const id = uuidv7(0x004, proposals.length)
        proposals.push({
          id,
          target_document_id: target?.meta.id ?? null,
          proposed_by: SESSION.principal,
          title: input.title ?? null,
          proposed_markdown: input.proposed_markdown,
          rationale: input.rationale,
          evidence_refs: input.evidence_refs,
          status: 'open',
          decline_code: null,
          decided_by: null,
          decided_at: null,
          created_at: now(),
        })
        return ok({ proposal_id: id, status: 'open', decline_code: null }, 201)
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/proposals\/([^/]+)\/decision$/,
      (m, r) => {
        const decision = parse(ProposalDecision, r.body)
        const p = proposals.find((x) => x.id === m[1])
        if (!p) throw new HttpError(404, 'not_found', 'No such proposal.')
        Object.assign(p, {
          status: decision.decision === 'accept' ? 'accepted' : 'declined',
          decline_code: decision.decision === 'decline' ? decision.decline_code : null,
          decided_by: SESSION.principal,
          decided_at: now(),
        })
        return ok({ proposal_id: p.id, status: p.status, decline_code: p.decline_code })
      },
    ],
  ]

  return (req) => {
    try {
      for (const [method, re, fn] of routes) {
        const m = re.exec(req.path)
        if (m && method === req.method) return fn(m, req)
      }
      throw new HttpError(404, 'not_found', `No route for ${req.method} ${req.path}.`)
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: { code: e.code, message: e.message } } }
      return { status: 500, body: { error: { code: 'internal', message: 'Fixture server error.' } } }
    }
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > 1_048_576) throw new HttpError(400, 'too_large', 'Body over 1 MB.')
    chunks.push(c as Buffer)
  }
  if (chunks.length === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body is not JSON.')
  }
}

export function startFixtureServer(port = Number(process.env.KB_FIXTURE_PORT ?? 4111), host = '127.0.0.1') {
  const fx = generateFixture()
  const handleCount = fx.docs.length
  const handle = createFixtureHandler(fx)
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    let out: ReturnType<Handler>
    try {
      out = handle({ method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, body: await readBody(req) })
    } catch (e) {
      out = e instanceof HttpError ? { status: e.status, body: { error: { code: e.code, message: e.message } } } : { status: 500, body: { error: { code: 'internal', message: 'Fixture server error.' } } }
    }
    res.writeHead(out.status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    res.end(JSON.stringify(out.body))
  })
  server.listen(port, host, () => console.log(`kb fixture: ${handleCount} synthetic documents on http://${host}:${port}`))
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) startFixtureServer()
