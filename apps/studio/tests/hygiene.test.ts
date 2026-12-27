import { describe, expect, it } from 'vitest'
import { HYGIENE_QUEUES, filterQueue, hygieneQueue } from '../src/kb/hygiene.ts'
import type { KbDocIndexRow } from '../src/kb/gaps.ts'
import { parse } from 'yaml'
import { splitFrontmatter } from '../src/kb/markdown.ts'
import { fixture } from './helpers.ts'

const NOW = Date.parse('2026-12-23T12:00:00Z')
const base = fixture.byUri.get('pod://archway/law/runbooks/deploy-checklist.md')?.index as KbDocIndexRow
const row = (patch: Partial<Omit<KbDocIndexRow, 'document'>> & { document?: Partial<KbDocIndexRow['document']> }): KbDocIndexRow => ({
  ...base,
  size_bytes: 2000,
  dated_headers: 0,
  supersession_phrases: 0,
  broken_links: 0,
  unnormalized_edges: 0,
  ...patch,
  document: { ...base.document, tldr: 'ok', answers: ['a'], lifecycle: 'active', type: 'policy', valid_until: null, ...patch.document },
})
const inQueue = (id: string, r: KbDocIndexRow) => hygieneQueue(id).match(r, NOW)

describe('hygiene queues', () => {
  it('separates missing summaries and long drafts from broader checks', () => {
    expect(inQueue('no-summary', row({ document: { tldr: ' ' } }))).toBe(true)
    expect(inQueue('no-summary', row({ document: { answers: [] } }))).toBe(false)
    expect(inQueue('long-drafts', row({ size_bytes: 16000, document: { lifecycle: 'draft' } }))).toBe(true)
    expect(inQueue('long-drafts', row({ size_bytes: 16000 }))).toBe(false)
  })

  it('keeps the broader checks available', () => {
    expect(HYGIENE_QUEUES.map((q) => q.label)).toEqual(['Says it is replaced, but still active', 'Too long', 'Drafts and proposals', 'Broken links', 'No summary or questions', 'Past its end date', 'No summary', 'Long drafts'])
  })

  it('a clean active document is in no queue', () => {
    expect(HYGIENE_QUEUES.filter((q) => q.match(row({}), NOW))).toEqual([])
  })

  it('flags each rule at its threshold', () => {
    expect(inQueue('zombie-active', row({ supersession_phrases: 1 }))).toBe(true)
    expect(inQueue('zombie-active', row({ supersession_phrases: 1, document: { lifecycle: 'draft' } }))).toBe(false)
    expect(inQueue('append-log-bloat', row({ size_bytes: 15 * 1024 + 1 }))).toBe(true)
    expect(inQueue('append-log-bloat', row({ size_bytes: 15 * 1024 }))).toBe(false)
    expect(inQueue('append-log-bloat', row({ dated_headers: 2 }))).toBe(true)
    expect(inQueue('draft-proposed', row({ document: { lifecycle: 'proposed' } }))).toBe(true)
    expect(inQueue('broken-links', row({ unnormalized_edges: 1 }))).toBe(true)
    expect(inQueue('missing-tldr', row({ document: { tldr: '  ' } }))).toBe(true)
    expect(inQueue('missing-tldr', row({ document: { answers: [] } }))).toBe(true)
    expect(inQueue('overdue-runbooks', row({ document: { type: 'runbook', valid_until: '2026-12-01T00:00:00Z' } }))).toBe(true)
    expect(inQueue('overdue-runbooks', row({ document: { type: 'runbook', valid_until: '2027-01-01T00:00:00Z' } }))).toBe(false)
  })

  it('filters all 1,500 fixture rows well under 50 ms per queue', () => {
    const rows = fixture.docs.map((d) => d.index)
    for (const q of HYGIENE_QUEUES) {
      const t = performance.now()
      const out = filterQueue(rows, q, NOW)
      expect(performance.now() - t).toBeLessThan(50)
      expect(out.length).toBeGreaterThan(0)
    }
  })

  it('defines unnormalized_edges as the Rust analyzer does: frontmatter edges not in canonical form', () => {
    expect(hygieneQueue('broken-links').description).toMatch(/links in the document details with the wrong format/)
    expect(hygieneQueue('broken-links').description).not.toMatch(/bare path/)
    const loose = (source: string) => {
      const front = parse(splitFrontmatter(source).frontmatter ?? '') as { edges?: Array<{ to: string }> } | null
      return (front?.edges ?? []).filter((e) => !/^\[\[[^\]]+\]\]$/.test(e.to)).length
    }
    const counts = fixture.docs.map((d) => [d.index.unnormalized_edges, loose(String(d.source))])
    expect(counts.filter(([index, source]) => index !== source)).toEqual([])
    expect(counts.some(([index]) => (index ?? 0) > 0)).toBe(true)
  })
})

