import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { type Files, isMarkdown, REDIRECTS_PATH, STATE_DIR } from './layout.ts'

export const JOURNAL_DIR = `${STATE_DIR}/journal`

export interface LoadedVault {
  files: Files
  /** Markdown files that are not valid UTF-8; codemods never touch them. */
  skipped: string[]
  /** Symlinks found in the vault; never read, never written through. */
  symlinks: string[]
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Every `.md` file outside dot-directories, plus the redirect table. */
export function loadVault(root: string): LoadedVault {
  const files: Files = new Map()
  const skipped: string[] = []
  const symlinks: string[] = []
  for (const rel of walk(root, '', (name) => !name.startsWith('.'), symlinks)) {
    if (!isMarkdown(rel)) continue
    try {
      files.set(rel, utf8.decode(readFileSync(join(root, rel))))
    } catch {
      skipped.push(rel)
    }
  }
  const link = firstSymlink(root, REDIRECTS_PATH)
  if (link) symlinks.push(link)
  else {
    try {
      files.set(REDIRECTS_PATH, readFileSync(join(root, REDIRECTS_PATH), 'utf8'))
    } catch {
      // no redirects yet
    }
  }
  return { files, skipped, symlinks }
}

export interface FileChange {
  path: string
  action: 'create' | 'modify' | 'delete'
  bytesBefore: number
  bytesAfter: number
  /** sha256 of the new content; rollback uses it to detect later edits. */
  afterSha: string | null
}

export function planChanges(before: Files, after: Files): FileChange[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  const out: FileChange[] = []
  for (const path of paths) {
    const a = before.get(path)
    const b = after.get(path)
    if (a === b) continue
    out.push({
      path,
      action: a === undefined ? 'create' : b === undefined ? 'delete' : 'modify',
      bytesBefore: a === undefined ? 0 : Buffer.byteLength(a),
      bytesAfter: b === undefined ? 0 : Buffer.byteLength(b),
      afterSha: b === undefined ? null : sha256(b),
    })
  }
  return out
}

interface JournalEntry {
  path: string
  before: string | null
  afterSha: string | null
}

interface Journal {
  version: 1
  command: string
  entries: JournalEntry[]
}

/**
 * Writes `after` over the vault. The journal (every touched file's prior
 * content) lands first, then each file is written to a temp path and renamed
 * into place, so an interrupted run is recoverable with `rollback`. Refuses to
 * write if any target changed on disk since the vault was loaded.
 */
export function applyChanges(root: string, before: Files, after: Files, command: string): { journal: string | null; changes: FileChange[] } {
  const changes = planChanges(before, after)
  if (changes.length === 0) return { journal: null, changes }
  const vault = realpathSync(root)
  const targets = changes.map((c) => ({ path: c.path, abs: assertInsideVaultNoSymlinks(vault, c.path), content: after.get(c.path) ?? null }))
  for (const t of targets) {
    const disk = readOrNull(t.abs)
    const expected = before.get(t.path)
    if (disk === null ? expected !== undefined : expected === undefined || !disk.equals(Buffer.from(expected))) {
      throw new Error(`${t.path} changed on disk since the vault was loaded; nothing was written`)
    }
  }
  const journal: Journal = {
    version: 1,
    command,
    entries: changes.map((c) => ({ path: c.path, before: before.get(c.path) ?? null, afterSha: c.afterSha })),
  }
  const seq = String(journalNames(vault, true).length + 1).padStart(4, '0')
  const journalPath = `${JOURNAL_DIR}/${seq}-${command}.json`
  const journalAbs = assertInsideVaultNoSymlinks(vault, journalPath)
  mkdirSync(dirname(journalAbs), { recursive: true })
  atomicWrite(journalAbs, JSON.stringify(journal))
  writeEntries(vault, targets)
  return { journal: journalPath, changes }
}

export interface RollbackResult {
  journal: string
  restored: string[]
}

/** Restores the files touched by one journaled run (the latest by default). */
export function rollback(root: string, opts: { journal?: string; force?: boolean } = {}): RollbackResult {
  const vault = realpathSync(root)
  const names = journalNames(vault)
  const name = opts.journal ?? names[names.length - 1]
  if (!name) throw new Error('no journaled run to roll back')
  const journalPath = journalFile(name)
  const journalAbs = assertInsideVaultNoSymlinks(vault, journalPath)
  const entries = parseJournal(readFileSync(journalAbs, 'utf8'), journalPath)
  const targets = entries.map((e) => ({ path: e.path, abs: assertInsideVaultNoSymlinks(vault, e.path), content: e.before, afterSha: e.afterSha }))
  const drifted = targets.filter((t) => {
    const disk = readOrNull(t.abs)
    return (disk === null ? null : sha256(disk)) !== t.afterSha
  })
  if (drifted.length > 0 && !opts.force) {
    throw new Error(`files changed after the run, pass --force to overwrite: ${drifted.map((e) => e.path).join(', ')}`)
  }
  writeEntries(vault, targets)
  renameSync(journalAbs, journalAbs.replace(/\.json$/, '.rolled-back'))
  return { journal: journalPath, restored: targets.map((t) => t.path) }
}

const JOURNAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/

/** `--journal` is a plain `.json` file name in the journal folder, optionally with the `.kb-codemods/journal/` prefix rollback prints. */
function journalFile(name: string): string {
  const plain = name.startsWith(`${JOURNAL_DIR}/`) ? name.slice(JOURNAL_DIR.length + 1) : name
  if (!JOURNAL_NAME.test(plain) || plain.includes('..')) {
    throw new Error(`--journal ${JSON.stringify(name)} must be a .json file name in ${JOURNAL_DIR}/`)
  }
  return `${JOURNAL_DIR}/${plain}`
}

function parseJournal(text: string, journalPath: string): JournalEntry[] {
  const bad = (why: string) => new Error(`${journalPath} is not a valid journal: ${why}; nothing was written`)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw bad('not JSON')
  }
  const entries = (data as Partial<Journal> | null)?.entries
  if (!Array.isArray(entries)) throw bad('no entries array')
  for (const e of entries as Partial<JournalEntry>[]) {
    const ok =
      typeof e === 'object' &&
      e !== null &&
      typeof e.path === 'string' &&
      (e.before === null || typeof e.before === 'string') &&
      (e.afterSha === null || typeof e.afterSha === 'string')
    if (!ok) throw bad('an entry needs path, before and afterSha')
  }
  return entries as JournalEntry[]
}

/** True when `abs` is `vaultReal` or below it. Both must be canonical. */
export function isInsideVault(vaultReal: string, abs: string): boolean {
  return abs === vaultReal || abs.startsWith(vaultReal + sep)
}

/**
 * The only way a vault-relative path becomes an absolute path that is written,
 * deleted or renamed. `rel` must be a relative POSIX path with no empty, `.` or
 * `..` segment and no NUL byte, and no existing component from `vaultReal` down
 * to the target may be a symlink. Throws before anything touches the disk.
 */
export function assertInsideVaultNoSymlinks(vaultReal: string, rel: string): string {
  if (rel.includes('\0') || isAbsolute(rel) || rel.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`unsafe vault path ${JSON.stringify(rel)}: must be relative and normalized; nothing was written`)
  }
  const abs = resolve(vaultReal, rel)
  if (!isInsideVault(vaultReal, abs)) throw new Error(`${JSON.stringify(rel)} leaves the vault; nothing was written`)
  const link = firstSymlink(vaultReal, rel)
  if (link) throw new Error(`${link} is a symlink; refusing to write ${rel} through it; nothing was written`)
  return abs
}

/** The first existing component of `rel` under `root` that is a symlink, or null. */
function firstSymlink(root: string, rel: string): string | null {
  const parts = rel.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join('/')
    try {
      if (lstatSync(join(root, prefix)).isSymbolicLink()) return prefix
    } catch {
      return null
    }
  }
  return null
}

/** sha256 of every file under root except `.git`, keyed by relative path. */
export function treeManifest(root: string): { root: string; files: Record<string, string> } {
  const files: Record<string, string> = {}
  for (const rel of walk(root, '', (name) => name !== '.git', [])) files[rel] = sha256(readFileSync(join(root, rel)))
  const lines = Object.entries(files).map(([p, h]) => `${h}  ${p}\n`)
  return { root: sha256(lines.join('')), files }
}

/** `abs` comes from `assertInsideVaultNoSymlinks`, and so do the folders made and pruned here. */
function writeEntries(vault: string, entries: { path: string; abs: string; content: string | null }[]): void {
  const made = new Set<string>()
  for (const e of entries) {
    if (e.content === null) continue
    const dir = dirname(e.abs)
    if (!made.has(dir)) {
      mkdirSync(dir, { recursive: true })
      made.add(dir)
    }
    atomicWrite(e.abs, e.content)
  }
  const emptied = new Set<string>()
  for (const e of entries) {
    if (e.content !== null) continue
    try {
      unlinkSync(e.abs)
    } catch {
      // already gone
    }
    for (let d = dirname(e.path); d !== '.' && d !== ''; d = dirname(d)) emptied.add(d)
  }
  pruneEmptyDirs(vault, emptied)
}

function atomicWrite(abs: string, content: string): void {
  const tmp = `${abs}.kb-codemods-${process.pid}.tmp`
  writeFileSync(tmp, content, { flag: 'wx' })
  renameSync(tmp, abs)
}

/** Removes directories left empty by deletes, deepest first. */
function pruneEmptyDirs(root: string, dirs: Set<string>): void {
  const deepestFirst = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1))
  for (const dir of deepestFirst) {
    try {
      if (readdirSync(join(root, dir)).length === 0) rmdirSync(join(root, dir))
    } catch {
      // not empty or already gone
    }
  }
}

function journalNames(root: string, all = false): string[] {
  try {
    return readdirSync(join(root, JOURNAL_DIR))
      .filter((n) => all || n.endsWith('.json'))
      .sort()
  } catch {
    return []
  }
}

function readOrNull(abs: string): Buffer | null {
  return existsSync(abs) ? readFileSync(abs) : null
}

/** Regular files under `rel`, sorted. Symlinks are never followed; they go to `symlinks`. */
function* walk(root: string, rel: string, keep: (name: string) => boolean, symlinks: string[]): Generator<string> {
  const entries = readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const e of entries) {
    if (!keep(e.name)) continue
    const child = rel ? `${rel}/${e.name}` : e.name
    if (e.isSymbolicLink()) symlinks.push(child)
    else if (e.isDirectory()) yield* walk(root, child, keep, symlinks)
    else if (e.isFile()) yield child
  }
}
