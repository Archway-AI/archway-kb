// The default retrieval stack, simulated in memory: BM25 + a dense arm fused by reciprocal
// rank (k = 60), a max-2-chunks-per-document cap and no reranker. The dense arm is a deterministic
// hashed bag-of-words stand-in for voyage-4-nano so the fixture needs zero model weights.
import type { z } from 'zod'
import type { DebugSearchHit, DebugSearchResponse, Intent, KbDocumentMeta } from '@archwayai/kb-contract'
import type { Chunk, Fixture, FixtureDoc } from './generate.ts'
import type { Lens } from '../src/kb/lenses.ts'

export const RRF_K = 60
export const MAX_CHUNKS_PER_DOC = 2
const K1 = 1.2
const B = 0.75
const DIM = 256
const STOP = new Set(['the', 'a', 'an', 'of', 'for', 'to', 'and', 'or', 'in', 'on', 'is', 'it', 'we', 'how', 'what', 'who', 'every', 'this', 'that', 'with'])
const CLEARANCE_RANK = { general: 0, confidential: 1, restricted: 2 } as const

export function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t))
}

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

function embed(tokens: readonly string[]): Float32Array {
  const v = new Float32Array(DIM)
  for (const t of tokens) {
    const h = hash(t)
    v[h % DIM] = (v[h % DIM] ?? 0) + ((h >>> 16) & 1 ? 1 : -1)
    const stem = t.slice(0, 5)
    const g = hash(`s:${stem}`)
    v[g % DIM] = (v[g % DIM] ?? 0) + 0.5
  }
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < DIM; i++) v[i] = (v[i] ?? 0) / norm
  return v
}

interface Indexed {
  chunk: Chunk
  doc: FixtureDoc
  len: number
  tf: Map<string, number>
  vec: Float32Array
}

export interface SearchIndex {
  items: Indexed[]
  df: Map<string, number>
  avgLen: number
}

export function buildIndex(fx: Fixture): SearchIndex {
  const items: Indexed[] = []
  const df = new Map<string, number>()
  for (const doc of fx.docs) {
    for (const chunk of doc.chunks) {
      const tokens = tokenize(`${doc.meta.title} ${chunk.breadcrumb} ${chunk.body}`)
      const tf = new Map<string, number>()
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
      for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1)
      items.push({ chunk, doc, len: tokens.length, tf, vec: embed(tokens) })
    }
  }
  const avgLen = items.reduce((s, i) => s + i.len, 0) / Math.max(items.length, 1)
  return { items, df, avgLen }
}

type ExclusionReason = 'clearance' | 'scope' | 'lifecycle' | 'validity'

export function exclusionReason(meta: KbDocumentMeta, lens: Lens, asOf: number, debug = false): ExclusionReason | null {
  if (CLEARANCE_RANK[meta.clearance] > CLEARANCE_RANK[lens.clearance]) return 'clearance'
  if (!lens.scopes.includes(meta.scope)) return 'scope'
  // The server's diagnostic lifecycle check admits superseded law and non-retired evidence.
  const allowed = meta.lane === 'law' ? meta.lifecycle === 'active' || meta.lifecycle === 'superseded' : meta.lifecycle !== 'retired'
  if (debug ? !allowed : meta.lifecycle !== 'active') return 'lifecycle'
  if (meta.valid_until && Date.parse(meta.valid_until) <= asOf) return 'validity'
  if (meta.valid_from && Date.parse(meta.valid_from) > asOf) return 'validity'
  return null
}

/** A lens can only narrow the caller's view: scopes intersect, clearance takes the lower one. */
export function clampLens(lens: Lens, session: Lens): Lens {
  const scopes = lens.scopes.filter((s) => session.scopes.includes(s))
  const clearance = CLEARANCE_RANK[lens.clearance] <= CLEARANCE_RANK[session.clearance] ? lens.clearance : session.clearance
  return { principal: lens.principal, scopes: scopes.length > 0 ? scopes : [session.scopes[0] ?? 'company'], clearance }
}

function snippetOf(body: string, terms: readonly string[]): string {
  const lower = body.toLowerCase()
  const at = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0
  const start = Math.max(0, at - 60)
  const text = body.slice(start, start + 220).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${text}${start + 220 < body.length ? '…' : ''}`
}

export function search(
  index: SearchIndex,
  req: { query: string; intent: z.infer<typeof Intent>; limit: number; pods?: string[] | undefined; types?: string[] | undefined },
  lens: Lens,
  asOf = Date.now(),
  principalPods: readonly string[] | null = null
): Omit<z.infer<typeof DebugSearchResponse>, 'contract' | 'as_of' | 'lens'> {
  const terms = [...new Set(tokenize(req.query))]
  const qvec = embed(terms)
  const n = index.items.length
  const inScope = (i: Indexed) =>
    (!principalPods || principalPods.some(p => i.doc.uri.startsWith(`pod://${p}/`))) &&
    (req.intent === 'both' || i.doc.meta.lane === req.intent) &&
    (!req.pods || req.pods.some((p) => i.doc.uri.startsWith(`pod://${p}/`))) &&
    (!req.types || req.types.includes(i.doc.meta.type))

  const bm25: Array<{ i: Indexed; score: number }> = []
  const dense: Array<{ i: Indexed; score: number }> = []
  for (const i of index.items) {
    if (!inScope(i)) continue
    let s = 0
    for (const t of terms) {
      const f = i.tf.get(t)
      if (!f) continue
      const df = index.df.get(t) ?? 0
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
      s += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * i.len) / index.avgLen)))
    }
    if (s > 0) bm25.push({ i, score: s })
    let c = 0
    for (let d = 0; d < DIM; d++) c += (qvec[d] ?? 0) * (i.vec[d] ?? 0)
    if (c > 0.12) dense.push({ i, score: c })
  }
  bm25.sort((a, b) => b.score - a.score)
  dense.sort((a, b) => b.score - a.score)
  dense.length = Math.min(dense.length, 200)

  const filtered = { clearance: 0, scope: 0, lifecycle: 0, validity: 0 }
  // Debug counts use the caller's first 200 lexical sections, independently of fusion.
  for (const { i } of bm25.slice(0, 200)) {
    const why = exclusionReason(i.doc.meta, lens, asOf, true)
    if (why) filtered[why]++
  }
  const visible = (i: Indexed) => exclusionReason(i.doc.meta, lens, asOf) === null
  const bm = bm25.filter((x) => visible(x.i))
  const de = dense.filter((x) => visible(x.i))

  const fused = new Map<string, { i: Indexed; bm25: { rank: number; score: number } | null; dense: { rank: number; score: number } | null; rrf: number }>()
  bm.forEach((x, k) => fused.set(x.i.chunk.chunk_id, { i: x.i, bm25: { rank: k + 1, score: round(x.score) }, dense: null, rrf: 1 / (RRF_K + k + 1) }))
  de.forEach((x, k) => {
    const prev = fused.get(x.i.chunk.chunk_id)
    const stage = { rank: k + 1, score: round(x.score) }
    if (prev) {
      prev.dense = stage
      prev.rrf += 1 / (RRF_K + k + 1)
    } else fused.set(x.i.chunk.chunk_id, { i: x.i, bm25: null, dense: stage, rrf: 1 / (RRF_K + k + 1) })
  })

  const perDoc = new Map<string, number>()
  const hits: z.infer<typeof DebugSearchHit>[] = []
  const ordered = [...fused.values()].sort((a, b) => b.rrf - a.rrf)
  for (const f of ordered) {
    const count = perDoc.get(f.i.doc.meta.id) ?? 0
    if (count >= MAX_CHUNKS_PER_DOC) continue
    perDoc.set(f.i.doc.meta.id, count + 1)
    const { doc, chunk } = f.i
    hits.push({
      document_id: doc.meta.id,
      chunk_id: chunk.chunk_id,
      uri: doc.uri,
      title: doc.meta.title,
      breadcrumb: chunk.breadcrumb,
      anchor: chunk.anchor,
      snippet: snippetOf(chunk.body, terms),
      lane: doc.meta.lane,
      lifecycle: doc.meta.lifecycle,
      score: round(f.rrf),
      stages: { bm25: f.bm25, trigram: null, dense: f.dense, rrf: { rank: hits.length + 1, score: round(f.rrf) }, rerank: null },
    })
    if (hits.length >= req.limit) break
  }
  return { hits, filtered }
}

function round(x: number): number {
  return Math.round(x * 1e6) / 1e6
}
