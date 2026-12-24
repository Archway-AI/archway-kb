import type { Codemod, Edit, Finding, Options } from './codemod.ts'
import { Doc } from './doc.ts'
import { basename, docsOf, type Files, podLayout, refFor } from './layout.ts'
import { headings, type Line, slugify, splitLines } from './markdown.ts'
import { isClientFolder, ruleFor } from './rules.ts'
import { sha256 } from './vault.ts'

const DATED_RE = /^(\d{4}-\d{2}-\d{2})(?![0-9])/

export function archivePathFor(path: string): string {
  const name = `${slugify(basename(path))}-log.md`
  const p = podLayout(path)
  if (p) return `${p.pod}/evidence/logs/${name}`
  return path.startsWith('Wiki/') ? `Wiki/Logs/${name}` : `Logs/${name}`
}

/** Archive pages and evidence-lane pages (by frontmatter, pod path or legacy folder) are chronological by design. */
function isLogPage(doc: Doc): boolean {
  const lane = doc.str('lane') ?? podLayout(doc.path)?.lane ?? ruleFor(doc.path)?.lane
  return lane === 'evidence' || doc.str('type') === 'log' || basename(doc.path).endsWith('-log')
}

interface Plan {
  preamble: string
  kept: string
  older: string[]
  trailing: string
  descending: boolean
}

type PlanResult = { plan: Plan } | { skip: string } | null

function planSplit(doc: Doc, opts: Options): PlanResult {
  if (Buffer.byteLength(doc.original) < opts.minBytes) return null
  const lines = splitLines(doc.body)
  const hs = headings(lines).filter((h) => h.level >= 2)
  const dated = hs.filter((h) => DATED_RE.test(h.text))
  if (dated.length < Math.max(2, opts.minDatedHeaders) || dated.length <= opts.keepLatest) return null
  const level = (dated[0] as (typeof dated)[number]).level
  if (dated.some((h) => h.level !== level)) return { skip: 'dated headings use more than one level' }

  const first = (dated[0] as (typeof dated)[number]).line
  const last = (dated[dated.length - 1] as (typeof dated)[number]).line
  const interleaved = hs.some((h) => h.level <= level && h.line > first && h.line < last && !DATED_RE.test(h.text))
  if (interleaved) return { skip: 'dated sections are interleaved with undated sections at the same level' }
  const end = hs.find((h) => h.level <= level && h.line > last)?.line ?? lines.length

  const dates = dated.map((h) => (DATED_RE.exec(h.text) as RegExpExecArray)[1] as string)
  const ascending = dates.every((d, i) => i === 0 || (dates[i - 1] as string) <= d)
  const descending = !ascending && dates.every((d, i) => i === 0 || (dates[i - 1] as string) >= d)
  if (!ascending && !descending) return { skip: 'dated sections are not in chronological order' }

  const bounds = dated.map((h, i) => [h.line, i + 1 < dated.length ? (dated[i + 1] as (typeof dated)[number]).line : end] as const)
  const sections = bounds.map(([a, b]) => join(lines.slice(a, b)))
  const k = opts.keepLatest
  const keptSections = descending ? sections.slice(0, k) : sections.slice(sections.length - k)
  const older = descending ? sections.slice(k) : sections.slice(0, sections.length - k)
  return {
    plan: {
      preamble: join(lines.slice(0, first)),
      kept: keptSections.join(''),
      older,
      trailing: join(lines.slice(end)),
      descending,
    },
  }
}

function join(lines: readonly Line[]): string {
  return lines.map((l) => l.raw).join('')
}

function withNewline(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

export const splitAppendLogs: Codemod = {
  name: 'split-append-logs',
  run(input, opts) {
    const files: Files = new Map(input)
    const edits: Edit[] = []
    const findings: Finding[] = []
    for (const doc of docsOf(input)) {
      if (!doc.editable || isClientFolder(doc.path) || isLogPage(doc)) continue
      const result = planSplit(doc, opts)
      if (result === null) continue
      if ('skip' in result) {
        findings.push({ path: doc.path, code: 'split_skipped', queue: 'append_logs', detail: result.skip })
        continue
      }
      const { plan } = result
      const archivePath = archivePathFor(doc.path)
      const title = doc.str('title') ?? basename(doc.path)
      const archived = plan.older.join('')
      const archive = buildArchive(files.get(archivePath), archivePath, doc, title, plan)
      if (archive === null) {
        findings.push({ path: doc.path, code: 'split_skipped', queue: 'append_logs', detail: `${archivePath} already exists and belongs to another page` })
        continue
      }
      const ref = refFor(doc.path, archivePath)
      const pointer = `${plan.preamble === '' || plan.preamble.endsWith('\n\n') ? '' : '\n'}> Older dated entries: [[${ref}|${title} Log]]\n\n`
      const hasPointer = plan.preamble.includes(`[[${ref}|`) || plan.trailing.includes(`[[${ref}|`)
      const kept = withNewline(plan.kept)
      doc.body = plan.preamble + (hasPointer ? kept : plan.descending ? kept + pointer : pointer + kept) + plan.trailing
      const fedBy = doc.list('fed_by')
      if (!fedBy.includes(ref)) doc.set('fed_by', [...fedBy, ref])
      files.set(doc.path, doc.render())
      files.set(archivePath, archive)
      edits.push({
        path: doc.path,
        code: 'append_log_split',
        queue: 'append_logs',
        detail: `moved ${plan.older.length} dated sections to ${archivePath}`,
        to: { archive: archivePath, sections: plan.older.length, bytes: Buffer.byteLength(archived), sha256: sha256(archived) },
      })
    }
    return { files, edits, findings }
  },
}

/** New archive text, or null when the path is taken by an unrelated page. */
function buildArchive(existing: string | undefined, archivePath: string, doc: Doc, title: string, plan: Plan): string | null {
  const older = plan.older.map(withNewline).join('')
  const back = refFor(archivePath, doc.path)
  if (existing === undefined) {
    const archive = Doc.parse(archivePath, '')
    archive.set('title', `${title} Log`)
    archive.set('type', 'log')
    archive.set('lane', 'evidence')
    archive.set('lifecycle', 'active')
    archive.set('relates_to', back)
    const pod = doc.str('pod')
    if (pod) archive.set('pod', pod)
    archive.body = `# ${title} Log\n\n${older}`
    return archive.render()
  }
  const prior = Doc.parse(archivePath, existing)
  if (!prior.editable || prior.str('relates_to') !== back) return null
  if (!plan.descending) return withNewline(existing) + older
  const lines = splitLines(prior.body)
  const firstDated = headings(lines).find((h) => DATED_RE.test(h.text))?.line ?? lines.length
  prior.body = join(lines.slice(0, firstDated)) + older + join(lines.slice(firstDated))
  return prior.render()
}
