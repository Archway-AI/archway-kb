import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createKbClient } from '../src/kb/client.ts'
import { lensPreset, DEFAULT_LENS_ID } from '../src/kb/lenses.ts'
import {
  AS_OF_CAPTION,
  asOfIso,
  checkDocValidityAt,
  diffAsOfHits,
  extractValidityMarks,
  nearestMark,
  notValidText,
} from '../src/kb/time-travel.ts'
import { AsOfBanner } from '../src/screens/DocView.tsx'
import { AsOfControl, asOfDiffText, contextPackKey, customLens, loadContextPack } from '../src/screens/Retrieval.tsx'
import { fixtureFetch } from './helpers.ts'

const ADR = 'pod://archway/law/decisions/adr-release-freeze.md'
const doc = (valid_from: string | null, valid_until: string | null) => ({ document: { valid_from, valid_until } })

describe('validity marks', () => {
  it('collapses boundaries to sorted UTC days with open and close counts', () => {
    const marks = extractValidityMarks([doc('2026-03-01T09:00:00Z', '2026-06-01T00:00:00Z'), doc('2026-03-01T22:00:00Z', null), doc(null, null), doc('not a date', null)])
    expect(marks).toEqual([
      { date: '2026-03-01', iso: '2026-03-01T00:00:00Z', starts: 2, ends: 0 },
      { date: '2026-06-01', iso: '2026-06-01T00:00:00Z', starts: 0, ends: 1 },
    ])
    expect(nearestMark(marks, '2026-05-20T00:00:00Z')).toBe(1)
    expect(nearestMark(marks, '2026-01-01T00:00:00Z')).toBe(0)
    expect(nearestMark([], null)).toBe(-1)
  })

  it('reads a URL as_of as the instant the server takes, and rejects junk', () => {
    expect(asOfIso('2026-08-01')).toBe('2026-08-01T00:00:00Z')
    expect(asOfIso('2026-08-01T10:30:00+02:00')).toBe('2026-08-01T08:30:00.000Z')
    expect(asOfIso('')).toBeNull()
    expect(asOfIso('yesterday')).toBeNull()
    expect(asOfIso('2026-13-45')).toBeNull()
  })
})

describe('document validity at an instant', () => {
  const policy = { valid_from: '2026-06-01T00:00:00Z', valid_until: '2026-09-01T00:00:00Z' }
  it('uses valid_from <= as_of < valid_until, as the engine filters', () => {
    expect(checkDocValidityAt(policy, '2026-06-01T00:00:00Z')).toEqual({ valid: true })
    expect(checkDocValidityAt(policy, '2026-09-01T00:00:00Z')).toEqual({ valid: false, reason: 'after_valid_until', boundary: policy.valid_until })
    expect(checkDocValidityAt(policy, '2026-05-31T23:59:59Z')).toEqual({ valid: false, reason: 'before_valid_from', boundary: policy.valid_from })
    expect(checkDocValidityAt({ valid_from: null, valid_until: null }, '1999-01-01T00:00:00Z')).toEqual({ valid: true })
  })

  it('writes the Reader banner text', () => {
    expect(notValidText(policy, '2026-05-01T00:00:00Z')).toBe('Not valid on 2026-05-01 (valid from 2026-06-01 / valid until 2026-09-01)')
    expect(notValidText(policy, '2026-07-01T00:00:00Z')).toBeNull()
  })

  it('renders the Reader banner with the caption and a way back', () => {
    const out = renderToStaticMarkup(createElement(AsOfBanner, { asOf: '2026-05-01T00:00:00Z', doc: policy, onBack: () => {} }))
    expect(out).toContain('data-valid="false"')
    expect(out).toContain('Not valid on 2026-05-01')
    expect(out).toContain(AS_OF_CAPTION)
    expect(out).toContain('data-testid="doc-as-of-back"')
  })
})

describe('now vs then', () => {
  const h = (uri: string) => ({ uri, title: uri.toUpperCase() })
  it('diffs at document level, counting two chunks of one document once', () => {
    const now = [h('a'), h('a'), h('b'), h('c')]
    const then = [h('b'), h('a'), h('d')]
    const diff = diffAsOfHits(now, then)
    expect(diff.entered.map((x) => x.uri)).toEqual(['d'])
    expect(diff.left.map((x) => x.uri)).toEqual(['c'])
    expect(diff.rankChanges).toEqual([
      { uri: 'b', title: 'B', nowRank: 2, thenRank: 1, delta: 1 },
      { uri: 'a', title: 'A', nowRank: 1, thenRank: 2, delta: -1 },
    ])
    expect(asOfDiffText(diff)).toBe('+1 entered · -1 left · 2 rank changes')
    expect(asOfDiffText(diffAsOfHits(now, now))).toBe('+0 entered · -0 left · 0 rank changes')
  })

  it('drops a document whose window had not opened yet (fixture debug search)', async () => {
    const client = createKbClient('', fixtureFetch)
    const lens = lensPreset(DEFAULT_LENS_ID).lens
    const req = { query: 'release freeze', limit: 20, lens }
    const [now, then] = await Promise.all([client.debugSearch(req), client.debugSearch({ ...req, as_of: '2026-08-01T00:00:00Z' })])
    expect(now.hits.some((x) => x.uri === ADR)).toBe(true)
    expect(then.hits.some((x) => x.uri === ADR)).toBe(false)
    expect(then.as_of).toBe('2026-08-01T00:00:00.000Z')
    expect(diffAsOfHits(now.hits, then.hits).left.map((x) => x.uri)).toContain(ADR)
  })
})

describe('Retrieval controls', () => {
  it('builds a Custom lens only once a scope is picked, clamping unknown clearance', () => {
    expect(customLens('confidential', '')).toBeNull()
    expect(customLens('confidential', 'team:forge, company,company')).toEqual({ principal: 'custom', scopes: ['company', 'team:forge'], clearance: 'confidential' })
    expect(customLens('top-secret', 'company')?.clearance).toBe('general')
  })

  it('draws the scrubber over validity marks with Now pressed when no as_of is set', () => {
    const marks = extractValidityMarks([doc('2026-03-01T00:00:00Z', null), doc('2026-06-01T00:00:00Z', null)])
    const now = renderToStaticMarkup(createElement(AsOfControl, { value: '', marks, onChange: () => {} }))
    expect(now).toContain('data-testid="as-of-scrubber"')
    expect(now).toMatch(/aria-pressed="true"[^>]*data-testid="as-of-now"/)
    expect(now).toContain('2 changes')
    const then = renderToStaticMarkup(createElement(AsOfControl, { value: '2026-03-01', marks, onChange: () => {} }))
    expect(then).toContain('value="2026-03-01"')
    expect(then).toMatch(/disabled=""[^>]*data-testid="as-of-prev"/)
  })
})

describe('context pack honours as_of', () => {
  const base = { query: 'refunds', intent: 'both' as const, budget: 2048 }

  it('forwards as_of to client.hydrate when set and omits it when unset', async () => {
    const hydrate = vi.fn(async (_input: unknown) => ({}) as never)
    await loadContextPack({ hydrate }, { ...base, asOf: '2025-01-01T00:00:00Z' })
    expect(hydrate).toHaveBeenLastCalledWith({ task: 'refunds', intent: 'both', token_budget: 2048, as_of: '2025-01-01T00:00:00Z' })
    await loadContextPack({ hydrate }, { ...base, asOf: null })
    expect(hydrate).toHaveBeenLastCalledWith({ task: 'refunds', intent: 'both', token_budget: 2048 })
    expect(hydrate.mock.lastCall?.[0]).not.toHaveProperty('as_of')
  })

  it('refetches when as_of changes', () => {
    expect(contextPackKey({ ...base, asOf: null })).not.toBe(contextPackKey({ ...base, asOf: '2025-01-01T00:00:00Z' }))
  })

  it('reaches the real hydrate endpoint with as_of', async () => {
    const pack = await loadContextPack(createKbClient('', fixtureFetch), { ...base, asOf: '2025-01-01T00:00:00Z' })
    expect(pack.token_budget).toBe(2048)
  })
})
