import type { KbDocIndexRow } from './gaps.ts'
import { HYGIENE_QUEUES, type HygieneQueue } from './hygiene.ts'

export interface MetricContext {
  /** URIs with no link in or out. Undefined until the vault graph has loaded. */
  orphanUris?: ReadonlySet<string>
}

export interface MetricDef {
  id: string
  label: string
  description: string
  /** Rows in this queue, or null when the data it needs is not loaded. */
  rows: (rows: readonly KbDocIndexRow[], now: number, ctx?: MetricContext) => KbDocIndexRow[] | null
  reason: (row: KbDocIndexRow) => string
}

const fromQueue = (q: HygieneQueue): MetricDef => ({
  id: q.id,
  label: q.label,
  description: q.description,
  rows: (rows, now) => rows.filter((r) => q.match(r, now)),
  reason: q.reason,
})

export const ORPHANS_METRIC: MetricDef = {
  id: 'orphans',
  label: 'Not linked to anything',
  description: 'Documents with no typed link in or out.',
  rows: (rows, _now, ctx) => (ctx?.orphanUris ? rows.filter((r) => ctx.orphanUris?.has(r.uri)) : null),
  reason: () => 'no links in or out',
}

/** One source of truth for the Home health tiles and the Health screen, so their counts agree. */
export const METRIC_DEFS: readonly MetricDef[] = [...HYGIENE_QUEUES.map(fromQueue), ORPHANS_METRIC]

/** The four tiles Home shows. */
export const HOME_METRIC_IDS = ['broken-links', 'zombie-active', 'missing-tldr', 'overdue-runbooks'] as const

export function metricDef(id: string | null | undefined): MetricDef {
  return METRIC_DEFS.find((m) => m.id === id) ?? (METRIC_DEFS[0] as MetricDef)
}

/** Counts per metric; null means unknown, shown as a dash, never 0. */
export function metricCounts(rows: readonly KbDocIndexRow[] | null, now: number, ctx?: MetricContext): Map<string, number | null> {
  return new Map(METRIC_DEFS.map((m) => [m.id, rows ? (m.rows(rows, now, ctx)?.length ?? null) : null]))
}

export const SOURCE_LEVEL_RATIO = 0.8

/**
 * True when a queue catches 80% or more of what it looked at: the rule, or the source it reads,
 * is the problem, not the individual documents.
 */
export function sourceLevelGuard(matches: number, total: number): boolean {
  return total > 0 && matches / total >= SOURCE_LEVEL_RATIO
}
