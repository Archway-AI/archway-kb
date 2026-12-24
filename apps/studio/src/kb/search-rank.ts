import type { KbDocIndexRow } from './gaps.ts'
import { podOf } from './paths.ts'

export type LaneValue = 'law' | 'evidence'

export interface ParsedQuery {
  /** The free text, with filter tokens removed. */
  text: string
  pods: string[]
  types: string[]
  lane: LaneValue | null
}

export type FilterKind = 'pod' | 'type' | 'lane'

export interface FilterPill {
  kind: FilterKind
  value: string
  /** The token as typed, so the pill can be removed from the input. */
  token: string
}

const FILTER = /^(pod|type|lane):(\S+)$/i

/** Splits `pod:acme type:policy lane:law refund window` into filters and free text. */
export function parseQuery(raw: string): ParsedQuery & { pills: FilterPill[] } {
  const words: string[] = []
  const pills: FilterPill[] = []
  const out: ParsedQuery = { text: '', pods: [], types: [], lane: null }
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const m = FILTER.exec(token)
    const kind = m?.[1]?.toLowerCase() as FilterKind | undefined
    const value = m?.[2]?.toLowerCase() ?? ''
    if (kind === 'pod') {
      if (!out.pods.includes(value)) out.pods.push(value)
    } else if (kind === 'type') {
      if (!out.types.includes(value)) out.types.push(value)
    } else if (kind === 'lane' && (value === 'law' || value === 'evidence')) {
      out.lane = value
    } else {
      words.push(token)
      continue
    }
    pills.push({ kind, value, token })
  }
  out.text = words.join(' ')
  return { ...out, pills }
}

/** The input text without one filter token. */
export function removeToken(raw: string, token: string): string {
  const parts = raw.split(/(\s+)/)
  const at = parts.findIndex((p) => p === token)
  if (at < 0) return raw
  parts.splice(at, 1)
  return parts.join('').replace(/\s{2,}/g, ' ').trim()
}

export type MatchTier = 'exact' | 'prefix' | 'alias' | 'substring'
const TIER_SCORE: Record<MatchTier, number> = { exact: 4, prefix: 3, alias: 2, substring: 1 }

export interface RankedDoc {
  row: KbDocIndexRow
  tier: MatchTier
  /** The alias or answer that matched, for tier `alias`. */
  via: string | null
}

const uriTail = (uri: string) => (uri.split('/').pop() ?? '').replace(/\.md$/, '').replace(/[-_]+/g, ' ')

/** How one document matches the free text, or null. Exact title > title prefix > alias or answer > substring. */
export function matchDoc(row: KbDocIndexRow, text: string): Omit<RankedDoc, 'row'> | null {
  const q = text.trim().toLowerCase()
  if (!q) return null
  const title = row.document.title.toLowerCase()
  if (title === q) return { tier: 'exact', via: null }
  if (title.startsWith(q)) return { tier: 'prefix', via: null }
  for (const a of [...row.document.aliases, ...row.document.answers]) {
    const l = a.toLowerCase()
    if (l === q || l.startsWith(q) || l.includes(q)) return { tier: 'alias', via: a }
  }
  if (title.includes(q) || uriTail(row.uri).toLowerCase().includes(q) || row.uri.toLowerCase().includes(q)) return { tier: 'substring', via: null }
  return null
}

export function passesFilters(row: KbDocIndexRow, f: Pick<ParsedQuery, 'pods' | 'types' | 'lane'>, podScope: string | null): boolean {
  const pod = podOf(row.uri)
  if (f.pods.length > 0) {
    if (!f.pods.includes(pod)) return false
  } else if (podScope && pod !== podScope) return false
  if (f.types.length > 0 && !f.types.includes(row.document.type.toLowerCase())) return false
  if (f.lane && row.document.lane !== f.lane) return false
  return true
}

/**
 * The palette's instant Documents group. Filters first (an explicit `pod:` wins over the header's
 * pod scope), then match tier, then shorter titles, then alphabetical.
 */
export function rankDocs(rows: readonly KbDocIndexRow[], q: ParsedQuery, opts: { podScope?: string | null; limit?: number } = {}): RankedDoc[] {
  const limit = opts.limit ?? 8
  const podScope = opts.podScope ?? null
  const hasFilter = q.pods.length > 0 || q.types.length > 0 || q.lane !== null
  if (!q.text.trim() && !hasFilter) return []
  const out: RankedDoc[] = []
  for (const row of rows) {
    if (!passesFilters(row, q, podScope)) continue
    if (!q.text.trim()) {
      out.push({ row, tier: 'substring', via: null })
      continue
    }
    const m = matchDoc(row, q.text)
    if (m) out.push({ row, ...m })
  }
  out.sort(
    (a, b) =>
      TIER_SCORE[b.tier] - TIER_SCORE[a.tier] ||
      a.row.document.title.length - b.row.document.title.length ||
      a.row.document.title.localeCompare(b.row.document.title) ||
      a.row.uri.localeCompare(b.row.uri),
  )
  return out.slice(0, limit)
}
