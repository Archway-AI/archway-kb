import { expect, it } from 'vitest'
import { timelineGroups } from '../src/kb/timeline.ts'

it('counts every filtered document in the month even when the visible window ends mid-month', () => {
  const rows = ['2026-12-04', '2026-11-22', '2026-11-09'].map(updated_at => ({ updated_at, uri: updated_at }))
  const months = timelineGroups(rows.slice(0, 2), rows)
  expect(months.map(month => month.total)).toEqual([1, 2])
  expect(months.flatMap(month => month.rows)).toEqual(rows.slice(0, 2))
})
