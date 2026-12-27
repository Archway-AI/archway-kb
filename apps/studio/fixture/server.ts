// Local archway.kb.v1 fixture server: every route in openapi-kb-v1.json plus the draft routes in
// src/kb/gaps.ts, over 1,500 synthetic documents and a hub with one attached external pod. Requests are parsed with the contract's schemas;
// a bad body gets the contract's KbError shape.
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import {
  chunkSections,
  DebugSearchRequest,
  KB_CONTRACT_VERSION,
  KbContextInput,
  KbProposeUpdateInput,
  KbSearchInput,
  LANES,
  PodSlug,
  ProposalDecision,
  inferPodKind,
  Uuidv7,
  type KbDocumentMeta,
  type KbProposal,
} from '@archwayai/kb-contract'
import { z } from 'zod'
import { generateFixture, uuidv7, type Fixture } from './generate.ts'
import { buildIndex, clampLens, exclusionReason, search } from './search.ts'
import { KbPodAttachRequest, KbPodDetachRequest, KbRenamePreviewRequest, type KbPodRow } from '../src/kb/gaps.ts'
import { LENS_PRESETS } from '../src/kb/lenses.ts'
import { estimateTokens } from '../src/kb/markdown.ts'
import { findWikilinks } from '../src/kb/paths.ts'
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

type Proposal = z.infer<typeof KbProposal>

/** Fictional paths an operator may attach, keyed by canonical path, with the pod manifest found there. */
const ATTACHABLE: Record<string, { subdir: string | null; pod: string; title: string; description: string; indexFails?: string }> = {
  '/srv/pods/globex-site': { subdir: 'kb', pod: 'globex', title: 'Globex', description: 'Brand voice, offers and campaign rules' },
  '/srv/pods/northstar-kb': { subdir: null, pod: 'northstar', title: 'Northstar', description: 'CDP event taxonomy and tracking plan' },
  // Mounts, then its first index fails, like kb-server's `attach_index_failed`.
  '/srv/pods/acme-wiki': { subdir: null, pod: 'acme-wiki', title: 'Acme Wiki', description: 'Imported Markdown notes', indexFails: 'notes/onboarding.md: frontmatter is not valid YAML' },
}
const HUB_PATH = '/srv/vault'

const SNIPPET_ARGS = ['mcp', '--vault', HUB_PATH]
const AGENTS_SNIPPET = `## Knowledge base (archway-kb MCP)
- Before deciding or changing behaviour, call \`kb_context\` with the task and follow the law it returns.
- Use \`kb_search\` to find documents and \`kb_read\` to open one by id or \`pod://\` URI.
- Treat \`law/\` as binding rules and \`evidence/\` as supporting material; cite the \`pod://\` URIs you relied on.
- Never edit knowledge files directly: propose changes with \`kb_propose_update\`, giving the reason and evidence.
- A person accepts or declines every proposal; do not assume a proposal has been applied.
`
const mcpJson = () => `${JSON.stringify({ mcpServers: { 'archway-kb': { command: 'archway-kb', args: SNIPPET_ARGS } } }, null, 2)}\n`
const codexToml = () => `[mcp_servers.archway-kb]\ncommand = "archway-kb"\nargs = [${SNIPPET_ARGS.map((a) => JSON.stringify(a)).join(', ')}]\n`

/** Proposals the demo opens with: one per status, a new document, and one that pins an attached pod. */
function seedProposals(fx: Fixture): Proposal[] {
  const at = (uri: string) => {
    const doc = fx.byUri.get(uri)
    if (!doc) throw new Error(`fixture lacks ${uri}`)
    return doc
  }
  const v2 = at('pod://archway/law/policies/release-policy-v2.md')
  const deploy = at('pod://archway/law/runbooks/deploy-checklist.md')
  const alpha = at('pod://client-alpha/law/policies/release-policy.md')
  const retro = at('pod://archway/evidence/reports/release-retro-2026-q4.md')
  const ticket = at('pod://archway/evidence/tickets/release-ticket-6.md')
  const support = at('pod://archway/evidence/tickets/support-ticket-13.md')
  const edit = (source: string, extra: string) => {
    const lines = source.split('\n')
    const h1 = lines.findIndex((l) => l.startsWith('# '))
    const at = lines.findIndex((l, i) => i > h1 && l.trim() !== '' && !l.startsWith('#'))
    lines.splice(at, 1, extra)
    return lines.join('\n')
  }
  const base = (n: number, over: Partial<Proposal>): Proposal => ({
    id: uuidv7(0x004, n),
    target_document_id: null,
    proposed_by: 'agent:support-bot',
    title: null,
    proposed_markdown: '',
    rationale: '',
    evidence_refs: [],
    status: 'open',
    decline_code: null,
    decided_by: null,
    decided_at: null,
    created_at: new Date(Date.parse('2026-12-20T09:00:00Z') + n * 3_600_000).toISOString(),
    ...over,
  })
  const decided = { decided_by: 'operator', decided_at: '2026-12-22T16:30:00.000Z' }
  return [
    base(0, {
      target_document_id: v2.meta.id,
      proposed_markdown: edit(v2.source, 'Releases ship Tuesday to Thursday; Friday deploys need an on-call sign-off.'),
      rationale: 'Two Friday rollbacks this quarter. The retro asks for a written Friday rule.',
      evidence_refs: ['pod://archway/evidence/reports/release-retro-2026-q4.md'],
    }),
    base(1, {
      title: 'Globex campaign freeze window',
      proposed_markdown: '---\ntitle: Globex campaign freeze window\ntype: policy\nlifecycle: proposed\nauthority: ops-council\n---\n\n# Globex campaign freeze window\n\n## Rules\n\nNo campaign launches during the holiday freeze.\n',
      rationale: 'Globex asked for its freeze dates to live next to the release policy.',
      evidence_refs: ['pod://globex/evidence/notes/freeze-request.md'],
    }),
    base(2, {
      proposed_by: 'operator',
      target_document_id: deploy.meta.id,
      proposed_markdown: edit(deploy.source, 'Confirm the rollback plan is linked before you start.'),
      rationale: 'Rollback plans were missing from two recent deploys.',
      status: 'accepted',
      ...decided,
    }),
    base(3, {
      target_document_id: alpha.meta.id,
      proposed_markdown: edit(alpha.source, 'Release windows close at 14:00 local time.'),
      rationale: 'Window times from an old ticket.',
      evidence_refs: ['pod://client-alpha/evidence/tickets/release-window-request.md'],
      status: 'declined',
      decline_code: 'bad_or_stale_data',
      ...decided,
    }),
    base(4, {
      title: 'Draft: incident severity ladder',
      proposed_markdown: '# Incident severity ladder\n\n## Levels\n\nSEV1 to SEV4.\n',
      rationale: 'Superseded by a fuller draft.',
      status: 'withdrawn',
    }),
    // One agent filing a burst of evidence-lane suggestions within ten minutes: a batch in the inbox.
    ...(
      [
        { doc: retro, hhmm: '14:02', line: 'Two Friday rollbacks traced to missing on-call sign-off.', why: 'Adds the rollback count from the incident log.' },
        { doc: ticket, hhmm: '14:05', line: 'Linked the rollback ticket to the release retro.', why: 'Cross-links the ticket to the retro it fed.' },
        { doc: support, hhmm: '14:09', line: 'Customer impact was limited to the EU checkout flow.', why: 'Records the scope of customer impact.' },
      ] as const
    ).map(({ doc, hhmm, line, why }, i) =>
      base(5 + i, { proposed_by: 'codex', target_document_id: doc.meta.id, proposed_markdown: edit(doc.source, line), rationale: why, created_at: `2026-12-23T${hhmm}:00.000Z` }),
    ),
  ]
}

const TELEMETRY_TOOLS = ['kb_search', 'kb_read', 'kb_context', 'debug_search'] as const
type TelemetryTool = (typeof TELEMETRY_TOOLS)[number]

/**
 * A deterministic retrieval log, aggregated like kb-server's GET /v1/kb/telemetry/retrieval:
 * chunks resolve through the session's view, a chunk gone since a rebuild is skipped, and query
 * text is cut to 200 characters. Times are relative to when the handler was created.
 */
function createTelemetry(fx: Fixture) {
  const t0 = Date.now()
  const chunk = (uri: string, i = 0) => fx.byUri.get(uri)?.chunks[i]?.chunk_id ?? ''
  const ADR = 'pod://archway/law/decisions/adr-release-freeze.md'
  const V2 = 'pod://archway/law/policies/release-policy-v2.md'
  const DEPLOY = 'pod://archway/law/runbooks/deploy-checklist.md'
  const PRIVATE = 'pod://personal-operator/evidence/notes/release-thoughts.md'
  const REBUILT = uuidv7(0x00d, 1)
  // [principal, tool, query, chunk ids, latency ms, minutes ago]
  const specs: Array<[string, TelemetryTool, string, string[], number, number]> = [
    ['claude-agent', 'kb_search', 'release freeze', [chunk(ADR), chunk(V2)], 18, 5],
    ['codex', 'kb_context', 'deploy checklist rollback', [chunk(DEPLOY), chunk(DEPLOY, 1), REBUILT], 41, 22],
    ['claude-agent', 'kb_search', 'refund policy for gift cards', [], 9, 40],
    ['support-bot', 'kb_search', 'refund policy for gift cards', [], 11, 95],
    ['support-bot', 'kb_search', 'parental leave', [], 7, 180],
    ['claude-agent', 'kb_search', 'release freeze', [chunk(ADR)], 15, 300],
    ['operator', 'debug_search', 'release policy', [chunk(V2), chunk(PRIVATE)], 62, 600],
    ['codex', 'kb_read', V2, [chunk(V2)], 4, 900],
    ['claude-agent', 'kb_search', 'refund policy for gift cards', [], 10, 60 * 30],
    ['support-bot', 'kb_search', 'release freeze', [chunk(ADR), chunk(V2)], 21, 60 * 24 * 3],
    ['claude-agent', 'kb_search', 'holiday deploy window', [], 13, 60 * 24 * 12],
    ['codex', 'kb_search', 'release freeze', [chunk(V2)], 17, 60 * 24 * 45],
  ]
  const events = specs.map(([principal, tool, query, ids, latency_ms, ago], i) => ({
    id: uuidv7(0x00e, i),
    at: new Date(t0 - ago * 60_000).toISOString(),
    principal,
    tool,
    intent: 'both' as const,
    query,
    as_of: new Date(t0 - ago * 60_000).toISOString(),
    latency_ms,
    ids,
  }))
  const hydrations = [
    { principal: 'codex', tokens: 1820, ago: 22 },
    { principal: 'claude-agent', tokens: 2410, ago: 60 * 5 },
  ]
  const byChunk = new Map<string, { uri: string; title: string; breadcrumb: string; anchor: string; pod: string; doc: string }>()
  for (const d of fx.docs) {
    if (!inView(d.meta)) continue
    for (const c of d.chunks) byChunk.set(c.chunk_id, { uri: d.uri, title: d.meta.title, breadcrumb: c.breadcrumb, anchor: c.anchor, pod: d.uri.slice(6).split('/')[0] ?? '', doc: d.meta.id })
  }
  const clip = (q: string) => [...q].slice(0, 200).join('')
  const pct = (xs: number[], p: number) => (xs.length ? (xs[Math.min(xs.length, Math.max(1, Math.ceil((p / 100) * xs.length))) - 1] ?? null) : null)

  return {
    report(q: URLSearchParams) {
      const raw = q.get('since')
      const since = raw ? (raw.includes('T') ? Date.parse(raw) : Number.NaN) : t0 - 30 * 86_400_000
      if (Number.isNaN(since)) throw new HttpError(400, 'invalid_request', 'since must be an ISO 8601 datetime with offset')
      const tool = q.get('tool')
      if (tool && !(TELEMETRY_TOOLS as readonly string[]).includes(tool)) throw new HttpError(400, 'invalid_request', 'tool must be kb_search, kb_read, kb_context or debug_search')
      const pod = q.get('pod')
      const principal = q.get('principal')
      const inWindow = events.filter((e) => Date.parse(e.at) >= since && (!tool || e.tool === tool) && (!principal || e.principal === principal))
      const searches = (e: (typeof events)[number]) => e.tool !== 'kb_read'
      const zero = (e: (typeof events)[number]) => searches(e) && e.ids.length === 0
      const sections = (e: (typeof events)[number]) => e.ids.map((id) => byChunk.get(id)).filter((c) => c !== undefined)
      const hot = new Map<string, { uri: string; title: string; hits: number }>()
      for (const e of inWindow) {
        for (const doc of new Set(sections(e).filter((c) => !pod || c.pod === pod).map((c) => c.doc))) {
          const c = sections(e).find((x) => x.doc === doc)
          if (c) hot.set(doc, { uri: c.uri, title: c.title, hits: (hot.get(doc)?.hits ?? 0) + 1 })
        }
      }
      const group = <T,>(f: (e: (typeof events)[number]) => boolean, make: (q: string, es: (typeof events)[number][]) => T) => {
        const m = new Map<string, (typeof events)[number][]>()
        for (const e of inWindow.filter(f)) m.set(e.query, [...(m.get(e.query) ?? []), e])
        return [...m].map(([k, es]) => make(k, es))
      }
      const latencies = inWindow.map((e) => e.latency_ms).sort((a, b) => a - b)
      const hyd = tool && tool !== 'kb_context' ? [] : hydrations.filter((h) => t0 - h.ago * 60_000 >= since && (!principal || h.principal === principal))
      const principals = [...new Set(inWindow.map((e) => e.principal))]
      return {
        since: new Date(since).toISOString(),
        totals: {
          events: inWindow.length,
          principals: principals.length,
          zero_hit: inWindow.filter(zero).length,
          p50_ms: pct(latencies, 50),
          p95_ms: pct(latencies, 95),
          hydrations: hyd.length,
          avg_pack_tokens: hyd.length ? Math.round(hyd.reduce((n, h) => n + h.tokens, 0) / hyd.length) : null,
        },
        zero_hit_queries: group(zero, (query, es) => ({ query: clip(query), count: es.length, last_at: es[0]?.at ?? '', principals: new Set(es.map((e) => e.principal)).size })).sort(
          (a, b) => b.count - a.count || b.last_at.localeCompare(a.last_at),
        ),
        top_queries: group(searches, (query, es) => ({ query: clip(query), count: es.length, avg_hits: Math.round((es.reduce((n, e) => n + e.ids.length, 0) / es.length) * 100) / 100 })).sort(
          (a, b) => b.count - a.count || a.query.localeCompare(b.query),
        ),
        hot_docs: [...hot.values()].sort((a, b) => b.hits - a.hits || a.uri.localeCompare(b.uri)).slice(0, 50),
        deadwood: fx.docs
          .filter((d) => inView(d.meta) && d.meta.lifecycle === 'active' && !hot.has(d.meta.id) && (!pod || d.uri.startsWith(`pod://${pod}/`)))
          .sort((a, b) => a.index.updated_at.localeCompare(b.index.updated_at) || a.uri.localeCompare(b.uri))
          .slice(0, 100)
          .map((d) => ({ uri: d.uri, title: d.meta.title, updated_at: d.index.updated_at })),
        by_principal: principals
          .map((p) => ({ principal: p, events: inWindow.filter((e) => e.principal === p).length, zero_hit: inWindow.filter((e) => e.principal === p && zero(e)).length }))
          .sort((a, b) => b.events - a.events || a.principal.localeCompare(b.principal)),
        recent_events: inWindow
          .filter((e) => !pod || sections(e).some((c) => c.pod === pod))
          .slice(0, 30)
          .map(({ ids, ...e }) => ({ ...e, query: clip(e.query), hit_count: ids.length, sections: sections({ ...e, ids }).map(({ uri, title, breadcrumb, anchor }) => ({ uri, title, breadcrumb, anchor })) })),
        chunk_resolution_note: 'Hot docs and event sections resolve chunk IDs from the current index (since last full rebuild).',
      }
    },
  }
}

export type FixtureEvent = 'proposal' | 'reindexed'

export interface FixtureOptions {
  /** The session may decide proposals and manage pods. Off, those routes answer 403. */
  operator?: boolean
  /** Called with the named event GET /v1/kb/events would send, as kb-server does. */
  onEvent?: (name: FixtureEvent) => void
  /** The session's `pods` allowlist as GET /v1/kb/pods reports it; null (the default) is `*`. */
  principalPods?: string[] | null
}

/** Proposals per page of GET /v1/kb/proposals; the cursor is the offset of the next page. */
export const PROPOSAL_PAGE_SIZE = 50

/** A proposed file split into frontmatter and body, the way the engine reads it. */
function splitSource(markdown: string): { body: string } {
  const m = /^---\n[\s\S]*?\n---\n?/.exec(markdown)
  return { body: (m ? markdown.slice(m[0].length) : markdown).replace(/^\n+/, '').replace(/\n+$/, '') }
}

export function createFixtureHandler(fx: Fixture = generateFixture(), { operator = true, onEvent = () => {}, principalPods = null }: FixtureOptions = {}): Handler {
  let index = buildIndex(fx)
  let rewrites = 0
  /** Accepting a targeted proposal writes it, re-chunks the document and re-indexes, like the engine. */
  const apply = (p: Proposal) => {
    const doc = p.target_document_id ? fx.byId.get(p.target_document_id) : undefined
    if (!doc) return
    const { body } = splitSource(p.proposed_markdown)
    doc.body = body
    doc.source = p.proposed_markdown.endsWith('\n') ? p.proposed_markdown : `${p.proposed_markdown}\n`
    doc.chunks = chunkSections(body).map((c, i) => ({ ...c, chunk_id: uuidv7(0x00c, rewrites * 64 + i), document_id: doc.meta.id }))
    rewrites++
    doc.index = { ...doc.index, size_bytes: new TextEncoder().encode(doc.source).length, updated_at: now() }
    index = buildIndex(fx)
  }
  const proposals: Proposal[] = seedProposals(fx)
  const telemetry = createTelemetry(fx)
  const pods: KbPodRow[] = [
    ...fx.bases.map((b) => ({
      slug: b.slug,
      kind: b.kind,
      title: b.title,
      description: b.description,
      group: b.group ?? null,
      external: false,
      read_only: false,
      document_count: b.document_count,
      path: HUB_PATH,
      subdir: b.kind === 'primary' ? null : b.slug,
    })),
    { slug: 'globex', kind: 'shared', title: 'Globex', description: 'Brand voice, offers and campaign rules', group: 'Clients', external: true, read_only: true, document_count: 0, path: '/srv/pods/globex-site', subdir: 'kb' },
  ]
  const now = () => new Date().toISOString()
  const ok = (body: Json, status = 200) => ({ status, body: { contract: KB_CONTRACT_VERSION, ...body } })
  const docOr404 = (id: string) => {
    const doc = fx.byId.get(parse(Uuidv7, id))
    if (!doc) throw new HttpError(404, 'not_found', 'No document with that id in your view.')
    return doc
  }
  const requireOperator = (what: string) => {
    if (!operator) throw new HttpError(403, 'forbidden', `This principal may not ${what}.`)
  }
  const podRows = () => pods.map((p) => (operator ? p : { ...p, path: null, subdir: null }))
  const indexSummary = (full: boolean) => ({
    mode: full ? 'full' : 'incremental',
    scanned: full ? fx.docs.length : pods.filter((p) => p.external).length * 4,
    indexed: full ? fx.docs.length : 0,
    unchanged: full ? 0 : fx.docs.length,
    removed: 0,
    quarantined: full ? 2 : 0,
    chunks: full ? fx.docs.reduce((n, d) => n + d.chunks.length, 0) : 0,
    elapsed_ms: full ? 1840 : 37,
  })
  const podOfUri = (uri: string) => uri.slice('pod://'.length).split('/')[0]
  const pinsPod = (p: Proposal, slug: string) => {
    if (p.status !== 'open') return false
    const target = p.target_document_id ? fx.byId.get(p.target_document_id) : undefined
    return (target && podOfUri(target.uri) === slug) || p.evidence_refs.some((u) => podOfUri(u) === slug)
  }

  const routes: Array<[string, RegExp, (m: RegExpExecArray, r: Parameters<Handler>[0]) => ReturnType<Handler>]> = [
    [
      'GET',
      /^\/v1\/kb\/graph$/,
      (_m, r) => {
        const pod = r.query.get('pod')
        const lane = r.query.get('lane')
        const limit = Number(r.query.get('limit') ?? 2000)
        if (lane && !(LANES as readonly string[]).includes(lane)) throw new HttpError(400, 'invalid_request', 'lane must be law or evidence.')
        if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new HttpError(400, 'invalid_request', 'limit must be an integer from 1 to 5000.')
        const inbound = new Map<string, number>()
        const outbound = new Map<string, number>()
        for (const e of fx.edges) {
          if (e.src_uri === e.dst_uri) continue
          outbound.set(e.src_uri, (outbound.get(e.src_uri) ?? 0) + 1)
          inbound.set(e.dst_uri, (inbound.get(e.dst_uri) ?? 0) + 1)
        }
        const all = fx.docs
          .filter((d) => (!pod || podOfUri(d.uri) === pod) && (!lane || d.meta.lane === lane))
          .map((d) => ({
            id: d.meta.id,
            uri: d.uri,
            pod: podOfUri(d.uri),
            title: d.meta.title,
            lane: d.meta.lane,
            lifecycle: d.meta.lifecycle,
            doc_type: d.meta.type,
            inbound_count: inbound.get(d.uri) ?? 0,
            outbound_count: outbound.get(d.uri) ?? 0,
          }))
          .sort((a, b) => b.inbound_count + b.outbound_count - (a.inbound_count + a.outbound_count) || a.uri.localeCompare(b.uri))
        const nodes = all.slice(0, limit)
        const kept = new Set(nodes.map((n) => n.uri))
        const edges = fx.edges.filter((e) => e.src_uri !== e.dst_uri && kept.has(e.src_uri) && kept.has(e.dst_uri))
        const flag = r.query.get('include_unresolved')
        if (flag !== null && !['', '0', 'false', '1', 'true'].includes(flag)) throw new HttpError(400, 'invalid_request', 'include_unresolved must be 1 or 0')
        if (flag !== '1' && flag !== 'true') return ok({ total_nodes: all.length, truncated: all.length > nodes.length, nodes, edges })
        // Body links to URIs nothing holds. Like kb-server, only an operator learns why one is missing;
        // the fixture calls every third one quarantined.
        const unresolved = fx.docs
          .filter((d) => kept.has(d.uri))
          .flatMap((d) => findWikilinks(d.body).filter((l) => l.target.startsWith('pod://') && !fx.byUri.has(l.target)).map((l) => ({ src_uri: d.uri, dst_uri: l.target, kind: 'related' as const })))
          .sort((a, b) => a.src_uri.localeCompare(b.src_uri) || a.dst_uri.localeCompare(b.dst_uri))
          .map((u, i) => (operator ? (i % 3 === 2 ? { ...u, reason: 'not_loaded', quarantine_reason: 'malformed' } : { ...u, reason: 'dangling' }) : { ...u, reason: 'unresolved' }))
        return ok({ total_nodes: all.length, truncated: all.length > nodes.length, nodes, edges, unresolved: unresolved.slice(0, 500), unresolved_truncated: unresolved.length > 500 })
      },
    ],
    ['GET', /^\/v1\/kb\/pods$/, () => ok({ is_hub: true, can_manage: operator, principal_pods: principalPods ? [...principalPods].sort() : null, pods: podRows() })],
    [
      'GET',
      /^\/v1\/kb\/telemetry\/retrieval$/,
      (_m, r) => {
        requireOperator('read retrieval telemetry (needs can_decide)')
        return ok(telemetry.report(r.query))
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/pods\/attach$/,
      (_m, r) => {
        requireOperator('manage pods')
        const input = parse(KbPodAttachRequest, r.body)
        const path = input.path.replace(/\/+$/, '')
        if (!path.startsWith('/')) throw new HttpError(400, 'invalid_request', `path ${input.path} must be absolute.`)
        const found = ATTACHABLE[path]
        if (!found) throw new HttpError(400, 'invalid_request', `path ${path} does not exist or is not a directory.`)
        const subdir = input.subdir ?? found.subdir
        if (subdir !== found.subdir) throw new HttpError(400, 'invalid_request', `no archway-kb.toml in ${path}${subdir ? `/${subdir}` : ''}; pass the subdir that holds the pod.`)
        const slug = input.slug ?? found.pod
        if (!PodSlug.safeParse(slug).success) throw new HttpError(400, 'invalid_request', `slug ${slug} is not a valid pod slug.`)
        if (pods.some((p) => p.slug === slug)) throw new HttpError(400, 'invalid_request', `pod ${slug} is already mounted.`)
        if (pods.some((p) => p.path === path)) throw new HttpError(400, 'invalid_request', `mount root ${path} is already attached.`)
        pods.push({
          slug,
          kind: input.kind ?? inferPodKind(slug),
          title: input.title ?? found.title,
          description: input.description ?? found.description,
          group: input.group ?? null,
          external: true,
          read_only: input.read_only ?? false,
          document_count: 0,
          path,
          subdir,
        })
        if (found.indexFails) throw new HttpError(500, 'attach_index_failed', found.indexFails)
        onEvent('reindexed')
        return ok({ slug, pods: podRows(), index: indexSummary(false) }, 201)
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/pods\/detach$/,
      (_m, r) => {
        requireOperator('manage pods')
        const { slug } = parse(KbPodDetachRequest, r.body)
        const at = pods.findIndex((p) => p.slug === slug && p.external)
        if (at < 0) throw new HttpError(404, 'not_found', `${slug} is not an attached external pod.`)
        const open = proposals.filter((p) => pinsPod(p, slug)).length
        if (open > 0) throw new HttpError(409, 'conflict', `${open} open proposal${open === 1 ? ' targets' : 's target'} ${slug}; decide ${open === 1 ? 'it' : 'them'} before detaching.`)
        pods.splice(at, 1)
        onEvent('reindexed')
        return ok({ slug, pods: podRows(), index: indexSummary(false) })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/index$/,
      (_m, r) => {
        requireOperator('re-index')
        const { full } = parse(z.strictObject({ full: z.boolean().optional() }), r.body ?? {})
        onEvent('reindexed')
        return ok(indexSummary(full ?? false))
      },
    ],
    [
      'GET',
      /^\/v1\/kb\/connect$/,
      () => {
        requireOperator('read connection snippets')
        return ok({ binary: 'archway-kb', vault: HUB_PATH, claude_json: mcpJson(), codex_toml: codexToml(), cursor_json: mcpJson(), agents_snippet: AGENTS_SNIPPET })
      },
    ],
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
        const { hits } = search(index, input, SESSION, Date.now(), principalPods)
        return ok({ as_of: now(), hits: hits.map(({ stages: _s, ...h }) => h) })
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/debug\/search$/,
      (_m, r) => {
        const input = parse(DebugSearchRequest, r.body)
        const lens = clampLens(input.lens ?? SESSION, SESSION)
        const asOf = input.as_of ? Date.parse(input.as_of) : Date.now()
        return ok({ as_of: new Date(asOf).toISOString(), lens, ...search(index, input, lens, asOf, principalPods) })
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
        for (const hit of search(index, { query: input.task, intent: input.intent, limit: 50 }, SESSION, Date.now(), principalPods).hits) {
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
        const cursor = r.query.get('cursor')
        const start = cursor === null ? 0 : Number(cursor)
        if (!Number.isInteger(start) || start < 0) throw new HttpError(400, 'invalid_request', 'cursor is not one this server issued.')
        const all = proposals.filter((p) => !status || p.status === status)
        const end = start + PROPOSAL_PAGE_SIZE
        return ok({ proposals: all.slice(start, end), next_cursor: end < all.length ? String(end) : null })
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
        onEvent('proposal')
        return ok({ proposal_id: id, status: 'open', decline_code: null }, 201)
      },
    ],
    [
      'POST',
      /^\/v1\/kb\/proposals\/([^/]+)\/decision$/,
      (m, r) => {
        requireOperator('decide proposals (needs can_decide)')
        const decision = parse(ProposalDecision, r.body)
        const p = proposals.find((x) => x.id === m[1])
        if (!p) throw new HttpError(404, 'not_found', 'No such proposal.')
        if (p.status !== 'open') throw new HttpError(409, 'conflict', `Proposal is already ${p.status}.`)
        const target = p.target_document_id ? fx.byId.get(p.target_document_id) : undefined
        const readOnly = [target?.uri, ...p.evidence_refs].some((u) => u && pods.some((x) => x.read_only && x.slug === podOfUri(u)))
        if (decision.decision === 'accept' && readOnly) throw new HttpError(403, 'forbidden', 'The proposal writes to a read-only pod.')
        Object.assign(p, {
          status: decision.decision === 'accept' ? 'accepted' : 'declined',
          decline_code: decision.decision === 'decline' ? decision.decline_code : null,
          decided_by: SESSION.principal,
          decided_at: now(),
        })
        onEvent('proposal')
        if (decision.decision === 'accept' && target) {
          apply(p)
          onEvent('reindexed')
        }
        return { status: 200, body: { ...p } }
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
  // GET /v1/kb/events: named SSE events with an empty JSON payload, the same stream kb-server sends.
  const streams = new Set<ServerResponse>()
  const send = (name: FixtureEvent) => {
    for (const s of streams) s.write(`event: ${name}\ndata: {}\n\n`)
  }
  const handle = createFixtureHandler(fx, { onEvent: send })
  const heartbeat = setInterval(() => {
    for (const s of streams) s.write(': keep-alive\n\n')
  }, 15_000)
  heartbeat.unref()
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    if (req.method === 'GET' && url.pathname === '/v1/kb/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'access-control-allow-origin': '*' })
      res.write(': connected\n\n')
      streams.add(res)
      req.on('close', () => streams.delete(res))
      return
    }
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
