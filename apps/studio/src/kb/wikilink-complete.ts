import { checkPodLink, type PodKinds } from '@archwayai/kb-contract'
import type { KbDocIndexRow } from './gaps.ts'
import { matchDoc, type MatchTier } from './search-rank.ts'

/** An open `[[` before the cursor with no closing `]]`, label bar or newline since: what the author has typed so far. */
export const OPEN_WIKILINK_RE = /\[\[([^\]|\n]*)$/

export function openWikilink(textBefore: string): { query: string; offset: number } | null {
  const m = OPEN_WIKILINK_RE.exec(textBefore)
  return m ? { query: m[1] ?? '', offset: m.index } : null
}

export interface WikilinkOption {
  collection?: string | undefined
  detail: string
  uri: string
  title: string
  /** What replaces the `[[…` the author typed. */
  insert: string
}

const TIER: Record<MatchTier, number> = { exact: 4, prefix: 3, alias: 2, substring: 1 }

/**
 * Documents an author may link from `selfUri`, best first: exact title, title prefix, alias or answer,
 * then title or URI substring. Targets the pod boundary forbids never appear, so a completion cannot
 * create a `pod-boundary` lint error. An empty query lists the same pod's documents first.
 */
export function wikilinkOptions(rows: readonly KbDocIndexRow[], query: string, opts: { selfUri: string; podKinds?: PodKinds; limit?: number }): WikilinkOption[] {
  const limit = opts.limit ?? 12
  const q = query.trim()
  const selfPod = opts.selfUri.split('/')[2] ?? ''
  const scored: { row: KbDocIndexRow; score: number }[] = []
  for (const row of rows) {
    if (row.uri === opts.selfUri) continue
    if (!checkPodLink(opts.selfUri, row.uri, opts.podKinds).ok) continue
    if (!q) {
      scored.push({ row, score: row.uri.split('/')[2] === selfPod ? 1 : 0 })
      continue
    }
    const m = matchDoc(row, q)
    if (m) scored.push({ row, score: TIER[m.tier] })
  }
  scored.sort((a, b) => b.score - a.score || a.row.document.title.length - b.row.document.title.length || a.row.document.title.localeCompare(b.row.document.title) || a.row.uri.localeCompare(b.row.uri))
  return scored.slice(0, limit).map(({ row }) => ({
    uri: row.uri,
    title: row.document.title,
    detail: row.document.lifecycle === 'superseded' ? 'Replaced' : row.document.lane === 'law' ? 'Rule' : 'Evidence',
    insert: `[[${row.uri}|${row.document.title.replace(/[[\]|]/g, '')}]]`,
  }))
}
