import { describe, expect, it } from 'vitest'
import { burstLabel, collapseBursts, folderOf } from '../src/kb/bursts.ts'
import { fixture } from './helpers.ts'

const base = fixture.docs[0]?.index
if (!base) throw new Error('empty fixture')
const T = Date.parse('2026-12-20T10:00:00Z')
const row = (n: number, offsetMs: number, folder = 'runbooks') => ({ ...base, uri: `pod://acme/law/${folder}/doc-${n}.md`, updated_at: new Date(T - offsetMs).toISOString() })

describe('change bursts', () => {
  it('keeps fewer than five changes as single entries', () => {
    const out = collapseBursts([0, 1, 2, 3].map((n) => row(n, n * 1000)))
    expect(out.map((e) => e.kind)).toEqual(['single', 'single', 'single', 'single'])
  })

  it('collapses five or more changes within 60 seconds', () => {
    const out = collapseBursts([...[0, 1, 2, 3, 4].map((n) => row(n, n * 10_000, n < 3 ? 'runbooks' : 'policies')), row(9, 3_600_000)])
    expect(out.map((e) => e.kind)).toEqual(['burst', 'single'])
    const burst = out[0]
    if (burst?.kind !== 'burst') throw new Error('expected a burst')
    expect(burst.rows).toHaveLength(5)
    expect(burstLabel(burst)).toMatch(/^5 pages changed together/)
  })

  it('does not join changes more than 60 seconds apart', () => {
    const out = collapseBursts([0, 1, 2, 3, 4].map((n) => row(n, n * 61_000)))
    expect(out.every((e) => e.kind === 'single')).toBe(true)
  })

  it('names a folder by its lane-relative path', () => {
    expect(folderOf('pod://acme/law/runbooks/deploy.md')).toBe('runbooks')
  })
})
