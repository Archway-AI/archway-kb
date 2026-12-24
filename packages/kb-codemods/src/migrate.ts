import { CLEARANCES, DOC_TYPE_RE, KB_PATH_MAX, KB_PATH_RE, SCOPE_RE, TLDR_MAX } from './contract.ts'
import type { Codemod, Edit, Finding, Options } from './codemod.ts'
import type { Doc } from './doc.ts'
import { docsOf, type Files, kebabPath, podLayout, readRedirects, refFor, stripMd, writeRedirects } from './layout.ts'
import { isDocRef, NON_DOC_KEYS, REF_FIELDS, WRAPPED_RE } from './links.ts'
import { formatWikilink, rewriteWikilinks, slugify } from './markdown.ts'
import { Resolver } from './resolve.ts'
import { folderKey, FOLDER_RULES, type FolderRule, isClientFolder, legacyParts } from './rules.ts'

const DOC_TYPE = new RegExp(DOC_TYPE_RE)
const KB_PATH = new RegExp(KB_PATH_RE)
const CLEARANCE: ReadonlySet<string> = new Set(CLEARANCES)
const SCOPE = new RegExp(SCOPE_RE)
const ELLIPSIS = '...'
/** Shortest sentence worth keeping on its own; below this, cut at a word instead. */
const MIN_SENTENCE_CUT = 200

interface Move {
  doc: Doc
  to: string
  rule: FolderRule
}

type Placement = { move: Move } | { finding: Omit<Finding, 'queue'> }

function place(doc: Doc, opts: Options): Placement {
  const path = doc.path
  const parts = legacyParts(path)
  const rule = parts ? FOLDER_RULES[folderKey(parts.folder)] : undefined
  if (!parts || !rule) {
    return { finding: { path, code: 'unknown_folder', detail: parts ? `no rule for folder "${parts.folder}"` : 'file is not inside a folder' } }
  }
  if (!doc.editable) return { finding: { path, code: 'malformed_frontmatter', detail: doc.error as string } }
  const lane = doc.str('lane')
  if (lane !== null && lane !== rule.lane) {
    return { finding: { path, code: 'lane_conflict', detail: `frontmatter lane "${lane}" disagrees with folder lane "${rule.lane}"`, data: { lane, folderLane: rule.lane } } }
  }
  const pod = doc.str('pod')
  if (pod !== null && pod !== opts.pod) return { finding: { path, code: 'pod_conflict', detail: `frontmatter pod "${pod}" is not "${opts.pod}"` } }
  const type = doc.str('type')
  if (type !== null && !DOC_TYPE.test(type.toLowerCase())) return { finding: { path, code: 'invalid_type', detail: `type "${type}" is not a valid archway.kb.v1 type` } }
  const clearance = doc.str('clearance')
  if (clearance !== null && !CLEARANCE.has(clearance)) return { finding: { path, code: 'invalid_clearance', detail: `clearance "${clearance}" is not one of ${CLEARANCES.join(', ')}` } }
  const slug = slugify(parts.name)
  const kbPath = [rule.category, kebabPath(parts.sub), `${slug}.md`].filter(Boolean).join('/')
  if (!slug || !KB_PATH.test(kbPath) || kbPath.length > KB_PATH_MAX) {
    return { finding: { path, code: 'unsluggable_name', detail: `cannot build a valid path from "${parts.name}"` } }
  }
  return { move: { doc, rule, to: `${opts.pod}/${rule.lane}/${kbPath}` } }
}

/** `confidential` / `restricted` tags raise clearance; nothing ever lowers it. */
function clearanceFor(doc: Doc): { value: string; source: string } {
  const tags = doc.list('tags').map((t) => t.toLowerCase())
  if (tags.some((t) => t.includes('restricted'))) return { value: 'restricted', source: 'tags' }
  if (tags.some((t) => t.includes('confidential'))) return { value: 'confidential', source: 'tags' }
  return { value: 'general', source: 'default' }
}

function populate(move: Move, opts: Options): Record<string, { value: unknown; source: string }> {
  const { doc, rule } = move
  const parts = legacyParts(doc.path) as NonNullable<ReturnType<typeof legacyParts>>
  const filled: Record<string, { value: unknown; source: string }> = {}
  const fill = (key: string, value: unknown, source: string) => {
    doc.set(key, value)
    filled[key] = { value, source }
  }
  if (doc.str('title') === null) fill('title', parts.name, 'file_name')
  const type = doc.str('type')
  if (type === null) fill('type', rule.type, 'folder_rule')
  else if (type !== type.toLowerCase()) fill('type', type.toLowerCase(), 'frontmatter_lowercased')
  if (doc.str('lane') === null) fill('lane', rule.lane, 'folder_rule')
  if (doc.str('pod') === null) fill('pod', opts.pod, 'cli_pod')
  if (doc.str('authority') === null) {
    const owner = doc.str('owner')
    if (owner && owner.length <= 128) fill('authority', owner, 'frontmatter_owner')
    else fill('authority', `${opts.pod}/${rule.category}`, 'folder_rule')
  }
  if (doc.str('clearance') === null) {
    const c = clearanceFor(doc)
    fill('clearance', c.value, c.source)
  }
  const title = doc.str('title')
  const aliases = doc.list('aliases')
  if (title !== parts.name && !aliases.includes(parts.name)) fill('aliases', [...aliases, parts.name], 'file_name')
  return filled
}

/** Padded valid scope -> trimmed; freeform legacy scope -> `company`, keeping the original text in `legacy_scope`. */
function normalizeScope(doc: Doc, edits: Edit[]): void {
  const scope = doc.get('scope')
  if (scope === undefined || scope === null || (typeof scope === 'string' && SCOPE.test(scope))) return
  const trimmed = typeof scope === 'string' ? scope.trim() : ''
  const valid = SCOPE.test(trimmed)
  const next = valid ? trimmed : 'company'
  if (!valid && !doc.has('legacy_scope')) doc.set('legacy_scope', scope)
  doc.set('scope', next)
  edits.push({ path: doc.path, code: 'scope_normalized', queue: 'legacy_layout', detail: `scope ${JSON.stringify(scope)} -> ${next}`, from: scope, to: next })
}

/**
 * A tldr of at most TLDR_MAX Unicode scalar values (Rust counts chars):
 * whitespace collapsed, then cut after the last whole sentence, or at the
 * last word with an ellipsis when no sentence of useful length fits.
 */
export function trimTldr(tldr: string): string {
  const flat = tldr.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  if (chars.length <= TLDR_MAX) return flat
  const room = TLDR_MAX - ELLIPSIS.length
  const head = chars.slice(0, room + 1).join('')
  const sentenceEnd = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? ')) + 1
  if ([...head.slice(0, sentenceEnd)].length >= MIN_SENTENCE_CUT) return head.slice(0, sentenceEnd)
  const space = head.lastIndexOf(' ')
  const words = space > 0 ? head.slice(0, space) : chars.slice(0, room).join('')
  return `${words.replace(/[\s,;:-]+$/, '')}${ELLIPSIS}`
}

function normalizeTldr(doc: Doc, edits: Edit[]): void {
  const tldr = doc.get('tldr')
  if (typeof tldr !== 'string' || [...tldr.trim()].length <= TLDR_MAX) return
  const next = trimTldr(tldr)
  doc.set('tldr', next)
  edits.push({ path: doc.path, code: 'tldr_trimmed', queue: 'legacy_layout', detail: `tldr ${[...tldr].length} -> ${[...next].length} characters`, from: tldr, to: next })
}

export const migrateKeystoneLayout: Codemod = {
  name: 'migrate-keystone-layout',
  run(input, opts) {
    const files: Files = new Map(input)
    const docs = docsOf(input)
    const redirects = readRedirects(input)
    const resolver = new Resolver(docs, redirects, opts.pod)
    const edits: Edit[] = []
    const findings: Finding[] = []

    const planned: Move[] = []
    for (const doc of docs) {
      if (podLayout(doc.path)) continue
      const p = place(doc, opts)
      if ('finding' in p) findings.push({ ...p.finding, queue: 'legacy_layout' })
      else planned.push(p.move)
    }
    const byTarget = new Map<string, Move[]>()
    for (const m of planned) byTarget.set(m.to, [...(byTarget.get(m.to) ?? []), m])
    const moves = new Map<string, Move>()
    for (const [to, group] of byTarget) {
      if (group.length === 1 && !input.has(to)) {
        moves.set((group[0] as Move).doc.path, group[0] as Move)
        continue
      }
      for (const m of group) {
        const others = group.filter((o) => o !== m).map((o) => o.doc.path)
        findings.push({ path: m.doc.path, code: 'path_collision', queue: 'legacy_layout', detail: `${to} is also claimed by ${others.join(', ') || 'an existing file'}`, data: { to, others } })
      }
    }
    findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    const newPath = (p: string) => moves.get(p)?.to ?? p
    const follows = (src: string, target: string, ref: string) => moves.has(target) || (moves.has(src) && /^\.\.?\//.test(ref))

    for (const doc of docs) {
      const src = doc.path
      if (isClientFolder(src)) continue
      const to = newPath(src)
      const retargeted: { from: string; to: string }[] = []
      doc.body = rewriteWikilinks(doc.body, (link, inTable, raw) => {
        if (!link.target || !isDocRef(link.target)) return raw
        const res = resolver.resolve(src, link.target)
        if (res.status !== 'ok' || !follows(src, res.path, link.target)) return raw
        const next = formatWikilink({ ...link, target: refFor(to, newPath(res.path)), alias: link.alias ?? link.target }, inTable)
        if (next !== raw) retargeted.push({ from: raw, to: next })
        return next
      })
      if (doc.editable) {
        for (const field of REF_FIELDS) {
          doc.mapStrings(
            field,
            (value) => {
              if (!isDocRef(value)) return value
              const res = resolver.resolve(src, value)
              if (res.status !== 'ok' || !follows(src, res.path, value)) return value
              const ref = refFor(to, newPath(res.path))
              const next = WRAPPED_RE.test(value.trim()) ? `[[${ref}]]` : ref
              if (next !== value) retargeted.push({ from: `${field}: ${value}`, to: `${field}: ${next}` })
              return next
            },
            NON_DOC_KEYS,
          )
        }
      }
      const move = moves.get(src)
      if (doc.editable && (move || podLayout(src))) {
        normalizeScope(doc, edits)
        normalizeTldr(doc, edits)
      }
      if (move) {
        const filled = populate(move, opts)
        edits.push({ path: src, code: 'moved', queue: 'legacy_layout', detail: `${src} -> ${move.to}`, from: src, to: { path: move.to, filled } })
        redirects[stripMd(src)] = stripMd(move.to)
      }
      if (retargeted.length > 0) edits.push({ path: src, code: 'links_retargeted', detail: `${retargeted.length} references follow moved pages`, to: retargeted })
      const out = doc.render()
      if (move) {
        files.delete(src)
        files.set(move.to, out)
      } else if (out !== doc.original) files.set(src, out)
    }

    if (moves.size > 0) {
      for (const [from, to] of Object.entries(redirects)) {
        const moved = moves.get(`${to}.md`)
        if (moved) redirects[from] = stripMd(moved.to)
      }
      writeRedirects(files, redirects)
    }
    return { files, edits, findings }
  },
}
