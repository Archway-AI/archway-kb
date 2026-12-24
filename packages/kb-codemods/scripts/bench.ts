/**
 * End-to-end proof on a synthetic vault: dry-run purity, timed cold applies,
 * second-run idempotency (git status must be clean) for the pipeline and for
 * each codemod. Every CLI call is a fresh `node` process, so wall times
 * include startup. Prints one JSON summary.
 *
 *   node scripts/bench.ts [--files 1500] [--bytes 25165824] [--seed 42] [--runs 5] [--out <dir>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { generateVault, writeVault } from '../fixtures/synthetic-vault.ts'
import { treeManifest } from '../src/vault.ts'

const { values } = parseArgs({
  options: {
    files: { type: 'string', default: '1500' },
    bytes: { type: 'string', default: String(24 * 1024 * 1024) },
    seed: { type: 'string', default: '42' },
    runs: { type: 'string', default: '5' },
    out: { type: 'string', default: join(process.env.TMPDIR ?? tmpdir(), 'kb-codemods-bench') },
  },
})
const CLI = join(import.meta.dirname, '../src/cli.ts')
const CODEMODS = ['normalize-lifecycle', 'repair-links-and-edges', 'split-append-logs', 'migrate-keystone-layout', 'scaffold-tldr-and-answers']
const out = values.out
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
}

function cli(...args: string[]): { ms: number; report: Record<string, unknown> } {
  const reportPath = join(out, `report-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const t0 = performance.now()
  const r = spawnSync(process.execPath, [CLI, ...args, '--report', reportPath, '--timings'], { encoding: 'utf8' })
  const ms = Math.round(performance.now() - t0)
  if (r.status !== 0) throw new Error(`cli ${args.join(' ')} failed:\n${r.stderr}`)
  return { ms, report: JSON.parse(readFileSync(reportPath, 'utf8')) }
}

function copy(name: string): string {
  const dir = join(out, name)
  cpSync(join(out, 'base'), dir, { recursive: true })
  return dir
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number

// 1. Vault
const vault = generateVault({ files: Number(values.files), bytes: Number(values.bytes), seed: Number(values.seed) })
const base = join(out, 'base')
writeVault(base, vault)
const gold = join(out, 'gold.json')
writeFileSync(gold, JSON.stringify({ entries: vault.gold }))
git(base, 'init', '-q')
git(base, 'add', '-A')
git(base, 'commit', '-qm', 'synthetic vault')
const markdownBytes = [...vault.files.values()].reduce((n, t) => n + Buffer.byteLength(t), 0)

// 2. Dry-run purity
const dry = copy('dry')
const manifestBefore = treeManifest(dry).root
const dryRun = cli('all', '--vault', dry, '--dry-run', '--gold', gold)
const manifestAfter = treeManifest(dry).root

// 3. Cold applies, then a second run on the first copy
const applies = Array.from({ length: Number(values.runs) }, (_, i) => cli('all', '--vault', copy(`apply-${i}`), '--apply', '--gold', gold))
const first = join(out, 'apply-0')
git(first, 'add', '-A')
git(first, 'commit', '-qm', 'run 1')
const second = cli('all', '--vault', first, '--apply', '--gold', gold)
const secondStatus = git(first, 'status', '--porcelain')

// 4. Rollback of an apply restores the generated tree exactly (the journal folder aside)
const rolledBack = copy('rollback')
cli('all', '--vault', rolledBack, '--apply')
const rollbackRun = spawnSync(process.execPath, [CLI, 'rollback', '--vault', rolledBack], { encoding: 'utf8' })
if (rollbackRun.status !== 0) throw new Error(`rollback failed:\n${rollbackRun.stderr}`)
const withoutState = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith('.kb-codemods/')))
const rollbackExact = JSON.stringify(withoutState(treeManifest(rolledBack).files)) === JSON.stringify(withoutState(treeManifest(base).files))

// 5. Each codemod alone, twice, at full scale
const perCodemod = CODEMODS.map((command) => {
  const dir = copy(`idem-${command}`)
  const one = cli(command, '--vault', dir, '--apply', '--apply-safe-supersessions')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'run 1', '--allow-empty')
  const two = cli(command, '--vault', dir, '--apply', '--apply-safe-supersessions')
  const status = git(dir, 'status', '--porcelain')
  const s1 = one.report.summary as { filesChanged: number }
  const s2 = two.report.summary as { filesChanged: number }
  return { command, run1FilesChanged: s1.filesChanged, run1Ms: one.ms, run2FilesChanged: s2.filesChanged, run2Ms: two.ms, gitClean: status === '' }
})

const firstReport = applies[0]?.report as { summary: unknown; audit: { queues: unknown; gold: { before: { survival: number; total: number }; after: { survival: number; total: number } } } }
const timings = applies.map((a) => a.report.timings as Record<string, number>)
const summary = {
  host: { node: process.version },
  vault: { markdownFiles: vault.files.size, otherFiles: vault.binary.size, markdownBytes, seed: Number(values.seed), gold: vault.gold.length },
  dryRun: { wallMs: dryRun.ms, timings: dryRun.report.timings, manifestBefore, manifestAfter, byteIdentical: manifestBefore === manifestAfter, filesPlanned: (dryRun.report.summary as { filesChanged: number }).filesChanged },
  apply: {
    runs: applies.length,
    wallMs: { min: Math.min(...applies.map((a) => a.ms)), median: median(applies.map((a) => a.ms)), max: Math.max(...applies.map((a) => a.ms)), all: applies.map((a) => a.ms) },
    medianPhaseMs: Object.fromEntries(Object.keys(timings[0] ?? {}).map((k) => [k, median(timings.map((t) => t[k] as number))])),
    summary: firstReport.summary,
  },
  rollback: { exact: rollbackExact },
  secondRun: { wallMs: second.ms, filesChanged: (second.report.summary as { filesChanged: number }).filesChanged, gitStatusClean: secondStatus === '' },
  perCodemod,
  audit: firstReport.audit.queues,
  gold: { before: firstReport.audit.gold.before.survival, after: firstReport.audit.gold.after.survival, total: firstReport.audit.gold.after.total },
}
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
const pass =
  summary.dryRun.byteIdentical &&
  rollbackExact &&
  summary.secondRun.gitStatusClean && summary.secondRun.filesChanged === 0 && perCodemod.every((p) => p.gitClean && p.run2FilesChanged === 0) && summary.gold.after === 1 && summary.apply.wallMs.max < 3000
process.exitCode = pass ? 0 : 1
