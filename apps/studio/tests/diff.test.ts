import { describe, expect, it } from 'vitest'
import { diffLines, diffStats, hunkHeader, splitLines, unifiedHunks } from '../src/kb/diff.ts'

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
