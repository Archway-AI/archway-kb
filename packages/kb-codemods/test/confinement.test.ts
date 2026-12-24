import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { treeManifest } from '../src/vault.ts'
import { cli, sandbox } from './helpers.ts'

interface Entry {
  path: string
  before: string | null
  afterSha: string | null
}

function plantJournal(vault: string, name: string, entries: Entry[]): void {
  const dir = join(vault, '.kb-codemods/journal')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), JSON.stringify({ version: 1, command: 'all', entries }))
}

describe('rollback never writes or deletes outside the vault (P2-1)', () => {
  it('refuses a journal entry that leaves the vault and writes nothing at all', async () => {
    const hostile = ['../outside/pwned.md', 'Wiki/../../outside/pwned.md', './Wiki/pwned.md', 'ABSOLUTE', 'Wiki/pwned\0.md']
    for (const path of hostile) {
      const { vault, outside } = sandbox()
      const target = path === 'ABSOLUTE' ? join(outside, 'pwned.md') : path
      writeFileSync(join(outside, 'victim.md'), 'keep me')
      plantJournal(vault, '0001-all.json', [
        { path: 'Wiki/Hubs/Ops Hub.md', before: 'clobbered', afterSha: null },
        { path: target, before: 'pwned', afterSha: null },
        { path: '../outside/victim.md', before: null, afterSha: null },
      ])
      const before = treeManifest(vault)
      const r = await cli('rollback', '--vault', vault, '--force')
      expect(r.code, path).not.toBe(0)
      expect(readdirSync(outside), path).toEqual(['victim.md'])
      expect(treeManifest(vault), path).toEqual(before)
    }
  })

  it('refuses a --journal that is not a plain file name in the journal folder', async () => {
    const { base, vault } = sandbox()
    const evil = JSON.stringify({ version: 1, command: 'all', entries: [{ path: 'Wiki/pwned.md', before: 'pwned', afterSha: null }] })
    writeFileSync(join(base, 'outside.json'), evil)
    writeFileSync(join(vault, 'outside.json'), evil)
    mkdirSync(join(vault, '.kb-codemods/journal'), { recursive: true })
    symlinkSync(join(base, 'outside.json'), join(vault, '.kb-codemods/journal/0001-evil.json'))
    const before = treeManifest(vault)
    for (const name of ['../../outside.json', '../../../outside.json', join(base, 'outside.json'), '..\\..\\outside.json', '0001-evil.json', undefined]) {
      const r = await cli('rollback', '--vault', vault, '--force', ...(name === undefined ? [] : ['--journal', name]))
      expect(r.code, String(name)).not.toBe(0)
      expect(existsSync(join(vault, 'Wiki/pwned.md')), String(name)).toBe(false)
      expect(treeManifest(vault), String(name)).toEqual(before)
    }
  })
})

describe('apply never writes through a symlinked folder (P2-2)', () => {
  it.each([
    ['migrate-keystone-layout', 'archway'],
    ['split-append-logs', 'Wiki/Logs'],
    ['all', '.kb-codemods'],
  ])('%s --apply fails closed when %s is a symlink', async (command, linked) => {
    const { vault, outside } = sandbox()
    symlinkSync(outside, join(vault, linked))
    const before = treeManifest(vault)
    const r = await cli(command, '--vault', vault, '--apply', '--min-bytes', '0')
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(linked)
    expect(readdirSync(outside)).toEqual([])
    expect(treeManifest(vault)).toEqual(before)
    expect(lstatSync(join(vault, linked)).isSymbolicLink()).toBe(true)
  })
})

describe('the vault walk skips symlinked files (P3-1, P3-2)', () => {
  it('never reads a symlinked page and reports it as skipped', async () => {
    const { vault, outside } = sandbox()
    writeFileSync(join(outside, 'secret.md'), '---\nstatus: done\n---\n# Secret\n\nOUTSIDE-SECRET\n')
    symlinkSync(join(outside, 'secret.md'), join(vault, 'Wiki/Decisions/Linked.md'))
    const r = await cli('all', '--vault', vault, '--apply', '--json', '--min-bytes', '0')
    expect(r.code).toBe(0)
    expect(r.json().summary.symlinksSkipped).toEqual(['Wiki/Decisions/Linked.md'])
    expect(r.out).not.toContain('OUTSIDE-SECRET')
    const journal = join(vault, '.kb-codemods/journal')
    for (const name of readdirSync(journal)) expect(readFileSync(join(journal, name), 'utf8')).not.toContain('OUTSIDE-SECRET')
    expect(lstatSync(join(vault, 'Wiki/Decisions/Linked.md')).isSymbolicLink()).toBe(true)
  })

  it('skips a broken symlink instead of crashing', async () => {
    const { base, vault } = sandbox()
    symlinkSync(join(base, 'nowhere.md'), join(vault, 'Wiki/Broken.md'))
    const r = await cli('all', '--vault', vault, '--dry-run', '--json')
    expect(r.code).toBe(0)
    expect(r.json().summary.symlinksSkipped).toEqual(['Wiki/Broken.md'])
    expect((await cli('manifest', '--vault', vault)).code).toBe(0)
  })
})

describe('--report cannot land inside the vault through a symlink (P3-3)', () => {
  it('compares canonical paths for the vault and the report folder', async () => {
    const { base, vault, outside } = sandbox()
    const link = join(base, 'link')
    symlinkSync(vault, link)
    symlinkSync(join(vault, 'r.json'), join(outside, 'r.json'))
    for (const [v, report] of [
      [link, `${link}/r.json`],
      [vault, `${link}/r.json`],
      [link, `${vault}/r.json`],
      [vault, `${outside}/r.json`],
    ] as const) {
      const r = await cli('all', '--vault', v, '--report', report)
      expect(r.code, `${v} ${report}`).toBe(2)
      expect(existsSync(join(vault, 'r.json')), `${v} ${report}`).toBe(false)
    }
  })
})
