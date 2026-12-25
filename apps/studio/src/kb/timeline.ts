import type { KbDocIndexRow } from './gaps.ts'

/** `2026-12` → rows updated that month, newest month first, so stale pages stand out. */
export function timelineGroups<R extends Pick<KbDocIndexRow, 'uri' | 'updated_at'>>(rows: readonly R[]): { month: string; rows: R[] }[] {
  const by = new Map<string, R[]>()
  for (const r of [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.uri.localeCompare(b.uri))) {
    const m = r.updated_at.slice(0, 7)
    const list = by.get(m)
    if (list) list.push(r)
    else by.set(m, [r])
  }
  return [...by].map(([month, list]) => ({ month, rows: list }))
}

export const monthLabel = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
