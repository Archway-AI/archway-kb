import { describe, expect, it } from 'vitest'
import { computeDiff, diffLines, diffStats, hunkHeader, splitLines, unifiedHunks } from '../src/kb/diff.ts'

const ops = (a: string, b: string) => diffLines(a, b).map((l) => `${l.op === 'add' ? '+' : l.op === 'del' ? '-' : ' '}${l.text}`)

describe('line diff', () => {
  it('ignores a trailing newline when splitting', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('')).toEqual([])
  })

  it('reports identical texts as context only', () => {
    expect(ops('a\nb\n', 'a\nb\n')).toEqual([' a', ' b'])
    expect(unifiedHunks(diffLines('a\nb', 'a\nb'))).toEqual([])
  })

  it('finds a minimal edit script for a replaced line', () => {
    expect(ops('a\nb\nc', 'a\nx\nc')).toEqual([' a', '-b', '+x', ' c'])
  })

  it('handles pure insertions and deletions at either end', () => {
    expect(ops('', 'a\nb')).toEqual(['+a', '+b'])
    expect(ops('a\nb', '')).toEqual(['-a', '-b'])
    expect(ops('b\nc', 'a\nb\nc\nd')).toEqual(['+a', ' b', ' c', '+d'])
  })

  it('agrees with the classic Myers example (ABCABBA -> CBABAC) on edit distance', () => {
    const lines = diffLines('A\nB\nC\nA\nB\nB\nA', 'C\nB\nA\nB\nA\nC')
    const { added, removed } = diffStats(lines)
    expect(added + removed).toBe(5)
    expect(lines.filter((l) => l.op !== 'add').map((l) => l.text).join('')).toBe('ABCABBA')
    expect(lines.filter((l) => l.op !== 'del').map((l) => l.text).join('')).toBe('CBABAC')
  })

  it('numbers lines on both sides', () => {
    const lines = diffLines('a\nb\nc', 'a\nc\nd')
    expect(lines.map((l) => [l.op, l.oldNo, l.newNo])).toEqual([
      ['context', 1, 1],
      ['del', 2, null],
      ['context', 3, 2],
      ['add', null, 3],
    ])
  })

  it('groups changes into unified hunks with three lines of context', () => {
    const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const next = [...old]
    next[1] = 'changed 2'
    next[17] = 'changed 18'
    const hunks = unifiedHunks(diffLines(old.join('\n'), next.join('\n')))
    expect(hunks.map(hunkHeader)).toEqual(['@@ -1,5 +1,5 @@', '@@ -15,6 +15,6 @@'])
    expect(hunks[0]?.lines.map((l) => l.op)).toEqual(['context', 'del', 'add', 'context', 'context', 'context'])
  })

  it('merges hunks whose context overlaps', () => {
    const old = Array.from({ length: 12 }, (_, i) => `l${i}`)
    const next = [...old]
    next[3] = 'x'
    next[8] = 'y'
    expect(unifiedHunks(diffLines(old.join('\n'), next.join('\n')))).toHaveLength(1)
  })
})

describe('capped diff', () => {
  const rebuild = (lines: ReturnType<typeof computeDiff>['lines'], side: 'old' | 'new') => lines.filter((l) => (side === 'old' ? l.op !== 'add' : l.op !== 'del')).map((l) => l.text)

  it('stays exact for small inputs', () => {
    const out = computeDiff('a\nb\nc', 'a\nx\nc')
    expect(out.simplified).toBe(false)
    expect(out.summary).toBeNull()
    expect(out.lines.map((l) => l.op)).toEqual(['context', 'del', 'add', 'context'])
  })

  it('diffs a 50,000-line edit in under 200ms, simplified but still a valid edit script', () => {
    const old = Array.from({ length: 50_000 }, (_, i) => `line ${i}`)
    const next = old.map((l, i) => (i % 97 === 0 ? `${l} changed` : l)).filter((_, i) => i % 1013 !== 5)
    const start = performance.now()
    const out = computeDiff(old.join('\n'), next.join('\n'))
    const ms = performance.now() - start
    expect(ms).toBeLessThan(200)
    expect(out.simplified).toBe(true)
    expect(out.summary).toBeNull()
    expect(rebuild(out.lines, 'old')).toEqual(old)
    expect(rebuild(out.lines, 'new')).toEqual(next)
    const { added, removed } = diffStats(out.lines)
    expect(added).toBeLessThan(1_000)
    expect(removed).toBeLessThan(1_100)
  })

  it('falls back to a bounded summary when nothing anchors two huge texts', () => {
    const old = Array.from({ length: 30_000 }, (_, i) => `old ${i}`).join('\n')
    const next = Array.from({ length: 30_000 }, (_, i) => `new ${i}`).join('\n')
    const start = performance.now()
    const out = computeDiff(old, next)
    expect(performance.now() - start).toBeLessThan(200)
    expect(out.simplified).toBe(true)
    expect(out.summary).toEqual({ oldLines: 30_000, newLines: 30_000, omittedOld: 29_600, omittedNew: 29_600 })
    expect(out.lines).toHaveLength(800)
  })

  // Lopsided inputs pass the n*m and n+m bounds but would make Myers' O((n+m)²) trace allocate gigabytes.
  const memory = () => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers
  const bounded = <T,>(oldText: string, newText: string, run: (o: string, n: string) => T) => {
    const before = memory()
    const start = performance.now()
    const out = run(oldText, newText)
    const ms = performance.now() - start
    return { out, ms, grew: memory() - before }
  }
  const xs = (count: number) => Array<string>(count).fill('x').join('\n')

  it('bounds the trace for 2 lines vs 124,000 lines', () => {
    const newText = xs(124_000)
    const { out, ms, grew } = bounded('a\nb', newText, computeDiff)
    expect(ms).toBeLessThan(200)
    expect(out.simplified).toBe(true)
    expect(grew).toBeLessThan(64 * 1024 * 1024)
  })

  it('bounds the trace for 1 line vs 19,999 lines', () => {
    const newText = xs(19_999)
    const { out, ms, grew } = bounded('a', newText, computeDiff)
    expect(ms).toBeLessThan(200)
    expect(out.simplified).toBe(true)
    expect(out.summary).toBeNull()
    expect(rebuild(out.lines, 'old')).toEqual(['a'])
    expect(rebuild(out.lines, 'new')).toHaveLength(19_999)
    expect(grew).toBeLessThan(64 * 1024 * 1024)
  })

  it('applies the same trace guard to the exact diffLines path', () => {
    const newText = xs(19_999)
    const { out, ms, grew } = bounded('a', newText, (o, n) => ({ lines: diffLines(o, n) }))
    expect(ms).toBeLessThan(200)
    expect(out.lines).toHaveLength(20_000)
    expect(grew).toBeLessThan(64 * 1024 * 1024)
  })
})
