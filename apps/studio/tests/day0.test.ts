import { describe, expect, it } from 'vitest'
import { DAY0_STEPS, EMPTY_DAY0, deriveDay0, parseDay0 } from '../src/kb/day0.ts'

describe('Day-0 checklist', () => {
  it('tolerates anything stored under the key', () => {
    expect(parseDay0(null)).toEqual(EMPTY_DAY0)
    expect(parseDay0('{not json')).toEqual(EMPTY_DAY0)
    expect(parseDay0('{"connected":"yes","recallHit":true}')).toEqual({ connected: false, recallHit: true })
  })

  it('never completes a step from unknown server facts', () => {
    const s = deriveDay0({ pods: null, docCount: null }, EMPTY_DAY0)
    expect(s.steps.map((x) => x.id)).toEqual(DAY0_STEPS.map((x) => x.id))
    expect(s.steps.every((x) => !x.done)).toBe(true)
    expect(s.current).toBe('start')
    expect(s.complete).toBe(false)
  })

  it('advances on server facts, then on the two local marks, and only then is done', () => {
    expect(deriveDay0({ pods: 1, docCount: 0 }, EMPTY_DAY0).current).toBe('index')
    expect(deriveDay0({ pods: 1, docCount: 12 }, EMPTY_DAY0).current).toBe('connect')
    expect(deriveDay0({ pods: 1, docCount: 12 }, { connected: true, recallHit: false }).current).toBe('recall')
    const done = deriveDay0({ pods: 1, docCount: 12 }, { connected: true, recallHit: true })
    expect(done.current).toBe('done')
    expect(done.complete).toBe(true)
    expect(done.steps.find((x) => x.id === 'done')?.done).toBe(true)
  })

  it('reports the first missing step even when a later one is marked', () => {
    const s = deriveDay0({ pods: 0, docCount: 0 }, { connected: true, recallHit: true })
    expect(s.current).toBe('start')
    expect(s.steps.filter((x) => x.done).map((x) => x.id)).toEqual(['connect', 'recall'])
  })
})
