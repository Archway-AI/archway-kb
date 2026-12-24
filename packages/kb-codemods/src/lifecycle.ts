import type { LIFECYCLES } from './contract.ts'
import type { Codemod, Edit, Finding } from './codemod.ts'
import type { Doc } from './doc.ts'
import { docsOf, readRedirects, refFor } from './layout.ts'
import { parseWikilink, splitLines } from './markdown.ts'
import { Resolver } from './resolve.ts'
import { isClientFolder } from './rules.ts'

export type Lifecycle = (typeof LIFECYCLES)[number]

/** Every legacy wiki status string we have seen, keyed by its normalized form. */
export const STATUS_MAP: Readonly<Record<string, Lifecycle>> = {
  draft: 'draft',
  wip: 'draft',
  'in-progress': 'draft',
  todo: 'draft',
  stub: 'draft',
  idea: 'draft',
  sketch: 'draft',
  emerging: 'draft',
  exploring: 'draft',
  evaluating: 'draft',
  spark: 'draft',
  open: 'draft',
  'post-meeting': 'draft',
  proposed: 'proposed',
  proposal: 'proposed',
  rfc: 'proposed',
  review: 'proposed',
  'in-review': 'proposed',
  pending: 'proposed',
  'partially-ratified': 'proposed',
  active: 'active',
  complete: 'active',
  completed: 'active',
  done: 'active',
  canonical: 'active',
  approved: 'active',
  accepted: 'active',
  current: 'active',
  living: 'active',
  published: 'active',
  final: 'active',
  stable: 'active',
  live: 'active',
  decided: 'active',
  ratified: 'active',
  resolved: 'active',
  reviewed: 'active',
  committed: 'active',
  realized: 'active',
  designed: 'active',
  'refined-by-implementation': 'active',
  superseded: 'superseded',
  replaced: 'superseded',
  retired: 'retired',
  deprecated: 'retired',
  archived: 'retired',
  obsolete: 'retired',
  legacy: 'retired',
  abandoned: 'retired',
  rejected: 'retired',
  parked: 'retired',
  'not-applicable': 'retired',
}

export function normalizeStatus(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, '-')
}

/** The lifecycle a doc would have after normalization, or null if it cannot be derived. */
export function effectiveLifecycle(doc: Doc): Lifecycle | null {
  if (!doc.editable) return null
  const raw = doc.str('lifecycle') ?? doc.str('status')
  return raw === null ? null : (STATUS_MAP[normalizeStatus(raw)] ?? null)
}

const ZOMBIE_WINDOW = 3072
/** Markers that say a page is no longer current. Uppercase-only words avoid prose like "the deprecated API". */
const MARKER_RE =
  /\b(superseded by|replaced by|moved to)\s*:?\s*(?=!?\[\[)|\b(SUPERSEDED(?: BY)?|DEPRECATED|OBSOLETE|MOVED TO|REPLACED BY)\b|\[!(deprecated|superseded|obsolete)\]/gi
const UPPER_ONLY = /^(SUPERSEDED(?: BY)?|DEPRECATED|OBSOLETE|MOVED TO|REPLACED BY)$/

interface ZombieSignal {
  markers: string[]
  target: string | null
}

function zombieSignal(doc: Doc): ZombieSignal | null {
  const head = splitLines(doc.body.slice(0, ZOMBIE_WINDOW)).filter((l) => l.kind !== 'code')
  const markers: string[] = []
  let target: string | null = null
  for (const line of head) {
    for (const m of line.text.matchAll(MARKER_RE)) {
      if (m[2] && !UPPER_ONLY.test(m[2])) continue
      markers.push(m[0].trim().replace(/\s*:$/, ''))
      if (target === null) {
        const link = /!?\[\[([^[\]\n]+?)\]\]/.exec(line.text.slice(m.index))
        if (link && /superseded|replaced|moved/i.test(m[0])) target = parseWikilink(false, link[1] as string).target
      }
    }
  }
  const explicit = doc.str('superseded_by')
  if (explicit !== null) return { markers: [...markers, 'superseded_by'], target: explicit }
  return markers.length > 0 ? { markers: [...new Set(markers)], target } : null
}

export const normalizeLifecycle: Codemod = {
  name: 'normalize-lifecycle',
  run(input, opts) {
    const files = new Map(input)
    const docs = docsOf(files)
    const resolver = new Resolver(docs, readRedirects(files), opts.pod)
    const edits: Edit[] = []
    const findings: Finding[] = []

    for (const doc of docs) {
      if (isClientFolder(doc.path)) continue
      if (!doc.editable) {
        findings.push({ path: doc.path, code: 'malformed_frontmatter', queue: 'lifecycle_drift', detail: doc.error as string })
        continue
      }
      unwrapSupersededBy(doc, edits, findings)
      normalize(doc, edits, findings)
      const lc = doc.str('lifecycle')
      if (lc === 'active') zombie(doc, resolver, opts.applySafeSupersessions, edits, findings)
      const out = doc.render()
      if (out !== doc.original) files.set(doc.path, out)
    }
    return { files, edits, findings }
  },
}

/** Legacy wikis sometimes write `superseded_by: [target]`; the contract wants one string. */
function unwrapSupersededBy(doc: Doc, edits: Edit[], findings: Finding[]): void {
  const value = doc.get('superseded_by')
  if (value === null || typeof value !== 'object') return
  const only = Array.isArray(value) && value.length === 1 ? value[0] : undefined
  if (typeof only === 'string' && only.trim() !== '') {
    doc.set('superseded_by', only)
    edits.push({ path: doc.path, code: 'superseded_by_unwrapped', queue: 'lifecycle_drift', detail: `[${only}] -> ${only}`, from: value, to: only })
    return
  }
  findings.push({ path: doc.path, code: 'malformed_superseded_by', queue: 'lifecycle_drift', detail: 'superseded_by must name exactly one document', data: { superseded_by: value } })
}

function normalize(doc: Doc, edits: Edit[], findings: Finding[]): void {
  const lifecycle = doc.str('lifecycle')
  const status = doc.str('status')
  const path = doc.path
  if (lifecycle === null && status === null) {
    findings.push({ path, code: 'missing_lifecycle', queue: 'lifecycle_drift', detail: 'no lifecycle or status field' })
    return
  }
  const raw = [lifecycle, status].filter((v): v is string => v !== null)
  const mapped = raw.map((v) => STATUS_MAP[normalizeStatus(v)])
  const unknown = raw.filter((_, i) => mapped[i] === undefined)
  if (unknown.length > 0) {
    findings.push({ path, code: 'unknown_status', queue: 'lifecycle_drift', detail: `no rule maps ${JSON.stringify(unknown)}`, data: { lifecycle, status } })
    return
  }
  if (new Set(mapped).size > 1) {
    findings.push({ path, code: 'status_conflict', queue: 'lifecycle_drift', detail: 'lifecycle and status disagree', data: { lifecycle, status } })
    return
  }
  const next = mapped[0] as Lifecycle
  if (next === 'superseded' && doc.str('superseded_by') === null) {
    findings.push({ path, code: 'superseded_without_target', queue: 'lifecycle_drift', detail: 'superseded needs superseded_by', data: { lifecycle, status } })
    return
  }
  if (lifecycle === next && status === null) return
  doc.set('lifecycle', next)
  doc.delete('status')
  edits.push({ path, code: 'lifecycle_normalized', queue: 'lifecycle_drift', detail: `${status ?? lifecycle} -> ${next}`, from: status ?? lifecycle, to: next })
}

function zombie(doc: Doc, resolver: Resolver, applySafe: boolean, edits: Edit[], findings: Finding[]): void {
  const signal = zombieSignal(doc)
  if (!signal) return
  const res = signal.target === null ? null : resolver.resolve(doc.path, signal.target)
  const resolvedPath = res?.status === 'ok' && res.path !== doc.path ? res.path : null
  const proposal = {
    markers: signal.markers,
    target: signal.target,
    resolution: res?.status ?? 'no_target',
    resolvedPath,
    action: resolvedPath ? 'safe_supersession' : 'studio_review',
  }
  if (resolvedPath && applySafe) {
    const ref = refFor(doc.path, resolvedPath)
    doc.set('lifecycle', 'superseded')
    doc.set('superseded_by', ref)
    edits.push({ path: doc.path, code: 'supersession_applied', queue: 'zombie_active', detail: `superseded by ${ref}`, from: 'active', to: ref })
    return
  }
  findings.push({ path: doc.path, code: 'zombie_active', queue: 'zombie_active', detail: `active page says ${signal.markers.join(', ')}`, data: proposal })
}
