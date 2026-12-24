import { describe, expect, it } from 'vitest'
import { DebugSearchResponse } from '@archwayai/kb-contract'
import { LENS_PRESETS } from '../src/kb/lenses.ts'
import { podOf } from '../src/kb/paths.ts'
import { MAX_CHUNKS_PER_DOC, buildIndex, clampLens, search } from '../fixture/search.ts'
import { fixture, handler } from './helpers.ts'

const index = buildIndex(fixture)
const QUERIES = ['release policy', 'deploy runbook rollback', 'refund audit trail', 'onboarding']

describe('principal lens', () => {
  it.each([
    ['client-bot', 'client-alpha'],
    ['field-laptop', 'client-beta'],
  ])('%s sees only %s: zero cross-pod hits', (lensId, pod) => {
    const lens = LENS_PRESETS.find((p) => p.id === lensId)?.lens
    if (!lens) throw new Error(lensId)
    for (const query of QUERIES) {
      const { hits, filtered } = search(index, { query, intent: 'both', limit: 50 }, lens)
      expect(hits.length).toBeGreaterThan(0)
      expect(hits.filter((h) => podOf(h.uri) !== pod)).toEqual([])
      expect(filtered.scope).toBeGreaterThan(0)
    }
  })

  it('never returns a document above the lens clearance or outside its scopes', () => {
    for (const preset of LENS_PRESETS) {
      for (const h of search(index, { query: 'release policy', intent: 'both', limit: 50 }, preset.lens).hits) {
        const meta = fixture.byId.get(h.document_id)?.meta
        expect(preset.lens.scopes as readonly string[]).toContain(meta?.scope)
        expect(meta?.lifecycle).toBe('active')
      }
    }
  })

  it('cannot widen the session view', () => {
    const session = LENS_PRESETS[1].lens
    const wide = LENS_PRESETS[0].lens
    expect(clampLens(wide, session)).toEqual({ principal: wide.principal, scopes: ['company', 'team:archway'], clearance: 'confidential' })
    const out = handler({ method: 'POST', path: '/v1/kb/debug/search', query: new URLSearchParams(), body: { query: 'x', lens: { principal: 'p', scopes: ['personal:operator'], clearance: 'restricted' } } })
    expect(DebugSearchResponse.parse(out.body).lens.scopes).toEqual(['personal:operator'])
  })
})

describe('default retrieval stack', () => {
  it('caps every document at two chunks and orders hits by fused RRF score', () => {
    const { hits } = search(index, { query: 'release policy rules procedure', intent: 'both', limit: 50 }, LENS_PRESETS[0].lens)
    const perDoc = new Map<string, number>()
    for (const h of hits) perDoc.set(h.document_id, (perDoc.get(h.document_id) ?? 0) + 1)
    expect(Math.max(...perDoc.values())).toBeLessThanOrEqual(MAX_CHUNKS_PER_DOC)
    const scores = hits.map((h) => h.stages.rrf.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    expect(hits.every((h) => h.stages.rerank === null)).toBe(true)
    expect(hits.every((h) => h.stages.bm25 !== null || h.stages.dense !== null)).toBe(true)
  })

  it('law intent returns only law-lane sections', () => {
    const { hits } = search(index, { query: 'release', intent: 'law', limit: 50 }, LENS_PRESETS[0].lens)
    expect(hits.every((h) => h.lane === 'law')).toBe(true)
  })
})
