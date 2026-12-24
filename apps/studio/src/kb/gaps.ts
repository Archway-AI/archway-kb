import { z } from 'zod'
import { IsoDateTime, KB_CONTRACT_VERSION, KbDocumentMeta, PodUri, Uuidv7 } from '@archwayai/kb-contract'

/**
 * Routes that were initially drafted by Studio and have since graduated into openapi-kb-v1.json,
 * plus any remaining unstandardized gap routes (currently none). Older servers that return 404 on
 * an optional Studio route still trigger graceful fallback UI.
 */
export const KB_GAP_ROUTES: readonly { readonly method: string; readonly path: string; readonly why: string }[] = []

export const KB_STUDIO_EXTENSION_ROUTES = [
  { method: 'GET', path: '/v1/kb/docs' },
  { method: 'GET', path: '/v1/kb/docs/{id}/raw' },
  { method: 'POST', path: '/v1/kb/rename/preview' },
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
