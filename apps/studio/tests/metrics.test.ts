import { describe, expect, it } from 'vitest'
import { HYGIENE_QUEUES } from '../src/kb/hygiene.ts'
import { HOME_METRIC_IDS, METRIC_DEFS, metricCounts, metricDef, sourceLevelGuard } from '../src/kb/metrics.ts'
import { fixture } from './helpers.ts'

const rows = fixture.docs.map((d) => d.index)
const NOW = Date.parse('2026-12-23T12:00:00Z')

describe('metric definitions', () => {
  it('counts each hygiene queue exactly as the queue filters it', () => {
    const counts = metricCounts(rows, NOW)
    for (const q of HYGIENE_QUEUES) {
      const def = metricDef(q.id)
      expect(def.id).toBe(q.id)
      expect(counts.get(q.id)).toBe(def.rows(rows, NOW, {})?.length)
    }
  })

  it('has every Home tile defined and an orphans metric that needs the graph', () => {
    for (const id of HOME_METRIC_IDS) expect(METRIC_DEFS.some((m) => m.id === id)).toBe(true)
    expect(metricCounts(rows, NOW).get('orphans')).toBeNull()
    expect(metricCounts(null, NOW).get('broken-links')).toBeNull()
  })

  it('guards source-level queues at 80 percent', () => {
    expect(sourceLevelGuard(80, 100)).toBe(true)
    expect(sourceLevelGuard(79, 100)).toBe(false)
    expect(sourceLevelGuard(0, 0)).toBe(false)
  })
})
