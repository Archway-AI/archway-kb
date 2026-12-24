import type { KbDocIndexRow } from './gaps.ts'
import { uriSegments } from './paths.ts'

export type ChangeEntry = { kind: 'single'; row: KbDocIndexRow } | { kind: 'burst'; rows: KbDocIndexRow[]; at: string; folders: string[] }

/** The folder a document sits in: `policies` for pod://acme/law/policies/x.md. */
export function folderOf(uri: string): string {
  const [, lane = '', ...rest] = uriSegments(uri)
  return rest.length > 1 ? (rest[rest.length - 2] ?? lane) : lane
}

/**
 * Groups updates that landed within `windowMs` of each other (newest first). A group of
 * `minBurst` or more is one burst entry, usually a batch re-index; smaller groups stay single rows.
 */
export function collapseBursts(rows: readonly KbDocIndexRow[], windowMs = 60_000, minBurst = 5): ChangeEntry[] {
  const sorted = [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.uri.localeCompare(b.uri))
  const out: ChangeEntry[] = []
  let i = 0
  while (i < sorted.length) {
    const first = sorted[i] as KbDocIndexRow
    const start = Date.parse(first.updated_at)
    let j = i + 1
    while (j < sorted.length && start - Date.parse((sorted[j] as KbDocIndexRow).updated_at) <= windowMs) j++
    const group = sorted.slice(i, j)
    if (group.length >= minBurst) {
      const freq = new Map<string, number>()
      for (const r of group) freq.set(folderOf(r.uri), (freq.get(folderOf(r.uri)) ?? 0) + 1)
      const folders = [...freq].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([f]) => f)
      out.push({ kind: 'burst', rows: group, at: first.updated_at, folders })
    } else {
      for (const row of group) out.push({ kind: 'single', row })
    }
    i = j
  }
  return out
}

export function burstLabel(entry: Extract<ChangeEntry, { kind: 'burst' }>, maxFolders = 2): string {
  const shown = entry.folders.slice(0, maxFolders).join(', ')
  const more = entry.folders.length > maxFolders ? ` +${entry.folders.length - maxFolders}` : ''
  return `${entry.rows.length.toLocaleString()} pages changed together · ${shown}${more}`
}
