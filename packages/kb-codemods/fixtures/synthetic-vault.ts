import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Deterministic synthetic Markdown wiki vault. Every name and sentence comes from
 * the word lists below; nothing is copied from a real vault. The same seed
 * always yields the same bytes.
 */
export interface SyntheticVault {
  files: Map<string, string>
  binary: Map<string, Buffer>
  gold: string[]
}

export interface SyntheticOptions {
  files: number
  /** Approximate total size of the Markdown files in bytes. */
  bytes: number
  seed: number
}

const TOPICS = [
  'Billing', 'Refund', 'Pricing', 'Onboarding', 'Deploy', 'Incident', 'Warehouse', 'Returns', 'Shipping', 'Support',
  'Catalog', 'Inventory', 'Payroll', 'Vendor', 'Forecast', 'Churn', 'Loyalty', 'Tax', 'Fraud', 'Search',
]
const WORDS = (
  'the team agreed that every order must pass a review before it ships and the owner records the outcome in the ledger ' +
  'so that support can answer customers quickly while finance reconciles the totals each week and operations tracks ' +
  'the queue depth against the target with a clear escalation path when the numbers drift outside the agreed range'
).split(' ')

interface FolderSpec {
  folder: string
  nouns: string[]
  type: string | null
  weight: number
}

const FOLDERS: FolderSpec[] = [
  { folder: 'Decisions', nouns: ['Policy', 'Decision', 'Standard'], type: 'adr', weight: 18 },
  { folder: 'Runbooks', nouns: ['Runbook', 'Checklist'], type: 'runbook', weight: 14 },
  { folder: 'SOPs', nouns: ['SOP', 'Procedure'], type: 'sop', weight: 10 },
  { folder: 'Hubs', nouns: ['Hub', 'Index'], type: 'hub', weight: 6 },
  { folder: 'Specs', nouns: ['Spec'], type: 'spec', weight: 8 },
  { folder: 'MeetingNotes', nouns: ['Sync', 'Review'], type: 'meeting', weight: 20 },
  { folder: 'Research', nouns: ['Study', 'Survey'], type: 'research', weight: 8 },
  { folder: 'Incidents', nouns: ['Incident'], type: 'incident', weight: 6 },
  { folder: 'Policies', nouns: ['Guideline'], type: null, weight: 5 },
  { folder: 'Scratch', nouns: ['Idea', 'Draft'], type: null, weight: 3 },
  { folder: 'Inbox', nouns: ['Note'], type: null, weight: 2 },
]

const LEGACY_STATUSES = [
  'complete', 'done', 'canonical', 'approved', 'current', 'living', 'published', 'in-progress', 'wip', 'rfc',
  'deprecated', 'archived', 'obsolete', 'legacy', 'draft', 'proposed', 'In Progress', 'Accepted', 'final',
]
const UNKNOWN_STATUSES = ['someday', 'icebox', 'tbd']

/** mulberry32: tiny, fast, deterministic. */
function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T,
  }
}

type Rng = ReturnType<typeof rng>

interface Spec {
  path: string
  name: string
  folder: FolderSpec
  dup: boolean
  log: boolean
}

function sentence(r: Rng, words = 14): string {
  const out: string[] = []
  for (let i = 0; i < words; i++) out.push(r.pick(WORDS))
  const s = out.join(' ')
  return `${s[0]?.toUpperCase()}${s.slice(1)}.`
}

function paragraph(r: Rng, sentences: number): string {
  return Array.from({ length: sentences }, () => sentence(r, 10 + r.int(10))).join(' ')
}

function date(r: Rng, day: number): string {
  return new Date(Date.UTC(2024, 0, 1) + (day + r.int(2)) * 86_400_000).toISOString().slice(0, 10)
}

function pickWeighted(folders: readonly FolderSpec[], roll: number): FolderSpec {
  let left = roll
  for (const f of folders) {
    left -= f.weight
    if (left < 0) return f
  }
  return folders[folders.length - 1] as FolderSpec
}

export function generateVault(opts: SyntheticOptions): SyntheticVault {
  const r = rng(opts.seed)
  const totalWeight = FOLDERS.reduce((s, f) => s + f.weight, 0)
  const specs: Spec[] = []
  const used = new Set<string>()
  for (let i = 0; specs.length < opts.files - 4; i++) {
    const folder = pickWeighted(FOLDERS, r.int(totalWeight))
    const base = `${r.pick(TOPICS)} ${r.pick(folder.nouns)}`
    const name = folder.folder === 'MeetingNotes' ? `${date(r, i)} ${base}` : `${base} ${i}`
    const path = `Wiki/${folder.folder}/${name}.md`
    if (used.has(path)) continue
    used.add(path)
    const log = (folder.type === 'runbook' || folder.type === 'adr' || folder.type === 'sop' || folder.type === 'spec') && r.chance(0.12)
    specs.push({ path, name, folder, dup: false, log })
  }
  // One basename in two folders (ambiguous) and one slug collision in one folder.
  const dupName = `Escalation Policy ${opts.seed}`
  specs.push({ path: `Wiki/Decisions/${dupName}.md`, name: dupName, folder: FOLDERS[0] as FolderSpec, dup: true, log: false })
  specs.push({ path: `Wiki/Runbooks/${dupName}.md`, name: dupName, folder: FOLDERS[1] as FolderSpec, dup: true, log: false })
  specs.push({ path: 'Wiki/Specs/Status-Page Spec.md', name: 'Status-Page Spec', folder: FOLDERS[4] as FolderSpec, dup: false, log: false })
  specs.push({ path: 'Wiki/Specs/Status Page Spec.md', name: 'Status Page Spec', folder: FOLDERS[4] as FolderSpec, dup: false, log: false })

  const logCount = specs.filter((s) => s.log).length
  const logShare = 0.45
  const plainBytes = (opts.bytes * (1 - logShare)) / Math.max(1, specs.length - logCount)
  const logBytes = (opts.bytes * logShare) / Math.max(1, logCount)
  const linkable = specs.filter((s) => !s.dup && !s.name.startsWith('Status'))

  const files = new Map<string, string>()
  for (const spec of specs) files.set(spec.path, renderDoc(r, spec, linkable, specs, spec.log ? logBytes : plainBytes))

  const binary = new Map<string, Buffer>([
    ['Wiki/Assets/diagram-1.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])],
    ['Wiki/Inbox/Corrupt Export.md', Buffer.from([0x23, 0x20, 0xff, 0xfe, 0xfd, 0x0a])],
  ])

  const gold: string[] = []
  for (const spec of linkable) {
    if (!r.chance(0.2)) continue
    const legacy = spec.path.slice(0, -3)
    gold.push(r.chance(0.5) ? legacy : spec.name)
  }
  for (const [path, text] of keystoneDocs(linkable)) {
    files.set(path, text)
    gold.push(path.slice(0, -3))
  }
  return { files, binary, gold }
}

const LONG_TLDR = Array.from({ length: 10 }, (_, i) => `Point ${i} of the flywheel keeps every team pulling the same way without extra meetings.`).join(' ')

/** Fixed pages covering common legacy wiki shapes: new folders, statuses, `{ type, target }` edges, freeform scope, long tldr. */
function keystoneDocs(linkable: readonly Spec[]): [string, string][] {
  const [a, b, c] = linkable.map((s) => s.name)
  const page = (fm: string) => `---\n${fm}\n---\n# Page\n\nKeystone parity page.\n`
  return [
    [
      'Wiki/Concepts/Keystone Flywheel.md',
      page(
        [
          'title: Keystone Flywheel',
          'status: decided',
          'scope: Everyone in ops',
          `tldr: "${LONG_TLDR}"`,
          'edges:',
          `  - type: governs\n    target: "[[${a}]]"`,
          `  - type: decided_by\n    target: ${b}`,
          `  - type: Works With\n    target: Wiki/People/Keystone Person.md`,
          `  - type: source\n    target: Keystone Digest`,
          `  - type: governs\n    to: ${a}`,
          `  - ${c}`,
          '  - type: depends_on\n    target: Keystone Missing Page',
        ].join('\n'),
      ),
    ],
    ['Wiki/Patterns/Keystone Retry Pattern.md', page('title: Keystone Retry Pattern\nstatus: superseded\nsuperseded_by: ["Keystone Flywheel"]')],
    ['Wiki/Patterns/Keystone Split Pattern.md', page('title: Keystone Split Pattern\nstatus: emerging\nsuperseded_by:\n  - Keystone Flywheel\n  - Keystone Values')],
    ['Wiki/People/Keystone Person.md', page('title: Keystone Person\nstatus: reviewed\nedges:\n  - Keystone Repo')],
    ['Wiki/Repos/Keystone Repo.md', page('title: Keystone Repo\nstatus: committed')],
    ['Wiki/Company/Keystone Values.md', page('title: Keystone Values\nstatus: ratified\nscope: team:ops')],
    ['Wiki/Product-Ideas/Keystone Idea.md', page('title: Keystone Idea\nstatus: spark')],
    ['Wiki/Generated/Keystone Digest.md', page('title: Keystone Digest\nstatus: open')],
    ['Wiki/Clients/acme/Keystone Client Note.md', page('title: Keystone Client Note\nstatus: not-applicable')],
  ]
}

function linkVariant(r: Rng, target: Spec, from: Spec): string {
  const roll = r.next()
  if (roll < 0.55) return `[[${target.name}]]`
  if (roll < 0.68) return `[[${target.name.toLowerCase()}]]`
  if (roll < 0.76) return `[[Wiki/Archive/${target.name}]]`
  if (roll < 0.86) return `[[${target.name}\\|see ${target.name.split(' ')[0]?.toLowerCase()}]]`
  if (roll < 0.9) return `[[${target.name}#Overview|overview]]`
  if (roll < 0.95 && target.folder === from.folder) return `[[./${target.name}]]`
  return `[[${target.name}|${target.name.split(' ')[0]?.toLowerCase()}]]`
}

function edgeVariant(r: Rng, target: Spec, from: Spec): string {
  const roll = r.next()
  if (roll < 0.25) return target.path
  if (roll < 0.45) return target.path.slice(0, -3)
  if (roll < 0.6 && target.folder === from.folder) return `./${target.name}`
  if (roll < 0.75) return target.name.toLowerCase()
  return `"[[${target.name}]]"`
}

function renderDoc(r: Rng, spec: Spec, linkable: Spec[], all: Spec[], budget: number): string {
  const fm: string[] = [`title: ${spec.name}`]
  const roll = r.next()
  if (roll < 0.03) fm.push(`status: ${r.pick(UNKNOWN_STATUSES)}`)
  else if (roll < 0.25) fm.push('lifecycle: active')
  else if (roll < 0.3) fm.push(`lifecycle: ${r.pick(['done', 'current', 'wip'])}`)
  else if (roll < 0.33) fm.push('lifecycle: active', 'status: complete')
  else if (roll < 0.96) fm.push(`status: ${r.pick(LEGACY_STATUSES)}`)
  if (spec.folder.type && r.chance(0.8)) fm.push(`type: ${spec.folder.type}`)
  if (spec.folder.folder === 'Decisions' && r.chance(0.03)) fm.push('lane: evidence')
  if (r.chance(0.3)) fm.push(`owner: ${r.pick(TOPICS).toLowerCase()}-team`)
  if (r.chance(0.08)) fm.push('tags: [client-confidential, finance]')
  else if (r.chance(0.3)) fm.push(`tags: [${r.pick(TOPICS).toLowerCase()}]`)
  if (r.chance(0.2)) fm.push(`aliases: [${spec.name.replace(/ \d+$/, '')} Guide ${r.int(1e6)}]`)
  const hasCard = r.chance(0.45)
  if (hasCard) fm.push(`tldr: ${sentence(r, 12)}`, 'answers:', `  - How does ${spec.name.toLowerCase()} work?`)
  if (r.chance(0.35)) {
    fm.push('edges:', '  relates_to:')
    for (let i = 0; i < 1 + r.int(3); i++) fm.push(`    - ${edgeVariant(r, r.pick(linkable), spec)}`)
    if (r.chance(0.4)) fm.push('  governs:', `    - ${edgeVariant(r, r.pick(linkable), spec)}`)
    if (r.chance(0.2)) fm.push('  cites_symbol:', `    - ${r.pick(TOPICS).toLowerCase()}::check`)
  }

  const body: string[] = [`# ${spec.name}`, '']
  const zombie = r.next()
  if (zombie < 0.04) body.push(`> **SUPERSEDED BY** [[${r.pick(linkable).name}]]`, '')
  else if (zombie < 0.06) body.push('DEPRECATED: kept for history only.', '')
  body.push(paragraph(r, 3), '')
  if (r.chance(0.5)) for (let i = 0; i < 1 + r.int(3); i++) body.push(`## How do we handle ${r.pick(TOPICS).toLowerCase()} case ${i}?`, '', paragraph(r, 2), '')
  body.push('## Overview', '', `${paragraph(r, 2)} See ${linkVariant(r, r.pick(linkable), spec)} and ${linkVariant(r, r.pick(linkable), spec)}.`, '')
  if (r.chance(0.1)) body.push(`Also check [[Missing Page ${r.int(1e6)}]].`, '')
  const dup = all.find((s) => s.dup)
  if (dup && r.chance(0.05)) body.push(`Escalate via [[${dup.name}]].`, '')
  if (r.chance(0.05)) body.push('Diagram: ![[diagram-1.png]]', '')
  if (r.chance(0.35)) {
    body.push('| Item | Owner | Link |', '| --- | --- | --- |')
    for (let i = 0; i < 2 + r.int(4); i++) {
      const t = r.pick(linkable)
      const cell = r.chance(0.5) ? `[[${t.name}|${t.name.split(' ')[0]}]]` : r.chance(0.5) ? `[[${t.name}\\\\|${t.name.split(' ')[0]}]]` : `[[${t.name}\\|${t.name.split(' ')[0]}]]`
      body.push(`| ${r.pick(TOPICS)} ${i} | ${r.pick(TOPICS).toLowerCase()}-team | ${cell} |`)
    }
    body.push('')
  }
  if (r.chance(0.1)) body.push('```text', '## 2024-01-01 not a heading', '[[Fake Link|inside code]]', '```', '')

  let text = body.join('\n')
  if (spec.log) text += logSections(r, budget - text.length)
  else while (text.length < budget) text += `\n## Notes ${text.length}\n\n${paragraph(r, 8)}\n`
  return `---\n${fm.join('\n')}\n---\n${text}${text.endsWith('\n') ? '' : '\n'}`
}

function logSections(r: Rng, budget: number): string {
  const count = 4 + r.int(30)
  const per = Math.max(200, budget / (count + 1))
  const level = r.chance(0.8) ? '##' : '###'
  let day = r.int(400)
  const dates: string[] = []
  for (let i = 0; i < count; i++) {
    day += 1 + r.int(6)
    dates.push(date(r, day))
  }
  if (r.chance(0.3)) dates.reverse()
  if (r.chance(0.05)) dates.push(dates[0] as string)
  const interleave = r.chance(0.08) ? 1 + r.int(count - 2) : -1
  let out = level === '###' ? '\n## Log\n' : ''
  dates.forEach((d, i) => {
    if (i === interleave) out += `\n${level} Notes\n\n${paragraph(r, 2)}\n`
    out += `\n${level} ${d}\n\n`
    let sec = ''
    while (sec.length < per) sec += `${paragraph(r, 4)}\n\n`
    if (r.chance(0.1)) sec += '```bash\n## 2023-12-31 inside a fence\n```\n\n'
    out += sec.trimEnd()
    out += '\n'
  })
  return out
}

export function writeVault(dir: string, vault: SyntheticVault): void {
  const write = (rel: string, data: string | Buffer) => {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, data)
  }
  for (const [rel, text] of vault.files) write(rel, text)
  for (const [rel, data] of vault.binary) write(rel, data)
}
