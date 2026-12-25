import { z } from 'zod'
import {
  EdgeKind,
  IsoDateTime,
  KB_CONTRACT_VERSION,
  KbDocumentMeta,
  KbGraphEdge,
  KbProposal,
  Lane,
  Lifecycle,
  PodKind,
  PodSlug,
  PodUri,
  Uuidv7,
} from '@archwayai/kb-contract'

/**
 * Routes Studio uses that are not yet in openapi-kb-v1.json. Older servers that return 404 on one
 * get an explanatory state instead of a crash.
 */
export const KB_GAP_ROUTES: readonly { readonly method: string; readonly path: string; readonly why: string }[] = [
  { method: 'GET', path: '/v1/kb/pods', why: 'Mounted pods with operator facts for the Pods screen.' },
  { method: 'POST', path: '/v1/kb/pods/attach', why: 'Attach an external pod to the hub.' },
  { method: 'POST', path: '/v1/kb/pods/detach', why: 'Detach an external pod from the hub.' },
  { method: 'POST', path: '/v1/kb/index', why: 'Run an incremental or full re-index.' },
  { method: 'GET', path: '/v1/kb/connect', why: 'MCP client snippets for Claude Code, Codex and Cursor.' },
]

export const KB_STUDIO_EXTENSION_ROUTES = [
  { method: 'GET', path: '/v1/kb/docs' },
  { method: 'GET', path: '/v1/kb/docs/{id}/raw' },
  { method: 'POST', path: '/v1/kb/rename/preview' },
  { method: 'GET', path: '/v1/kb/graph' },
  { method: 'GET', path: '/v1/kb/telemetry/retrieval' },
] as const

/** One document as the index lists it: contract metadata plus facts derived from its body. */
export const KbDocIndexRow = z.strictObject({
  uri: PodUri,
  document: KbDocumentMeta,
  size_bytes: z.int().min(0),
  /** Dated H2/H3 headings such as "## 2026-11-02 update": the append-log signal. */
  dated_headers: z.int().min(0),
  /** Phrases such as "superseded by" or "deprecated" found in the body. */
  supersession_phrases: z.int().min(0),
  /** Wikilinks whose target does not resolve in the caller view. */
  broken_links: z.int().min(0),
  /** Frontmatter `edges:` entries not written in canonical form (kb-core analyze.rs). */
  unnormalized_edges: z.int().min(0),
  updated_at: IsoDateTime,
})
export type KbDocIndexRow = z.infer<typeof KbDocIndexRow>

export const KbDocIndexResponse = z.strictObject({
  contract: z.literal(KB_CONTRACT_VERSION),
  docs: z.array(KbDocIndexRow),
})
export type KbDocIndexResponse = z.infer<typeof KbDocIndexResponse>

/** The source file exactly as it is on disk. */
export const KbDocRawResponse = z.object({
  contract: z.literal(KB_CONTRACT_VERSION),
  id: Uuidv7,
  uri: PodUri,
  content_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  markdown: z.string(),
})
export type KbDocRawResponse = z.infer<typeof KbDocRawResponse>

export const KbRenamePreviewRequest = z.strictObject({ from_uri: PodUri, to_uri: PodUri })

/** The engine's rename plan. It writes nothing. `line` is 1-based in the source file. */
export const KbRenamePreviewResponse = z.object({
  contract: z.literal(KB_CONTRACT_VERSION),
  from_uri: PodUri,
  to_uri: PodUri,
  total_rewrites: z.int().min(0),
  affected_files: z.int().min(0),
  changes: z.array(z.object({ uri: PodUri, title: z.string(), line: z.int().min(1), before: z.string(), after: z.string() })),
})
export type KbRenamePreviewResponse = z.infer<typeof KbRenamePreviewResponse>

const Contract = z.literal(KB_CONTRACT_VERSION)
const Count = z.int().min(0)

export const KbVaultGraphNode = z.object({
  id: Uuidv7,
  uri: PodUri,
  pod: PodSlug,
  title: z.string(),
  lane: Lane,
  lifecycle: Lifecycle,
  doc_type: z.string(),
  inbound_count: Count,
  outbound_count: Count,
})
export type KbVaultGraphNode = z.infer<typeof KbVaultGraphNode>
export type KbVaultGraphEdge = z.infer<typeof KbGraphEdge>
export type EdgeKindValue = z.infer<typeof EdgeKind>

/**
 * A link from a returned document whose target the caller cannot see. Callers without the operator
 * capability only ever get `unresolved`; an operator learns `dangling` (nothing there), `hidden`
 * (outside the lens) or `not_loaded` (quarantined at ingest, with the code alone).
 */
export const KbUnresolvedLink = z.object({
  src_uri: PodUri,
  dst_uri: z.string(),
  kind: EdgeKind,
  reason: z.enum(['unresolved', 'dangling', 'hidden', 'not_loaded']),
  quarantine_reason: z.enum(['malformed', 'oversized', 'raw_secret', 'personal_path', 'pod_boundary']).optional(),
})
export type KbUnresolvedLink = z.infer<typeof KbUnresolvedLink>

/** `GET /v1/kb/graph`: every node the caller may see, ordered by degree, and the edges between them. */
export const KbVaultGraphResponse = z.object({
  contract: Contract,
  total_nodes: Count,
  truncated: z.boolean(),
  nodes: z.array(KbVaultGraphNode),
  edges: z.array(KbGraphEdge),
  /** Only with `include_unresolved=1`. */
  unresolved: z.array(KbUnresolvedLink).optional(),
  unresolved_truncated: z.boolean().optional(),
})
export type KbVaultGraphResponse = z.infer<typeof KbVaultGraphResponse>

export interface KbVaultGraphQuery {
  pod?: string
  lane?: z.infer<typeof Lane>
  limit?: number
  /** Adds `unresolved`: lens-honest ghost links. */
  includeUnresolved?: boolean
}

export const KbPodRow = z.object({
  slug: PodSlug,
  kind: PodKind,
  title: z.string(),
  description: z.string(),
  group: z.string().nullable(),
  external: z.boolean(),
  read_only: z.boolean(),
  document_count: Count,
  /** Operators only; null for everyone else. */
  path: z.string().nullable(),
  subdir: z.string().nullable(),
})
export type KbPodRow = z.infer<typeof KbPodRow>

export const KbPodsResponse = z.object({
  contract: Contract,
  is_hub: z.boolean(),
  can_manage: z.boolean(),
  /** The caller's `pods` allowlist, sorted; null for a `*` principal. Absent on older servers. */
  principal_pods: z.array(z.string()).nullable().optional(),
  pods: z.array(KbPodRow),
})
export type KbPodsResponse = z.infer<typeof KbPodsResponse>

export const KbIndexSummary = z.object({
  mode: z.string(),
  scanned: Count,
  indexed: Count,
  unchanged: Count,
  removed: Count,
  quarantined: Count,
  chunks: Count,
  elapsed_ms: z.number().min(0),
})
export type KbIndexSummary = z.infer<typeof KbIndexSummary>

export const KbIndexRequest = z.strictObject({ full: z.boolean().optional() })
export const KbIndexResponse = KbIndexSummary.extend({ contract: Contract })
export type KbIndexResponse = z.infer<typeof KbIndexResponse>

/** Slug and kind stay loose strings here so the server's fail-closed message reaches the form. */
export const KbPodAttachRequest = z.strictObject({
  path: z.string().min(1),
  slug: z.string().min(1).optional(),
  subdir: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  group: z.string().min(1).optional(),
  kind: PodKind.optional(),
  read_only: z.boolean().optional(),
})
export type KbPodAttachRequest = z.infer<typeof KbPodAttachRequest>

export const KbPodDetachRequest = z.strictObject({ slug: z.string().min(1) })

export const KbPodMutationResponse = z.object({ contract: Contract, slug: PodSlug, pods: z.array(KbPodRow), index: KbIndexSummary })
export type KbPodMutationResponse = z.infer<typeof KbPodMutationResponse>

export const KbConnectResponse = z.object({
  contract: Contract,
  binary: z.string(),
  vault: z.string(),
  claude_json: z.string(),
  codex_toml: z.string(),
  cursor_json: z.string(),
  agents_snippet: z.string(),
})
export type KbConnectResponse = z.infer<typeof KbConnectResponse>

/** `POST /v1/kb/proposals/{id}/decision` answers with the decided proposal. */
export const KbDecidedProposal = KbProposal.extend({ contract: Contract.optional() })
export type KbDecidedProposal = z.infer<typeof KbDecidedProposal>
