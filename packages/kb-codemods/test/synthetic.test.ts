import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { generateVault, type SyntheticVault, writeVault } from '../fixtures/synthetic-vault.ts'
import { main } from '../src/cli.ts'
import { readRedirects, stripMd } from '../src/layout.ts'
import { splitLines, tableCells } from '../src/markdown.ts'
import { splitAppendLogs } from '../src/split-logs.ts'
import { loadVault, treeManifest } from '../src/vault.ts'
import { DOC_TYPE_RE, EDGE_KINDS, SCOPE_RE, TLDR_MAX } from '../src/contract.ts'
import { Doc } from '../src/doc.ts'
import { podLayout } from '../src/layout.ts'
import { opts } from './helpers.ts'

const COMMANDS = ['normalize-lifecycle', 'repair-links-and-edges', 'split-append-logs', 'migrate-keystone-layout', 'scaffold-tldr-and-answers']
const FLAGS = ['--apply-safe-supersessions']

let synthetic: SyntheticVault
let goldPath: string

function fresh(): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kb-synthetic-'))
  writeVault(dir, synthetic)
  return dir
}

async function cli(...args: string[]) {
  let out = ''
  const code = await main(args, { out: (t) => (out += t), err: (t) => (out += t) })
  if (code !== 0) throw new Error(out)
  return out.trim().startsWith('{') ? JSON.parse(out) : out
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
}

/** Dated sections found by an independent scan: `##`/`###` + date heading up to the next heading at that level or above. */
function datedSections(body: string): string[] {
  const lines = splitLines(body)
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]?.kind === 'text' ? /^(#{2,3}) \d{4}-\d{2}-\d{2}/.exec(lines[i]?.text ?? '') : null
    if (!m) continue
    const level = (m[1] as string).length
    let j = i + 1
    while (j < lines.length && !(lines[j]?.kind === 'text' && new RegExp(`^#{1,${level}} `).test(lines[j]?.text ?? ''))) j++
    out.push(lines.slice(i, j).map((l) => l.raw).join(''))
  }
  return out
}

/** Cells of a table row, splitting only on pipes outside wikilinks (how a reader means the row). */
function intendedCells(row: string): string[] {
  return tableCells(row.replace(/\[\[[^[\]\n]*?\]\]/g, 'LINK'))
}

beforeAll(() => {
  synthetic = generateVault({ files: 500, bytes: 4 * 1024 * 1024, seed: 7 })
  goldPath = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kb-gold-')), 'gold.json')
  writeFileSync(goldPath, JSON.stringify({ entries: synthetic.gold }))
})

describe('500-file synthetic pathology vault', () => {
  it('reproduces every measured pathology', async () => {
    const r = await cli('audit-report', '--vault', fresh(), '--json', '--min-bytes', '4096', '--gold', goldPath)
    const q = r.audit.queues
    for (const queue of Object.keys(q)) expect(q[queue].before, queue).toBeGreaterThan(0)
    expect(Object.keys(q.link_defects.beforeByCode).sort()).toEqual([
      'ambiguous_link',
      'dangling_edge',
      'dangling_link',
      'edge_normalized',
      'edge_shape_normalized',
      'link_retargeted',
      'stray_escape_removed',
      'table_pipe_escaped',
    ])
    expect(q.zombie_active.before).toBeGreaterThan(0)
    expect(q.lifecycle_drift.beforeByCode).toMatchObject({ superseded_by_unwrapped: 1, malformed_superseded_by: 1 })
    expect(q.legacy_layout.beforeByCode).toMatchObject({ scope_normalized: 1, tldr_trimmed: 1 })
    expect(r.summary.filesSkipped).toEqual(['Wiki/Inbox/Corrupt Export.md'])
  })

  it('dry-run leaves the tree byte-identical for every command', async () => {
    const vault = fresh()
    const before = treeManifest(vault)
    for (const command of [...COMMANDS, 'all', 'audit-report']) {
      const r = await cli(command, '--vault', vault, '--dry-run', '--json', '--min-bytes', '4096', ...FLAGS)
      if (command !== 'scaffold-tldr-and-answers' && command !== 'audit-report') expect(r.changes.length, command).toBeGreaterThan(0)
    }
    expect(treeManifest(vault)).toEqual(before)
  })

  it('every codemod, and the whole pipeline, leaves git clean on its second run', async () => {
    for (const command of [...COMMANDS, 'all']) {
      const vault = fresh()
      git(vault, 'init', '-q')
      git(vault, 'add', '-A')
      git(vault, 'commit', '-qm', 'base')
      await cli(command, '--vault', vault, '--apply', '--min-bytes', '4096', ...FLAGS)
      git(vault, 'add', '-A')
      git(vault, 'commit', '-qm', 'run 1', '--allow-empty')
      await cli(command, '--vault', vault, '--apply', '--min-bytes', '4096', ...FLAGS)
      expect(git(vault, 'status', '--porcelain'), command).toBe('')
    }
  })

  it('split-append-logs keeps every dated section byte for byte', () => {
    const before = loadVault(fresh()).files
    const r = splitAppendLogs.run(before, opts({ minBytes: 4096 }))
    const splits = r.edits.filter((e) => e.code === 'append_log_split')
    expect(splits.length).toBeGreaterThan(5)
    let archived = 0
    for (const e of splits) {
      const archive = (e.to as { archive: string }).archive
      const lean = r.files.get(e.path) as string
      const log = r.files.get(archive) as string
      const sections = datedSections(before.get(e.path) as string)
      for (const s of sections) {
        const where = [lean.includes(s), log.includes(s)].filter(Boolean).length
        expect(where, `${e.path}: section lost or duplicated`).toBe(1)
        if (log.includes(s)) archived += Buffer.byteLength(s)
      }
      expect(datedSections(lean).length + datedSections(log).length).toBeGreaterThanOrEqual(sections.length)
    }
    const reported = splits.reduce((n, e) => n + (e.to as { bytes: number }).bytes, 0)
    expect(archived).toBe(reported)
  })

  it('leaves every table row with its header cell count and its text intact', async () => {
    const vault = fresh()
    const before = loadVault(vault).files
    await cli('all', '--vault', vault, '--apply', '--min-bytes', '4096', ...FLAGS)
    const after = loadVault(vault).files
    const redirects = readRedirects(after)
    let rows = 0
    let brokenBefore = 0
    for (const [path, text] of before) {
      if (!path.endsWith('.md')) continue
      const moved = redirects[stripMd(path)]
      const next = after.get(moved ? `${moved}.md` : path) as string
      const tablesBefore = splitLines(text).filter((l) => l.kind === 'table')
      const tablesAfter = splitLines(next).filter((l) => l.kind === 'table')
      expect(tablesAfter.length, path).toBe(tablesBefore.length)
      tablesBefore.forEach((row, i) => {
        const now = tablesAfter[i]?.text as string
        if (tableCells(row.text).length !== intendedCells(row.text).length) brokenBefore++
        expect(tableCells(now), `${path}: ${now}`).toHaveLength(intendedCells(row.text).length)
        expect(intendedCells(now), path).toEqual(intendedCells(row.text))
        rows++
      })
    }
    expect(rows).toBeGreaterThan(200)
    expect(brokenBefore).toBeGreaterThan(20)
  })

  it('keeps 100% of gold refs resolvable after every codemod and rolls back exactly', async () => {
    const vault = fresh()
    const original = treeManifest(vault)
    const r = await cli('all', '--vault', vault, '--apply', '--json', '--min-bytes', '4096', '--gold', goldPath, ...FLAGS)
    expect(r.audit.gold.before.total).toBeGreaterThan(50)
    expect(r.audit.gold.before.survival).toBe(1)
    expect(r.audit.gold.after.survival).toBe(1)
    expect(r.audit.queues.append_logs.after).toBe(r.audit.queues.append_logs.afterByCode.split_skipped ?? 0)
    await cli('rollback', '--vault', vault)
    const restored = treeManifest(vault).files
    expect(Object.fromEntries(Object.entries(restored).filter(([p]) => !p.startsWith('.kb-codemods/')))).toEqual(original.files)
  })

  it('leaves every migrated page in the strict archway.kb.v1 frontmatter shape', async () => {
    const vault = fresh()
    await cli('all', '--vault', vault, '--apply', '--min-bytes', '4096', ...FLAGS)
    const files = loadVault(vault).files
    const kinds: ReadonlySet<string> = new Set(EDGE_KINDS)
    let migrated = 0
    let edgeLists = 0
    for (const [path, text] of files) {
      if (!path.endsWith('.md') || !podLayout(path)) continue
      const doc = Doc.parse(path, text)
      if (!doc.editable) continue
      migrated++
      expect(doc.str('type'), path).toMatch(new RegExp(DOC_TYPE_RE))
      const tldr = doc.get('tldr')
      if (typeof tldr === 'string') expect([...tldr.trim()].length, path).toBeLessThanOrEqual(TLDR_MAX)
      if (doc.has('scope')) expect(doc.get('scope'), path).toMatch(new RegExp(SCOPE_RE))
      const sup = doc.get('superseded_by')
      if (sup !== undefined && path !== 'archway/law/patterns/keystone-split-pattern.md') expect(typeof sup, path).toBe('string')
      const edges = doc.get('edges')
      if (!Array.isArray(edges)) continue
      edgeLists++
      for (const e of edges) {
        expect(kinds.has((e as { kind: string }).kind), `${path}: ${JSON.stringify(e)}`).toBe(true)
        const to = (e as { to: unknown }).to
        expect(typeof to, path).toBe('string')
        // Rust canonical_ref: `[[lowercase ref]]` or lowercase `pod://`; other URIs stay as written
        if (!/^https?:\/\//.test(to as string)) expect(to, path).toMatch(/^(\[\[[^A-Z[\]|#]+\]\]|pod:\/\/[^A-Z]+)$/)
      }
    }
    expect(migrated).toBeGreaterThan(400)
    expect(edgeLists).toBe(2)
    expect(files.has('Wiki/Clients/acme/Keystone Client Note.md')).toBe(true)
    const fly = Doc.parse('archway/law/concepts/keystone-flywheel.md', files.get('archway/law/concepts/keystone-flywheel.md') as string)
    expect(fly.get('scope')).toBe('company')
    expect(fly.get('legacy_scope')).toBe('Everyone in ops')
    expect(fly.get('edges')).toContainEqual({ kind: 'related', to: '[[law/people/keystone-person]]' })
    expect(fly.get('edges')).toContainEqual({ kind: 'evidence', to: '[[evidence/generated/keystone-digest]]' })
    expect(fly.get('edges')).toContainEqual({ kind: 'cites', to: '[[keystone missing page]]' })
    const retry = Doc.parse('x.md', files.get('archway/law/patterns/keystone-retry-pattern.md') as string)
    expect(retry.get('superseded_by')).toBe('law/concepts/keystone-flywheel')
  })
})
