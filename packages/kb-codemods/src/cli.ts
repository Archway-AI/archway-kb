#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'
import { type AuditSide, auditMarkdown, auditSide, combineAudit, parseGold } from './audit.ts'
import { POD_SLUG_RE } from './contract.ts'
import { type CodemodResult, DEFAULT_OPTIONS, type Edit, type Finding, type Options, QUEUES } from './codemod.ts'
import { unifiedDiff } from './diff.ts'
import type { Files } from './layout.ts'
import { CODEMODS, runPipeline } from './pipeline.ts'
import { applyChanges, type FileChange, isInsideVault, loadVault, planChanges, rollback, treeManifest } from './vault.ts'

/** Neutral names for codemods whose canonical name predates them. Both spellings run the same codemod. */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = { 'migrate-wiki-layout': 'migrate-keystone-layout' }

export const COMMANDS = [...CODEMODS.keys(), ...Object.keys(COMMAND_ALIASES), 'all', 'audit-report', 'rollback', 'manifest'] as const

const USAGE = `Usage: archway-kb-codemods <command> --vault <dir> [options]

Commands:
  normalize-lifecycle        map legacy status strings to archway.kb.v1 lifecycle; flag zombie-active pages
  repair-links-and-edges     fix table wikilink escapes, normalize edges, retarget uniquely-resolvable broken links
  split-append-logs          move older dated sections of large pages into an evidence log
  migrate-wiki-layout        move Wiki/<Folder>/<Name>.md to <pod>/<law|evidence>/<category>/<slug>.md
                             (alias: migrate-keystone-layout)
  scaffold-tldr-and-answers  draft tldr/answers stubs into a review pack (never edits the vault)
  all                        run the five codemods in order and audit before vs after
  audit-report               read-only: current queues vs what "all" would leave, plus gold survival
  rollback                   restore the files touched by the latest applied run (or --journal <name>)
  manifest                   print the sha256 tree manifest of the vault

Options:
  --dry-run                  plan only; the default. Nothing under --vault is written.
  --apply                    write the changes (journaled for rollback)
  --json                     print the full JSON report on stdout
  --diff                     print a unified diff of every planned change
  --pod <slug>               pod for legacy pages (default: archway)
  --apply-safe-supersessions mark zombie-active pages superseded when the target resolves
  --min-bytes <n>            split-append-logs size threshold (default: 15360)
  --min-dated-headers <n>    split-append-logs dated-section threshold (default: 2)
  --keep-latest <n>          dated sections kept on the lean page (default: 1)
  --gold <file>              gold manifest for survival checks
  --report <file>            also write the JSON report to <file> (outside the vault)
  --markdown <file>          write the Markdown audit summary to <file> (outside the vault)
  --review-pack <file>       write the scaffold review pack to <file> (outside the vault)
  --journal <name>           journal to roll back (default: latest)
  --force                    roll back even if files changed after the run
  --timings                  add per-phase wall-clock milliseconds to the report
`

export interface Io {
  out(text: string): void
  err(text: string): void
}

const stdio: Io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }

class UsageError extends Error {}

function int(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer`)
  return n
}

export async function main(argv: readonly string[], io: Io = stdio): Promise<number> {
  try {
    return await run(argv, io)
  } catch (e) {
    io.err(`${e instanceof UsageError ? `${e.message}\n\n${USAGE}` : `error: ${(e as Error).message}\n`}`)
    return e instanceof UsageError ? 2 : 1
  }
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      vault: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      json: { type: 'boolean' },
      diff: { type: 'boolean' },
      pod: { type: 'string' },
      'apply-safe-supersessions': { type: 'boolean' },
      'min-bytes': { type: 'string' },
      'min-dated-headers': { type: 'string' },
      'keep-latest': { type: 'string' },
      gold: { type: 'string' },
      report: { type: 'string' },
      markdown: { type: 'string' },
      'review-pack': { type: 'string' },
      journal: { type: 'string' },
      force: { type: 'boolean' },
      timings: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const typed = positionals[0]
  const command = typed === undefined ? undefined : (COMMAND_ALIASES[typed] ?? typed)
  if (values.help || !command) {
    io.out(USAGE)
    return command || values.help ? 0 : 2
  }
  if (!(COMMANDS as readonly string[]).includes(command)) throw new UsageError(`unknown command "${typed}"`)
  if (!values.vault) throw new UsageError('--vault <dir> is required')
  if (values.apply && values['dry-run']) throw new UsageError('--apply and --dry-run are mutually exclusive')
  const root = resolve(values.vault)
  if (!existsSync(root)) throw new UsageError(`vault ${values.vault} does not exist`)
  const vaultReal = realpathSync(root)
  const outside = (file: string | undefined, flag: string) => {
    if (file === undefined) return
    const abs = resolve(file)
    let parent: string
    try {
      parent = realpathSync(dirname(abs))
    } catch {
      throw new UsageError(`--${flag} folder ${dirname(abs)} does not exist`)
    }
    if (isInsideVault(vaultReal, join(parent, basename(abs))) || isSymlink(abs)) {
      throw new UsageError(`--${flag} must point outside the vault and must not be a symlink`)
    }
  }
  outside(values.report, 'report')
  outside(values.markdown, 'markdown')
  outside(values['review-pack'], 'review-pack')

  if (command === 'manifest') {
    io.out(`${JSON.stringify(treeManifest(root), null, 2)}\n`)
    return 0
  }
  if (command === 'rollback') {
    const r = rollback(root, { journal: values.journal, force: values.force })
    io.out(values.json ? `${JSON.stringify(r, null, 2)}\n` : `rolled back ${r.journal}: restored ${r.restored.length} files\n`)
    return 0
  }

  const opts: Options = {
    pod: values.pod ?? DEFAULT_OPTIONS.pod,
    applySafeSupersessions: values['apply-safe-supersessions'] ?? false,
    minBytes: int(values['min-bytes'], 'min-bytes', DEFAULT_OPTIONS.minBytes),
    minDatedHeaders: int(values['min-dated-headers'], 'min-dated-headers', DEFAULT_OPTIONS.minDatedHeaders),
    keepLatest: Math.max(1, int(values['keep-latest'], 'keep-latest', DEFAULT_OPTIONS.keepLatest)),
  }
  if (!new RegExp(POD_SLUG_RE).test(opts.pod)) {
    throw new UsageError('--pod must be a lowercase slug such as archway or globex')
  }
  const clock = new Clock()
  const gold = values.gold ? parseGold(readFileSync(values.gold, 'utf8')) : null
  const loaded = clock.time('load', () => loadVault(root))
  const before = loaded.files
  const apply = values.apply === true && command !== 'audit-report'
  const wantAudit = command === 'all' || command === 'audit-report' || gold !== null
  const beforeAudit = wantAudit ? auditInWorker(before, opts, gold) : null

  let after: Files
  let edits: Edit[] = []
  let findings: Finding[] = []
  let reviewPack: unknown[] | undefined
  let byCommand: Record<string, CodemodResult> | undefined
  const codemod = CODEMODS.get(command)
  clock.start('codemods')
  if (codemod) {
    const r = codemod.run(before, opts)
    after = r.files
    edits = r.edits
    findings = r.findings
    reviewPack = r.reviewPack
  } else {
    const p = runPipeline(before, opts)
    after = p.files
    byCommand = p.results
    for (const r of Object.values(p.results)) {
      edits.push(...r.edits)
      findings.push(...r.findings)
      reviewPack ??= r.reviewPack
    }
  }

  clock.stop('codemods')
  const changes: FileChange[] = clock.time(apply ? 'write' : 'plan', () =>
    apply ? applyChanges(root, before, after, command).changes : planChanges(before, after),
  )
  const journal = apply && changes.length > 0 ? 'written' : null
  clock.start('audit')
  let auditReport = null
  if (beforeAudit) {
    const afterSide = changes.length === 0 ? null : auditSide(after, opts, gold)
    const beforeSide = await beforeAudit
    auditReport = combineAudit(beforeSide, afterSide ?? beforeSide)
  }
  clock.stop('audit')

  const report = {
    tool: 'archway-kb-codemods',
    command,
    mode: apply ? 'apply' : 'dry-run',
    options: opts,
    summary: {
      filesScanned: [...before.keys()].filter((p) => p.endsWith('.md')).length,
      filesSkipped: loaded.skipped,
      symlinksSkipped: loaded.symlinks,
      filesChanged: changes.length,
      created: changes.filter((c) => c.action === 'create').length,
      modified: changes.filter((c) => c.action === 'modify').length,
      deleted: changes.filter((c) => c.action === 'delete').length,
      edits: edits.length,
      findings: findings.length,
      byQueue: Object.fromEntries(
        QUEUES.map((q) => [q, { fixed: edits.filter((e) => e.queue === q).length, review: findings.filter((f) => f.queue === q).length }]),
      ),
      journal,
    },
    audit: auditReport,
    changes,
    edits,
    findings,
    reviewPack,
    timings: values.timings ? clock.done() : undefined,
    stages: byCommand ? Object.fromEntries(Object.entries(byCommand).map(([k, r]) => [k, { edits: r.edits.length, findings: r.findings.length }])) : undefined,
  }

  const json = `${JSON.stringify(report, null, 2)}\n`
  if (values.report) writeFileSync(values.report, json)
  if (values['review-pack'] && reviewPack) writeFileSync(values['review-pack'], `${JSON.stringify(reviewPack, null, 2)}\n`)
  if (values.markdown && auditReport) writeFileSync(values.markdown, auditMarkdown(auditReport))
  if (values.diff) for (const c of changes) io.out(unifiedDiff(c.path, before.get(c.path), after.get(c.path)))
  if (values.json) io.out(json)
  else {
    const s = report.summary
    io.out(
      `${command} (${report.mode}): ${s.filesChanged} files to change (${s.created} create, ${s.modified} modify, ${s.deleted} delete), ${s.edits} edits, ${s.findings} findings for review\n`,
    )
    if (s.symlinksSkipped.length > 0) io.out(`  skipped ${s.symlinksSkipped.length} symlinks: ${s.symlinksSkipped.join(', ')}\n`)
    for (const q of QUEUES) {
      const b = s.byQueue[q] as { fixed: number; review: number }
      if (b.fixed || b.review) io.out(`  ${q}: ${b.fixed} fixed, ${b.review} for review\n`)
    }
    if (auditReport) io.out(`\n${auditMarkdown(auditReport)}`)
  }
  return 0
}

function isSymlink(abs: string): boolean {
  try {
    return lstatSync(abs).isSymbolicLink()
  } catch {
    return false
  }
}

/** Audits the untouched snapshot on another thread while the codemods run. */
function auditInWorker(files: Files, opts: Options, gold: string[] | null): Promise<AuditSide> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./audit-worker.ts', import.meta.url), { workerData: { files, opts, gold } })
    worker.once('message', (side: AuditSide) => {
      resolve(side)
      void worker.terminate()
    })
    worker.once('error', reject)
  })
}

class Clock {
  private readonly t0 = performance.now()
  private readonly marks: Record<string, number> = {}
  private readonly open: Record<string, number> = {}

  time<T>(name: string, fn: () => T): T {
    this.start(name)
    const r = fn()
    this.stop(name)
    return r
  }

  start(name: string): void {
    this.open[name] = performance.now()
  }

  stop(name: string): void {
    this.marks[name] = Math.round(performance.now() - (this.open[name] as number))
  }

  done(): Record<string, number> {
    return { ...this.marks, total: Math.round(performance.now() - this.t0) }
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
