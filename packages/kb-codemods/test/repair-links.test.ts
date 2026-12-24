import { describe, expect, it } from 'vitest'
import { repairLinksAndEdges } from '../src/links.ts'
import { splitLines, tableCells } from '../src/markdown.ts'
import { changed, mini, opts, twice } from './helpers.ts'

const P = 'Wiki/Decisions/Pricing Policy.md'

function tableRows(text: string): string[] {
  return splitLines(text)
    .filter((l) => l.kind === 'table')
    .map((l) => l.text)
}

describe('repair-links-and-edges', () => {
  it('escapes alias pipes inside tables so every row keeps the header cell count', () => {
    const files = mini()
    const before = tableRows(files.get(P) as string)
    expect(before.map((r) => tableCells(r).length)).not.toEqual(before.map(() => 3))
    const text = repairLinksAndEdges.run(files, opts()).files.get(P) as string
    const rows = tableRows(text)
    expect(rows.map((r) => tableCells(r).length)).toEqual(rows.map(() => 3))
    expect(text).toContain('| Floor price | Finance | [[Refund Runbook\\|refunds]] |')
    expect(text).toContain('| Ceiling | Sales | [[Billing Hub\\|hub]] |')
    expect(text).toContain('| Escalation | Ops | [[Ops Hub\\|ops]] |')
  })

  it('unescapes alias pipes outside tables and leaves code untouched', () => {
    const text = repairLinksAndEdges.run(mini(), opts()).files.get(P) as string
    expect(text).toContain('[[Old Pricing|old]]')
    expect(text).toContain('Example only: [[Fake Link|not real]] stays as written.')
  })

  it('retargets a broken link only when exactly one document matches', () => {
    const r = repairLinksAndEdges.run(mini(), opts())
    const text = r.files.get(P) as string
    expect(text).toContain('[[Wiki/Decisions/Discount Ladder|discount ladder]]')
    expect(r.files.get('Wiki/MeetingNotes/2026-03-04 Pricing Sync.md')).toContain('[[Wiki/Decisions/Pricing Policy|pricing policy]]')
    expect(text).toContain('[[Nowhere Doc]]')
    expect(text).toContain('[[Status Page]]')
    expect(r.findings).toContainEqual(expect.objectContaining({ path: P, code: 'dangling_link', data: expect.objectContaining({ target: 'Nowhere Doc' }) }))
    expect(r.findings).toContainEqual(
      expect.objectContaining({
        path: P,
        code: 'ambiguous_link',
        data: expect.objectContaining({ candidates: ['Wiki/Decisions/Status Page.md', 'Wiki/Runbooks/Status Page.md'] }),
      }),
    )
  })

  it('normalizes edge targets to canonical IDs and leaves symbol edges alone', () => {
    const text = repairLinksAndEdges.run(mini(), opts()).files.get(P) as string
    expect(text).toContain('    - Wiki/Runbooks/Refund Runbook\n')
    expect(text).toContain('    - Wiki/Hubs/Billing Hub\n')
    expect(text).toContain('    - Wiki/Decisions/Discount Ladder\n')
    expect(text).toContain('    - pricing::floor\n')
  })

  it('is idempotent', () => {
    const { first, second } = twice(repairLinksAndEdges, mini(), opts())
    expect(first.edits.length).toBeGreaterThan(0)
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })
})
