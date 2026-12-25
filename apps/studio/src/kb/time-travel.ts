// Bi-temporal `as_of` helpers for Retrieval and the Reader. `as_of` filters by each document's
// validity window; the index keeps current content only, so nothing here restores old wording.

/** The caption every as-of view shows. */
export const AS_OF_CAPTION = 'As-of filters by each document’s validity window. It does not restore earlier wording. Archway Knowledge keeps current content only.'

interface Validity {
  valid_from: string | null
  valid_until: string | null
}

/** One day on which validity windows open or close. */
export interface ValidityMark {
  /** `YYYY-MM-DD`, UTC. */
  date: string
  /** Midnight UTC of `date`. */
  iso: string
  starts: number
  ends: number
}

const day = (iso: string | null): string | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10)
}

/** Sorted, unique validity boundaries across `rows`, with how many windows open and close on each day. */
export function extractValidityMarks(rows: readonly { document: Validity }[]): ValidityMark[] {
  const by = new Map<string, ValidityMark>()
  const add = (when: string | null, key: 'starts' | 'ends') => {
    const date = day(when)
    if (!date) return
    const mark = by.get(date) ?? { date, iso: `${date}T00:00:00Z`, starts: 0, ends: 0 }
    mark[key]++
    by.set(date, mark)
  }
  for (const r of rows) {
    add(r.document.valid_from, 'starts')
    add(r.document.valid_until, 'ends')
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/** A URL `as_of` (`YYYY-MM-DD` or any ISO instant) as the ISO instant the server takes, or null. */
export function asOfIso(value: string | null | undefined): string | null {
  const v = value?.trim()
  if (!v) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? null : `${v}T00:00:00Z`
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** The mark index nearest `iso`, for the scrubber. -1 when there are no marks. */
export function nearestMark(marks: readonly ValidityMark[], iso: string | null): number {
  if (marks.length === 0) return -1
  const t = iso ? Date.parse(iso) : Date.now()
  let best = 0
  for (let i = 1; i < marks.length; i++) {
    if (Math.abs(Date.parse(marks[i]?.iso ?? '') - t) < Math.abs(Date.parse(marks[best]?.iso ?? '') - t)) best = i
  }
  return best
}

export interface RankedHit {
  uri: string
  title: string
}

export interface RankChange {
  uri: string
  title: string
  nowRank: number
  thenRank: number
  /** `nowRank - thenRank`: positive means it ranks higher as of then. */
  delta: number
}

export interface AsOfDiff<H extends RankedHit> {
  /** In the as-of results, not in the current ones. */
  entered: H[]
  /** In the current results, gone as of then. */
  left: H[]
  rankChanges: RankChange[]
}

/** First rank (1-based) of each document, so two chunks of one document count once. */
const ranks = <H extends RankedHit>(hits: readonly H[]) => {
  const out = new Map<string, { rank: number; hit: H }>()
  for (const h of hits) if (!out.has(h.uri)) out.set(h.uri, { rank: out.size + 1, hit: h })
  return out
}

/** Document-level difference between the current hits and the as-of hits. */
export function diffAsOfHits<H extends RankedHit>(nowHits: readonly H[], thenHits: readonly H[]): AsOfDiff<H> {
  const now = ranks(nowHits)
  const then = ranks(thenHits)
  const entered = [...then.values()].filter((t) => !now.has(t.hit.uri)).map((t) => t.hit)
  const left = [...now.values()].filter((n) => !then.has(n.hit.uri)).map((n) => n.hit)
  const rankChanges: RankChange[] = []
  for (const [uri, n] of now) {
    const t = then.get(uri)
    if (t && t.rank !== n.rank) rankChanges.push({ uri, title: n.hit.title, nowRank: n.rank, thenRank: t.rank, delta: n.rank - t.rank })
  }
  rankChanges.sort((a, b) => a.thenRank - b.thenRank)
  return { entered, left, rankChanges }
}

export type ValidityAt = { valid: true } | { valid: false; reason: 'before_valid_from' | 'after_valid_until'; boundary: string }

/** Whether `doc` is inside its validity window at `asOfIso`: `valid_from <= as_of < valid_until`, as the engine filters. */
export function checkDocValidityAt(doc: Validity, asOfIso: string): ValidityAt {
  const t = Date.parse(asOfIso)
  if (Number.isNaN(t)) return { valid: true }
  if (doc.valid_from && Date.parse(doc.valid_from) > t) return { valid: false, reason: 'before_valid_from', boundary: doc.valid_from }
  if (doc.valid_until && Date.parse(doc.valid_until) <= t) return { valid: false, reason: 'after_valid_until', boundary: doc.valid_until }
  return { valid: true }
}

/** The Reader banner for a document outside its window: `Not valid on 2026-05-01 (valid from 2026-06-01)`. */
export function notValidText(doc: Validity, asOfIso: string): string | null {
  const v = checkDocValidityAt(doc, asOfIso)
  if (v.valid) return null
  const parts = [doc.valid_from ? `valid from ${doc.valid_from.slice(0, 10)}` : null, doc.valid_until ? `valid until ${doc.valid_until.slice(0, 10)}` : null].filter(Boolean)
  return `Not valid on ${asOfIso.slice(0, 10)} (${parts.join(' / ')})`
}
