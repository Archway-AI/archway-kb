import { type Options, QUEUES, type Queue } from './codemod.ts'
import type { Doc } from './doc.ts'
import { docsOf, type Files, readRedirects } from './layout.ts'
import { PIPELINE } from './pipeline.ts'
import { type Resolution, Resolver } from './resolve.ts'

export interface QueueCount {
  total: number
  byCode: Record<string, number>
}

export type QueueCounts = Record<Queue, QueueCount>

/**
 * Counts every defect in a snapshot by running each codemod as a detector:
 * an edit it would make with a queue is one fixable defect, a finding is one
 * defect that needs a person.
 */
export function queueCounts(files: Files, opts: Options): QueueCounts {
  const counts = Object.fromEntries(QUEUES.map((q) => [q, { total: 0, byCode: {} }])) as QueueCounts
  const bump = (queue: Queue, code: string) => {
    const c = counts[queue]
    c.total++
    c.byCode[code] = (c.byCode[code] ?? 0) + 1
  }
  for (const codemod of PIPELINE) {
    const r = codemod.run(files, opts)
    for (const e of r.edits) if (e.queue) bump(e.queue, e.code)
    for (const f of r.findings) bump(f.queue, f.code)
  }
  for (const c of Object.values(counts)) c.byCode = Object.fromEntries(Object.entries(c.byCode).sort())
  return counts
}

export interface GoldEntry {
  ref: string
  resolved: boolean
  path: string | null
  via: string | null
}

export interface GoldReport {
  total: number
  resolved: number
  survival: number
  missing: GoldEntry[]
  entries: GoldEntry[]
}

export function parseGold(json: string): string[] {
  const data: unknown = JSON.parse(json)
  const list = Array.isArray(data) ? data : (data as { entries?: unknown })?.entries
  if (!Array.isArray(list)) throw new Error('gold manifest must be a JSON array or { "entries": [...] }')
  return list.map((e) => {
    if (typeof e === 'string') return e
    const ref = (e as { ref?: unknown; path?: unknown; slug?: unknown })?.ref ?? (e as { path?: unknown }).path ?? (e as { slug?: unknown }).slug
    if (typeof ref !== 'string') throw new Error(`gold entry has no ref/path/slug: ${JSON.stringify(e)}`)
    return ref
  })
}

/**
 * A gold ref survives when it resolves to exactly one document by path,
 * pod-relative path, redirect, title or alias, and any `superseded_by`
 * chain from there also resolves.
 */
export function goldSurvival(files: Files, gold: readonly string[], opts: Options): GoldReport {
  const docs = docsOf(files)
  const resolver = new Resolver(docs, readRedirects(files), opts.pod)
  const byPath = new Map(docs.map((d) => [d.path, d]))
  const inPod = `${opts.pod}/law/.gold.md`
  const entries = gold.map((ref): GoldEntry => {
    let res: Resolution = resolver.resolve('', ref)
    if (res.status !== 'ok') res = resolver.resolve(inPod, ref)
    if (res.status !== 'ok') return { ref, resolved: false, path: null, via: res.status }
    const chain = followSupersession(res.path, byPath, resolver)
    return chain ? { ref, resolved: true, path: chain.path, via: chain.hops > 0 ? `${res.via}+superseded_by` : res.via } : { ref, resolved: false, path: res.path, via: 'broken_superseded_by' }
  })
  const resolved = entries.filter((e) => e.resolved).length
  return { total: entries.length, resolved, survival: entries.length === 0 ? 1 : resolved / entries.length, missing: entries.filter((e) => !e.resolved), entries }
}

function followSupersession(start: string, byPath: Map<string, Doc>, resolver: Resolver): { path: string; hops: number } | null {
  let path = start
  const seen = new Set([path])
  for (let hops = 0; ; hops++) {
    const doc = byPath.get(path)
    const next = doc?.editable && doc.str('lifecycle') === 'superseded' ? doc.str('superseded_by') : null
    if (next === null) return { path, hops }
    const res = resolver.resolve(path, next)
    if (res.status !== 'ok' || seen.has(res.path)) return null
    seen.add(res.path)
    path = res.path
  }
}

export interface AuditSide {
  counts: QueueCounts
  gold: GoldReport | null
}

export interface AuditReport {
  queues: Record<Queue, { before: number; after: number; beforeByCode: Record<string, number>; afterByCode: Record<string, number> }>
  gold: { before: GoldReport; after: GoldReport } | null
}

/** Queue counts and gold survival for one snapshot. */
export function auditSide(files: Files, opts: Options, gold: readonly string[] | null): AuditSide {
  return { counts: queueCounts(files, opts), gold: gold ? goldSurvival(files, gold, opts) : null }
}

export function combineAudit(before: AuditSide, after: AuditSide): AuditReport {
  const queues = Object.fromEntries(
    QUEUES.map((q) => [
      q,
      { before: before.counts[q].total, after: after.counts[q].total, beforeByCode: before.counts[q].byCode, afterByCode: after.counts[q].byCode },
    ]),
  ) as AuditReport['queues']
  return { queues, gold: before.gold && after.gold ? { before: before.gold, after: after.gold } : null }
}

export function audit(before: Files, after: Files, opts: Options, gold: readonly string[] | null): AuditReport {
  return combineAudit(auditSide(before, opts, gold), auditSide(after, opts, gold))
}

export function auditMarkdown(report: AuditReport): string {
  const rows = QUEUES.map((q) => {
    const r = report.queues[q]
    const left = Object.entries(r.afterByCode)
      .map(([c, n]) => `${c} ${n}`)
      .join(', ')
    return `| ${q} | ${r.before} | ${r.after} | ${left || '-'} |`
  })
  const out = ['# Vault hygiene audit', '', '| Queue | Before | After | Left for review |', '| --- | ---: | ---: | --- |', ...rows, '']
  if (report.gold) {
    const g = report.gold
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`
    out.push('## Gold survival', '', `Before: ${g.before.resolved}/${g.before.total} (${pct(g.before.survival)}). After: ${g.after.resolved}/${g.after.total} (${pct(g.after.survival)}).`, '')
    for (const m of g.after.missing) out.push(`- Not resolvable after: \`${m.ref}\` (${m.via})`)
    if (g.after.missing.length > 0) out.push('')
  }
  return out.join('\n')
}
