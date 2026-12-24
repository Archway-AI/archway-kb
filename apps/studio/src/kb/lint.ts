import { isMap, isScalar, parseDocument } from 'yaml'
import { z } from 'zod'
import {
  EdgeKind,
  KbDocumentMeta,
  PERSONAL_PATH_PATTERNS,
  RAW_SECRET_PATTERNS,
  checkPodLink,
  parsePodUri,
  type PodKinds,
} from '@archwayai/kb-contract'
import { findWikilinks } from './paths.ts'
import { splitFrontmatter } from './markdown.ts'

export type LintSeverity = 'error' | 'warning' | 'info'

export interface LintDiagnostic {
  from: number
  to: number
  severity: LintSeverity
  rule: LintRule
  message: string
}

export type LintRule =
  | 'frontmatter-missing'
  | 'frontmatter-yaml'
  | 'frontmatter-schema'
  | 'wikilink-malformed'
  | 'wikilink-broken'
  | 'wikilink-unnormalized'
  | 'pod-boundary'
  | 'raw-secret'
  | 'personal-path'
  | 'zombie-active'

export interface LintContext {
  /** URI of the document being edited. */
  selfUri: string
  /** Every URI the caller can see. Links outside it are reported as broken. */
  knownUris: ReadonlySet<string>
  /** Pod kinds the hub assigned (from `GET /v1/kb/bases`). Unlisted pods use the contract's inference. */
  podKinds?: PodKinds
}

const SourceEdges = z.array(z.object({ kind: EdgeKind, to: z.string().trim().min(1) }))
const PLACEHOLDER_ID = '00000000-0000-7000-8000-000000000000'

const H1_RE = /^#[ \t]+(.+?)[ \t#]*\r?$/m

/**
 * What the engine (kb-core analyze.rs) adds to a source file's frontmatter before it checks it against
 * KbDocumentMeta: keys derived from the file's location, and defaults for fields the file may leave out.
 * A key with a null value counts as left out. `type` and `authority` have no default.
 */
function withEngineDefaults(front: Record<string, unknown>, selfUri: string, body: string): Record<string, unknown> {
  const at = parsePodUri(selfUri)
  const path = at.ok ? at.value.path : ''
  const derived = { id: PLACEHOLDER_ID, pod_id: PLACEHOLDER_ID, path, lane: at.ok ? at.value.lane : '' }
  const title = H1_RE.exec(body)?.[1] ?? (path.split('/').pop() ?? '').replace(/\.md$/, '')
  const defaults = { title, scope: 'company', lifecycle: 'draft', clearance: 'general', tldr: '', answers: [], aliases: [], valid_from: null, valid_until: null, supersedes: null, superseded_by: null, governs_contracts: [], governs_symbols: [], evidence_refs: [] }
  const given = Object.fromEntries(Object.entries(front).filter(([, v]) => v !== null && v !== undefined))
  return { ...derived, ...defaults, ...given }
}

/** Schema issues for source frontmatter: KbDocumentMeta once the engine's defaults are in, plus `edges:`. */
function frontmatterIssues(value: unknown, selfUri: string, body: string): z.core.$ZodIssue[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return KbDocumentMeta.safeParse(value).error?.issues ?? []
  const { edges, ...front } = value as Record<string, unknown>
  const meta = KbDocumentMeta.safeParse(withEngineDefaults(front, selfUri, body)).error?.issues ?? []
  const edgeIssues = edges === undefined ? [] : (SourceEdges.safeParse(edges).error?.issues ?? []).map((i) => ({ ...i, path: ['edges', ...i.path] }))
  return [...meta, ...edgeIssues]
}

export const SUPERSESSION_PHRASE_RE = /\b(superseded by|is deprecated|deprecated in favou?r of|no longer applies|replaced by)\b/gi

/**
 * Lints one Markdown document: frontmatter against the archway.kb.v1 KbDocumentMeta schema, then the
 * body for wikilinks, pod boundaries, raw secrets, personal paths and zombie-active phrasing. Messages
 * name a secret's kind, never its value.
 */
export function lintMarkdown(text: string, ctx: LintContext): LintDiagnostic[] {
  const out: LintDiagnostic[] = []
  const split = splitFrontmatter(text)
  let lifecycle: string | null = null

  if (split.frontmatter === null) {
    out.push({ from: 0, to: Math.min(text.length, 3), severity: 'error', rule: 'frontmatter-missing', message: 'Missing YAML frontmatter.' })
  } else {
    const doc = parseDocument(split.frontmatter)
    const base = split.frontmatterOffset
    for (const e of doc.errors) {
      const [from, to] = e.pos
      out.push({ from: base + from, to: base + Math.max(to, from + 1), severity: 'error', rule: 'frontmatter-yaml', message: e.message.split('\n')[0] ?? 'Invalid YAML.' })
    }
    if (doc.errors.length === 0) {
      const value: unknown = doc.toJS()
      if (value && typeof value === 'object' && 'lifecycle' in value) lifecycle = String(value.lifecycle)
      for (const issue of frontmatterIssues(value, ctx.selfUri, split.body)) {
        const key = issue.path[0]
        const range = keyRange(doc, typeof key === 'string' ? key : null)
        const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
        out.push({
          from: base + (range?.[0] ?? 0),
          to: base + (range?.[1] ?? split.frontmatter.length),
          severity: 'error',
          rule: 'frontmatter-schema',
          message: `${where}${issue.message}`,
        })
      }
    }
  }

  const body = split.body
  const at = split.bodyOffset

  for (const link of findWikilinks(body)) {
    const from = at + link.index
    const to = from + link.length
    if (!link.target.startsWith('pod://')) {
      out.push({ from, to, severity: 'warning', rule: 'wikilink-unnormalized', message: `Link "${link.target}" is a bare path. Use its pod:// URI.` })
      continue
    }
    if (!parsePodUri(link.target).ok) {
      out.push({ from, to, severity: 'error', rule: 'wikilink-malformed', message: `"${link.target}" is not a valid pod:// URI.` })
      continue
    }
    const boundary = checkPodLink(ctx.selfUri, link.target, ctx.podKinds)
    if (!boundary.ok && boundary.reason === 'link_not_allowed') {
      out.push({ from, to, severity: 'error', rule: 'pod-boundary', message: 'This link crosses a pod boundary the contract forbids.' })
      continue
    }
    if (!ctx.knownUris.has(link.target)) {
      out.push({ from, to, severity: 'warning', rule: 'wikilink-broken', message: `No document at ${link.target}.` })
    }
  }

  for (const [kind, source] of RAW_SECRET_PATTERNS) {
    for (const m of body.matchAll(new RegExp(source, 'g'))) {
      out.push({ from: at + m.index, to: at + m.index + m[0].length, severity: 'error', rule: 'raw-secret', message: `Looks like a raw secret (${kind}). Remove it.` })
    }
  }

  for (const source of PERSONAL_PATH_PATTERNS) {
    for (const m of body.matchAll(new RegExp(source, 'g'))) {
      out.push({ from: at + m.index, to: at + m.index + m[0].length, severity: 'warning', rule: 'personal-path', message: 'Home-directory path. It leaks a machine layout.' })
    }
  }

  if (lifecycle === 'active') {
    for (const m of body.matchAll(SUPERSESSION_PHRASE_RE)) {
      out.push({ from: at + m.index, to: at + m.index + m[0].length, severity: 'warning', rule: 'zombie-active', message: 'Active document says it is superseded. Set lifecycle and superseded_by.' })
    }
  }

  return out.sort((a, b) => a.from - b.from)
}

function keyRange(doc: ReturnType<typeof parseDocument>, key: string | null): [number, number] | null {
  if (!key || !isMap(doc.contents)) return null
  for (const pair of doc.contents.items) {
    if (isScalar(pair.key) && pair.key.value === key && pair.key.range) {
      const end = isScalar(pair.value) && pair.value.range ? pair.value.range[1] : pair.key.range[1]
      return [pair.key.range[0], end]
    }
  }
  return null
}
