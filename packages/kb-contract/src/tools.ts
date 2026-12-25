import { z } from 'zod'
import {
  Clearance,
  DeclineCode,
  DocType,
  EdgeKind,
  Intent,
  IsoDateTime,
  KB_CONTRACT_VERSION,
  KbDocumentMeta,
  Lane,
  Lifecycle,
  PodKind,
  PodSlug,
  PodUri,
  Scope,
  Uuidv7,
  kbRegistry,
} from './envelope.ts'
import { INGEST_REJECT_REASONS } from './ingest.ts'

// The caller's org, principal, scopes and clearance come from the
// authenticated session, never from tool input: an agent cannot widen its own
// view by asking. Only the debug route accepts a lens, to simulate a narrower one.

function reg<T extends z.ZodType>(schema: T, id: string, description?: string): T {
  kbRegistry.add(schema as z.ZodType, { id, ...(description ? { description } : {}) })
  return schema
}

const DocRef = reg(z.union([Uuidv7, PodUri]), 'DocRef', 'A document id (UUIDv7) or its pod:// URI.')
const AsOf = IsoDateTime.optional().describe('Read the knowledge base as it stood at this instant. Defaults to now.')
const Contract = z.literal(KB_CONTRACT_VERSION)

export const KbSearchInput = reg(
  z.strictObject({
    query: z.string().trim().min(1).max(1000),
    intent: Intent.default('both'),
    as_of: AsOf,
    pods: z.array(PodSlug).max(20).optional(),
    types: z.array(DocType).max(20).optional(),
    limit: z.int().min(1).max(50).default(10),
  }),
  'KbSearchInput'
)

export const KbSearchHit = reg(
  z.strictObject({
    document_id: Uuidv7,
    chunk_id: Uuidv7,
    uri: PodUri,
    title: z.string(),
    breadcrumb: z.string(),
    anchor: z.string(),
    snippet: z.string(),
    lane: Lane,
    lifecycle: Lifecycle,
    score: z.number(),
  }),
  'KbSearchHit'
)

export const KbSearchOutput = reg(
  z.strictObject({ contract: Contract, as_of: IsoDateTime, hits: z.array(KbSearchHit) }),
  'KbSearchOutput'
)

export const KbReadInput = reg(
  z.strictObject({
    ref: DocRef,
    as_of: AsOf,
    anchor: z.string().max(200).optional().describe('Return only this section.'),
  }),
  'KbReadInput'
)

export const KbSection = reg(
  z.strictObject({ chunk_id: Uuidv7, ord: z.int().min(0), breadcrumb: z.string(), anchor: z.string(), body: z.string() }),
  'KbSection'
)

export const KbReadOutput = reg(
  z.strictObject({ contract: Contract, uri: PodUri, document: KbDocumentMeta, sections: z.array(KbSection) }),
  'KbReadOutput'
)

export const KbContextInput = reg(
  z.strictObject({
    task: z.string().trim().min(1).max(4000),
    intent: Intent.default('law'),
    as_of: AsOf,
    token_budget: z.int().min(256).max(32_000).default(4000),
    governs_contracts: z.array(z.string().min(1).max(200)).max(50).optional(),
    governs_symbols: z.array(z.string().min(1).max(200)).max(50).optional(),
  }),
  'KbContextInput'
)

export const KbContextItem = reg(
  z.strictObject({
    document_id: Uuidv7,
    chunk_id: Uuidv7,
    uri: PodUri,
    breadcrumb: z.string(),
    lane: Lane,
    text: z.string(),
    why: z.enum(['governs_contract', 'governs_symbol', 'search']),
  }),
  'KbContextItem'
)

export const KbContextOutput = reg(
  z.strictObject({
    contract: Contract,
    hydration_id: Uuidv7,
    as_of: IsoDateTime,
    token_budget: z.int(),
    tokens_used: z.int().min(0),
    items: z.array(KbContextItem),
  }),
  'KbContextOutput'
)

export const KbProposeUpdateInput = reg(
  z.strictObject({
    target: DocRef.optional().describe('The document to change. Omit to propose a new document.'),
    title: z.string().trim().min(1).max(300).optional(),
    proposed_markdown: z.string().min(1).max(262_144),
    rationale: z.string().trim().min(1).max(4000),
    evidence_refs: z.array(PodUri).max(100).default([]),
  }),
  'KbProposeUpdateInput'
)

export const ProposalStatus = reg(z.enum(['open', 'accepted', 'declined', 'withdrawn']), 'ProposalStatus')

export const KbProposeUpdateOutput = reg(
  z.strictObject({
    contract: Contract,
    proposal_id: Uuidv7,
    status: ProposalStatus,
    decline_code: DeclineCode.nullable().describe('Set only when status is declined.'),
  }),
  'KbProposeUpdateOutput'
)

export const KB_MCP_TOOLS = [
  {
    name: 'kb_search',
    description: 'Search the knowledge base. Returns ranked sections with their pod:// URIs.',
    input: KbSearchInput,
    output: KbSearchOutput,
  },
  {
    name: 'kb_read',
    description: 'Read one document, or one section of it, by id or pod:// URI.',
    input: KbReadInput,
    output: KbReadOutput,
  },
  {
    name: 'kb_context',
    description: 'Assemble the law and evidence that govern a task, within a token budget.',
    input: KbContextInput,
    output: KbContextOutput,
  },
  {
    name: 'kb_propose_update',
    description: 'Propose a new document or a change. A human accepts or declines it with a decline code.',
    input: KbProposeUpdateInput,
    output: KbProposeUpdateOutput,
  },
] as const

// ---- HTTP-only shapes (Archway Knowledge Studio) ----

export const PrincipalLens = reg(
  z.strictObject({ principal: z.string().min(1).max(200), scopes: z.array(Scope).min(1).max(50), clearance: Clearance }),
  'PrincipalLens',
  'Simulate retrieval as this principal. The server clamps it to the caller own view.'
)

const StageScore = reg(z.strictObject({ rank: z.int().min(1), score: z.number() }), 'StageScore')

export const DebugSearchRequest = reg(KbSearchInput.extend({ lens: PrincipalLens.optional() }), 'DebugSearchRequest')

export const DebugSearchHit = reg(
  KbSearchHit.extend({
    stages: z.strictObject({
      bm25: StageScore.nullable(),
      trigram: StageScore.nullable(),
      dense: StageScore.nullable().describe('null when no embedding index is installed.'),
      rrf: StageScore,
      rerank: StageScore.nullable(),
    }),
  }),
  'DebugSearchHit'
)

export const DebugSearchResponse = reg(
  z.strictObject({
    contract: Contract,
    as_of: IsoDateTime,
    lens: PrincipalLens,
    hits: z.array(DebugSearchHit),
    filtered: z.strictObject({
      clearance: z.int().min(0),
      scope: z.int().min(0),
      lifecycle: z.int().min(0),
      validity: z.int().min(0),
    }),
  }),
  'DebugSearchResponse'
)

export const KbBase = reg(
  z.strictObject({
    id: Uuidv7,
    slug: PodSlug,
    kind: PodKind,
    title: z.string(),
    description: z.string().default(''),
    group: z.string().nullable().optional(),
    document_count: z.int().min(0),
  }),
  'KbBase'
)
export const KbBasesResponse = reg(z.strictObject({ contract: Contract, bases: z.array(KbBase) }), 'KbBasesResponse')

const Count = z.number().int().min(0)
/** One row of `GET /v1/kb/docs`: lens-clamped metadata plus the gap counts Studio ranks on. */
export const KbDocSummary = reg(
  z.strictObject({
    uri: PodUri,
    document: KbDocumentMeta,
    size_bytes: Count,
    dated_headers: Count,
    supersession_phrases: Count,
    broken_links: Count.describe('Links that do not resolve in the caller view; hidden targets count as broken.'),
    unnormalized_edges: Count,
    updated_at: IsoDateTime,
  }),
  'KbDocSummary'
)
export const KbDocList = reg(z.strictObject({ contract: Contract, docs: z.array(KbDocSummary) }), 'KbDocList')

/** `GET /v1/kb/docs/{id}/raw`: the source file exactly as indexed, frontmatter and all. */
export const KbRawDocument = reg(
  z.strictObject({
    contract: Contract,
    id: Uuidv7,
    uri: PodUri,
    content_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    markdown: z.string().describe('Byte-identical source, including frontmatter edges, comments and empty headings.'),
  }),
  'KbRawDocument'
)

/** `POST /v1/kb/rename/preview`: a dry run of the engine rename plan. Never writes. */
export const KbRenamePreviewInput = reg(
  z.strictObject({ from_uri: PodUri, to_uri: PodUri }),
  'KbRenamePreviewInput'
)
export const KbRenameChange = reg(
  z.strictObject({
    uri: PodUri,
    title: z.string(),
    line: z.int().min(1).describe('1-based line in the referring file as it is now.'),
    before: z.string(),
    after: z.string(),
  }),
  'KbRenameChange'
)
export const KbRenamePreview = reg(
  z.strictObject({
    contract: Contract,
    from_uri: PodUri,
    to_uri: PodUri,
    total_rewrites: Count.describe('changes.length: rewritten lines in documents the caller may see.'),
    affected_files: Count.describe('Distinct uris in changes.'),
    changes: z
      .array(KbRenameChange)
      .describe('Only referrers in the caller view; hidden referrers are neither listed nor counted.'),
  }),
  'KbRenamePreview'
)

export const KbGraphNode = reg(
  z.strictObject({ id: Uuidv7, uri: PodUri, title: z.string(), lane: Lane, lifecycle: Lifecycle }),
  'KbGraphNode'
)
export const KbGraphEdge = reg(
  z.strictObject({ src_document_id: Uuidv7, src_uri: PodUri, dst_uri: PodUri, kind: EdgeKind }),
  'KbGraphEdge'
)
export const KbGraphResponse = reg(
  z.strictObject({ contract: Contract, root: Uuidv7, nodes: z.array(KbGraphNode), edges: z.array(KbGraphEdge) }),
  'KbGraphResponse'
)

export const KbVaultGraphNode = reg(
  z.strictObject({
    id: Uuidv7,
    uri: PodUri,
    pod: PodSlug,
    title: z.string(),
    lane: Lane,
    lifecycle: Lifecycle,
    doc_type: DocType,
    inbound_count: Count.describe('Edges from other documents in the filtered caller view; self-edges never count.'),
    outbound_count: Count,
  }),
  'KbVaultGraphNode'
)
export const KbUnresolvedLink = reg(
  z.strictObject({
    src_uri: PodUri,
    dst_uri: PodUri,
    kind: EdgeKind,
    reason: z
      .enum(['unresolved', 'dangling', 'hidden', 'not_loaded'])
      .describe('Callers without can_decide only ever see unresolved.'),
    quarantine_reason: z.enum(INGEST_REJECT_REASONS).optional().describe('The quarantine code alone, for not_loaded.'),
  }),
  'KbUnresolvedLink'
)
/** `GET /v1/kb/graph`: every document in the caller view (up to `limit`, highest degree first). */
export const KbVaultGraphResponse = reg(
  z.strictObject({
    contract: Contract,
    total_nodes: Count,
    truncated: z.boolean(),
    nodes: z.array(KbVaultGraphNode),
    edges: z.array(KbGraphEdge).describe('Only edges between returned documents.'),
    unresolved: z.array(KbUnresolvedLink).optional().describe('Present only with include_unresolved=1.'),
    unresolved_truncated: z.boolean().optional(),
  }),
  'KbVaultGraphResponse'
)

const TelemetryQuery = z.string().max(200).describe('Query text, truncated to 200 characters.')
const TelemetrySection = z.strictObject({ uri: PodUri, title: z.string(), breadcrumb: z.string(), anchor: z.string() })
/** `GET /v1/kb/telemetry/retrieval`: operator-only aggregates over the retrieval log. */
export const KbRetrievalTelemetry = reg(
  z.strictObject({
    contract: Contract,
    since: IsoDateTime,
    totals: z.strictObject({
      events: Count,
      principals: Count,
      zero_hit: Count.describe('kb_search, kb_context and debug_search events that returned nothing.'),
      p50_ms: Count.nullable().describe('null with no events.'),
      p95_ms: Count.nullable(),
      hydrations: Count,
      avg_pack_tokens: Count.nullable().describe('null with no hydrations.'),
    }),
    zero_hit_queries: z
      .array(z.strictObject({ query: TelemetryQuery, count: Count, last_at: IsoDateTime, principals: Count }))
      .max(50),
    top_queries: z.array(z.strictObject({ query: TelemetryQuery, count: Count, avg_hits: z.number().min(0) })).max(50),
    hot_docs: z.array(z.strictObject({ uri: PodUri, title: z.string(), hits: Count })).max(50),
    deadwood: z
      .array(z.strictObject({ uri: PodUri, title: z.string(), updated_at: IsoDateTime }))
      .max(100)
      .describe('Active documents in the caller view no event returned, oldest first.'),
    by_principal: z.array(z.strictObject({ principal: z.string(), events: Count, zero_hit: Count })),
    recent_events: z
      .array(
        z.strictObject({
          id: Uuidv7,
          at: IsoDateTime,
          principal: z.string(),
          tool: z.enum(['kb_search', 'kb_read', 'kb_context', 'debug_search']),
          intent: Intent,
          query: TelemetryQuery,
          as_of: IsoDateTime,
          latency_ms: Count,
          hit_count: Count.describe('Chunks the event recorded; sections may be fewer.'),
          sections: z
            .array(TelemetrySection)
            .describe('Recorded chunks that still exist and are in the caller view, in recorded order.'),
        })
      )
      .max(30),
    chunk_resolution_note: z.string(),
  }),
  'KbRetrievalTelemetry'
)

export const KbProposal = reg(
  z.strictObject({
    id: Uuidv7,
    target_document_id: Uuidv7.nullable(),
    proposed_by: z.string(),
    title: z.string().nullable(),
    proposed_markdown: z.string(),
    rationale: z.string(),
    evidence_refs: z.array(PodUri),
    status: ProposalStatus,
    decline_code: DeclineCode.nullable(),
    decided_by: z.string().nullable(),
    decided_at: IsoDateTime.nullable(),
    created_at: IsoDateTime,
  }),
  'KbProposal'
)
export const KbProposalList = reg(
  z.strictObject({ contract: Contract, proposals: z.array(KbProposal), next_cursor: z.string().nullable() }),
  'KbProposalList'
)

/** A decline always carries one of the five Action Ledger codes; an accept never does. */
export const ProposalDecision = reg(
  z.discriminatedUnion('decision', [
    z.strictObject({ decision: z.literal('accept'), note: z.string().max(2000).optional() }),
    z.strictObject({ decision: z.literal('decline'), decline_code: DeclineCode, note: z.string().max(2000).optional() }),
  ]),
  'ProposalDecision'
)

export const KbError = reg(
  z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) }),
  'KbError'
)
