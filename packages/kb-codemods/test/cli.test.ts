import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { treeManifest } from '../src/vault.ts'
import { cli, copyMini, MINI_GOLD } from './helpers.ts'

const COMMANDS = ['normalize-lifecycle', 'repair-links-and-edges', 'split-append-logs', 'migrate-keystone-layout', 'scaffold-tldr-and-answers', 'all']

describe('cli', () => {
  it('dry-run leaves the vault byte-identical and still returns the full plan', async () => {
    const vault = copyMini()
    const before = treeManifest(vault)
    for (const command of [...COMMANDS, 'audit-report']) {
      const r = await cli(command, '--vault', vault, '--dry-run', '--json', '--min-bytes', '0', '--gold', MINI_GOLD)
      expect(r.code).toBe(0)
      expect(r.json().mode).toBe('dry-run')
    }
    const all = (await cli('all', '--vault', vault, '--json', '--min-bytes', '0')).json()
    expect(all.changes.length).toBeGreaterThan(0)
    expect(all.edits.length).toBeGreaterThan(0)
    expect(treeManifest(vault)).toEqual(before)
  })

  it('every codemod changes nothing on its second apply', async () => {
    for (const command of COMMANDS) {
      const vault = copyMini()
      const args = [command, '--vault', vault, '--apply', '--json', '--min-bytes', '0', '--apply-safe-supersessions']
      const first = (await cli(...args)).json()
      const after = treeManifest(vault)
      const second = (await cli(...args)).json()
      expect(second.changes, command).toEqual([])
      expect(second.summary.journal, command).toBeNull()
      expect(treeManifest(vault), command).toEqual(after)
      if (command !== 'scaffold-tldr-and-answers') expect(first.changes.length, command).toBeGreaterThan(0)
    }
  })

  it('rollback restores the exact pre-run tree', async () => {
    const vault = copyMini()
    const before = treeManifest(vault)
    await cli('all', '--vault', vault, '--apply', '--min-bytes', '0')
    expect(treeManifest(vault).root).not.toBe(before.root)
    const r = await cli('rollback', '--vault', vault)
    expect(r.code).toBe(0)
    const restored = treeManifest(vault)
    const journalFree = Object.fromEntries(Object.entries(restored.files).filter(([p]) => !p.startsWith('.kb-codemods/')))
    expect(journalFree).toEqual(before.files)
  })

  it('audits before vs after and keeps every gold ref resolvable', async () => {
    const vault = copyMini()
    const r = (await cli('all', '--vault', vault, '--apply', '--json', '--min-bytes', '0', '--apply-safe-supersessions', '--gold', MINI_GOLD)).json()
    const q = r.audit.queues
    expect(q.lifecycle_drift.before).toBeGreaterThan(q.lifecycle_drift.after)
    expect(q.zombie_active).toMatchObject({ before: 2, after: 1 })
    expect(q.link_defects.afterByCode).toEqual({ ambiguous_link: 1, dangling_link: 1 })
    expect(q.append_logs).toMatchObject({ before: 1, after: 0 })
    expect(q.legacy_layout.afterByCode).toEqual({ lane_conflict: 1, unknown_folder: 1 })
    expect(r.audit.gold.before.survival).toBe(1)
    expect(r.audit.gold.after.survival).toBe(1)
    const old = r.audit.gold.after.entries.find((e: { ref: string }) => e.ref === 'Wiki/Decisions/Old Pricing')
    expect(old).toMatchObject({ resolved: true, path: 'archway/law/decisions/pricing-policy.md', via: 'redirect+superseded_by' })
  })

  it('refuses to write reports inside the vault and rejects bad flags', async () => {
    const vault = copyMini()
    expect((await cli('all', '--vault', vault, '--report', `${vault}/r.json`)).code).toBe(2)
    expect((await cli('all', '--vault', vault, '--apply', '--dry-run')).code).toBe(2)
    expect((await cli('all', '--vault', vault, '--pod', 'Bad Pod')).code).toBe(2)
    expect((await cli('all', '--vault', vault, '--pod', 'client-')).code).toBe(2)
    expect((await cli('nope', '--vault', vault)).code).toBe(2)
  })

  it('migrate-wiki-layout is an alias of migrate-keystone-layout', async () => {
    const vault = copyMini()
    const alias = await cli('migrate-wiki-layout', '--vault', vault, '--json')
    const canonical = await cli('migrate-keystone-layout', '--vault', vault, '--json')
    expect(alias.code).toBe(0)
    expect(alias.json().command).toBe('migrate-keystone-layout')
    expect(alias.json().changes).toEqual(canonical.json().changes)
    expect(alias.json().changes.length).toBeGreaterThan(0)
  })

  it('writes the review pack outside the vault', async () => {
    const vault = copyMini()
    const pack = `${vault}.pack.json`
    await cli('scaffold-tldr-and-answers', '--vault', vault, '--review-pack', pack)
    const items = JSON.parse(readFileSync(pack, 'utf8'))
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i: { needs_review: boolean }) => i.needs_review)).toBe(true)
  })
})
