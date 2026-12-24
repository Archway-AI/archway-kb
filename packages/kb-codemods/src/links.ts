import type { Codemod, Edit, Finding } from './codemod.ts'
import type { EDGE_KINDS } from './contract.ts'
import type { Doc } from './doc.ts'
import { docsOf, readRedirects, refFor, stripMd } from './layout.ts'
import { formatWikilink, parseWikilink, rewriteWikilinks, type Wikilink } from './markdown.ts'
import { Resolver } from './resolve.ts'
import { isClientFolder } from './rules.ts'

export type EdgeKind = (typeof EDGE_KINDS)[number]

const kinds = (kind: EdgeKind, types: readonly string[]) => types.map((t): [string, EdgeKind] => [t, kind])

/** Legacy wiki edge `type` (see `edgeKindKey`) -> archway.kb.v1 edge kind. */
export const EDGE_KIND_MAP: Readonly<Record<string, EdgeKind>> = Object.fromEntries([
  ...kinds('governs', ['governs', 'applies_to', 'applies']),
  ...kinds('supersedes', ['supersedes']),
  ...kinds('evidence', ['evidence', 'source', 'fed_by', 'worked_example']),
  ...kinds('cites', [
    'cites', 'cited_by', 'decided_by', 'governed_by', 'depends_on', 'implements', 'implemented_by', 'built_per', 'informed_by', 'consumes',
    'consumed_by', 'details', 'detailed_by', 'refines', 'feeds_into', 'operationalized_by', 'inventoried_by', 'context', 'triggers', 'blocks',
    'owned_by', 'authored',
  ]),
  ...kinds('related', [
    'related', 'relates_to', 'related_to', 'complements', 'adjacent', 'part_of', 'lives_in', 'competes_with', 'works_at', 'works_with',
    'mirrors', 'contrasts_with', 'superseded_by',
  ]),
])

/** The contract kind for a legacy edge type; anything unrecognized is `related`. */
export function edgeKind(type: string): EdgeKind {
  return EDGE_KIND_MAP[type.trim().toLowerCase().replace(/[\s-]+/g, '_')] ?? 'related'
}

/** Frontmatter fields whose string values point at other documents. */
export const REF_FIELDS = ['edges', 'superseded_by', 'supersedes', 'relates_to', 'fed_by'] as const
/** Keys under `edges:` whose values are not document references. */
export const NON_DOC_KEYS: ReadonlySet<string> = new Set(['kind', 'type', 'cites_symbol', 'governs_symbols', 'governs_contracts', 'symbol', 'symbols'])

const ATTACHMENT_RE = /\.(?!md$)[A-Za-z0-9]{1,5}$/

/** Values that are clearly not vault documents: URLs, pod URIs, code symbols. */
export function isDocRef(value: string): boolean {
  const v = value.trim()
  return v !== '' && !v.includes('://') && !v.includes('::') && !/^[a-z]+:\S/i.test(v) && !ATTACHMENT_RE.test(v)
}

export const repairLinksAndEdges: Codemod = {
  name: 'repair-links-and-edges',
  run(input, opts) {
    const files = new Map(input)
    const docs = docsOf(files)
    const resolver = new Resolver(docs, readRedirects(files), opts.pod)
    const edits: Edit[] = []
    const findings: Finding[] = []
    for (const doc of docs) {
      if (isClientFolder(doc.path)) continue
      doc.body = repairBody(doc, resolver, edits, findings)
      if (doc.editable) {
        for (const field of REF_FIELDS) {
          if (field === 'edges' && Array.isArray(doc.get('edges'))) repairEdgeList(doc, resolver, edits, findings)
          else repairRefs(doc, field, resolver, edits, findings)
        }
      }
      const out = doc.render()
      if (out !== doc.original) files.set(doc.path, out)
    }
    return { files, edits, findings }
  },
}

function repairBody(doc: Doc, resolver: Resolver, edits: Edit[], findings: Finding[]): string {
  return rewriteWikilinks(doc.body, (link, inTable, raw) => {
    const sep = inTable ? '\\|' : '|'
    let next = link.separator !== null && link.separator !== sep ? raw.replace(/\\*\|/, sep) : raw
    if (next !== raw) {
      edits.push({ path: doc.path, code: inTable ? 'table_pipe_escaped' : 'stray_escape_removed', queue: 'link_defects', detail: raw, from: raw, to: next })
    }
    if (!link.target || !isDocRef(link.target)) return next
    const res = resolver.resolve(doc.path, link.target)
    if (res.status === 'ok') return next
    if (res.status === 'ambiguous') {
      findings.push(linkFinding(doc, 'ambiguous_link', link, { candidates: res.candidates }))
      return next
    }
    const loose = resolver.resolve(doc.path, link.target, { loose: true })
    if (loose.status === 'ok') {
      const fixed: Wikilink = { ...link, target: refFor(doc.path, loose.path), alias: link.alias ?? link.target }
      const before = next
      next = formatWikilink(fixed, inTable)
      edits.push({ path: doc.path, code: 'link_retargeted', queue: 'link_defects', detail: `${link.target} -> ${fixed.target}`, from: before, to: next })
    } else if (loose.status === 'ambiguous') {
      findings.push(linkFinding(doc, 'ambiguous_link', link, { candidates: loose.candidates }))
    } else {
      findings.push(linkFinding(doc, 'dangling_link', link, {}))
    }
    return next
  })
}

function linkFinding(doc: Doc, code: 'ambiguous_link' | 'dangling_link', link: Wikilink, data: Record<string, unknown>): Finding {
  const what = code === 'ambiguous_link' ? 'matches more than one document' : 'matches no document'
  return { path: doc.path, code, queue: 'link_defects', detail: `[[${link.target}]] ${what}`, data: { target: link.target, ...data } }
}

/** The canonical reference for doc ref `value`, or null (with a finding) when it does not resolve to one document. */
function resolveRef(doc: Doc, field: string, value: string, resolver: Resolver, findings: Finding[]): string | null {
  let res = resolver.resolve(doc.path, value)
  if (res.status === 'missing') res = resolver.resolve(doc.path, value, { loose: true })
  if (res.status === 'ok') return refFor(doc.path, res.path)
  const code = res.status === 'ambiguous' ? 'ambiguous_edge' : 'dangling_edge'
  const data = res.status === 'ambiguous' ? { field, target: value, candidates: res.candidates } : { field, target: value }
  findings.push({ path: doc.path, code, queue: 'link_defects', detail: `${field}: ${value}`, data })
  return null
}

function repairRef(doc: Doc, field: string, value: string, resolver: Resolver, edits: Edit[], findings: Finding[]): string {
  const canonical = isDocRef(value) ? resolveRef(doc, field, value, resolver, findings) : null
  if (canonical === null) return value
  if (canonical !== value) {
    edits.push({ path: doc.path, code: 'edge_normalized', queue: 'link_defects', detail: `${field}: ${value} -> ${canonical}`, from: value, to: canonical })
  }
  return canonical
}

/** Matches a whole `[[...]]` value, the form `edges[].to` uses for documents. */
export const WRAPPED_RE = /^!?\[\[[^[\]\n]+\]\]$/

/**
 * Edge `to` as Rust `canonical_ref` spells it: lowercase `pod://`, `[[ref]]`
 * for a document (lowercased when it does not resolve), other URIs untouched.
 */
function edgeTo(doc: Doc, raw: string, resolver: Resolver, findings: Finding[]): string {
  const target = unwrapLink(raw)
  if (/^pod:\/\//i.test(target)) return target.toLowerCase()
  if (!isDocRef(target)) return target
  return `[[${resolveRef(doc, 'edges', target, resolver, findings) ?? stripMd(target).toLowerCase()}]]`
}

function repairRefs(doc: Doc, field: string, resolver: Resolver, edits: Edit[], findings: Finding[]): void {
  doc.mapStrings(field, (value) => repairRef(doc, field, value, resolver, edits, findings), NON_DOC_KEYS)
}

/** `[[target|alias]]` / `[[target#heading]]` -> `target`, as Rust `strip_link` reads an edge. */
function unwrapLink(value: string): string {
  const m = /^!?\[\[([^[\]\n]+)\]\]$/.exec(value.trim())
  return m ? parseWikilink(false, m[1] as string).target : value.trim()
}

/**
 * Rewrites the legacy wiki list form of `edges:` (`{ type, target }` objects and
 * bare strings) into the archway.kb.v1 `{ kind, to }` shape, resolving each
 * target and dropping repeated `(kind, to)` pairs. An unresolvable target is
 * reported but still converted, so the shape is always valid.
 */
function repairEdgeList(doc: Doc, resolver: Resolver, edits: Edit[], findings: Finding[]): void {
  const before = doc.get('edges') as unknown[]
  const seen = new Set<string>()
  const next: unknown[] = []
  for (const item of before) {
    const edge = typeof item === 'string' ? { kind: 'related', to: item, rest: {} } : legacyEdge(item)
    if (!edge) {
      findings.push({ path: doc.path, code: 'malformed_edge', queue: 'link_defects', detail: `edges: ${JSON.stringify(item)} has no type and target`, data: { edge: item } })
      next.push(item)
      continue
    }
    const kind = edgeKind(edge.kind)
    const to = edgeTo(doc, edge.to, resolver, findings)
    const key = `${kind}\0${to}`
    const out = { kind, to, ...edge.rest }
    if (!seen.has(key)) next.push(out)
    seen.add(key)
  }
  if (JSON.stringify(next) === JSON.stringify(before)) return
  doc.set('edges', next)
  edits.push({ path: doc.path, code: 'edge_shape_normalized', queue: 'link_defects', detail: `edges: ${before.length} -> ${next.length} { kind, to } entries`, from: before, to: next })
}

function legacyEdge(item: unknown): { kind: string; to: string; rest: Record<string, unknown> } | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const { kind, type, to, target, ...rest } = item as Record<string, unknown>
  const k = typeof kind === 'string' && kind.trim() !== '' ? kind : type
  const t = typeof to === 'string' ? to : target
  if (typeof k !== 'string' || k.trim() === '' || typeof t !== 'string' || t.trim() === '') return null
  return { kind: k, to: t, rest }
}
