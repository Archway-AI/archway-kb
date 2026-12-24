import { describe, expect, it } from 'vitest'
import { migrateKeystoneLayout } from '../src/migrate.ts'
import { readRedirects } from '../src/layout.ts'
import { changed, mini, opts, twice } from './helpers.ts'

const NEW = 'archway/law/decisions/pricing-policy.md'

describe('migrate-keystone-layout', () => {
  it('moves legacy pages into the pod layout and fills required fields from folder rules', () => {
    const files = mini()
    const r = migrateKeystoneLayout.run(files, opts())
    expect(r.files.has('Wiki/Decisions/Pricing Policy.md')).toBe(false)
    const text = r.files.get(NEW) as string
    expect(text).toMatch(/^pod: archway$/m)
    expect(text).toMatch(/^lane: law$/m)
    expect(text).toMatch(/^type: adr$/m)
    expect(text).toMatch(/^authority: finance-council$/m)
    expect(text).toMatch(/^clearance: general$/m)
    const meeting = r.files.get('archway/evidence/meetings/2026-03-04-pricing-sync.md') as string
    expect(meeting).toMatch(/^lane: evidence$/m)
    expect(meeting).toMatch(/^authority: archway\/meetings$/m)
    expect(r.files.has('archway/law/runbooks/status-page.md')).toBe(true)
    expect(r.files.has('archway/law/hubs/billing-hub.md')).toBe(true)
  })

  it('migrates into a neutral pod slug', () => {
    const r = migrateKeystoneLayout.run(mini(), opts({ pod: 'globex' }))
    const text = r.files.get('globex/law/decisions/pricing-policy.md') as string
    expect(text).toMatch(/^pod: globex$/m)
    expect([...r.files.keys()].some((p) => p.startsWith('archway/'))).toBe(false)
  })

  it('flags documents it cannot place and leaves them where they are', () => {
    const files = mini()
    const r = migrateKeystoneLayout.run(files, opts())
    expect(r.files.get('Wiki/Scratch/Idea.md')).toBeDefined()
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Scratch/Idea.md', code: 'unknown_folder' }))
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Decisions/Standup Notes.md', code: 'lane_conflict' }))
    const collide = new Map(files)
    collide.set('Wiki/Decisions/Pricing-Policy.md', '---\ntitle: Pricing-Policy\n---\nx\n')
    const c = migrateKeystoneLayout.run(collide, opts())
    expect(c.findings.filter((f) => f.code === 'path_collision').map((f) => f.path)).toEqual([
      'Wiki/Decisions/Pricing Policy.md',
      'Wiki/Decisions/Pricing-Policy.md',
    ])
    expect(c.files.has('Wiki/Decisions/Pricing Policy.md')).toBe(true)
  })

  it('rewrites every wikilink and edge that pointed at a moved page and records redirects', () => {
    const files = mini()
    files.set(
      'Wiki/Decisions/Discount Ladder.md',
      (files.get('Wiki/Decisions/Discount Ladder.md') as string).replace('tldr:', 'edges:\n  relates_to: [Wiki/Hubs/Billing Hub]\ntldr:'),
    )
    const r = migrateKeystoneLayout.run(files, opts())
    expect(r.files.get('archway/law/hubs/billing-hub.md')).toContain('[[law/decisions/pricing-policy|Pricing Policy]]')
    expect(r.files.get('archway/law/decisions/discount-ladder.md')).toContain('relates_to: [law/hubs/billing-hub]')
    expect(r.files.get('Wiki/Decisions/Standup Notes.md')).toBeDefined()
    expect(readRedirects(r.files)).toMatchObject({ 'Wiki/Decisions/Pricing Policy': 'archway/law/decisions/pricing-policy' })
  })

  it('links from a page that stays behind use vault-relative IDs', () => {
    const files = mini()
    files.set('Wiki/Scratch/Idea.md', `${files.get('Wiki/Scratch/Idea.md')}\nSee [[Pricing Policy#Floor|floor]].\n`)
    const r = migrateKeystoneLayout.run(files, opts())
    expect(r.files.get('Wiki/Scratch/Idea.md')).toContain('[[archway/law/decisions/pricing-policy#Floor|floor]]')
  })

  it('is idempotent', () => {
    const { first, second } = twice(migrateKeystoneLayout, mini(), opts())
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })
})
