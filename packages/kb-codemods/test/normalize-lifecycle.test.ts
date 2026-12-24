import { describe, expect, it } from 'vitest'
import { normalizeLifecycle } from '../src/lifecycle.ts'
import { changed, mini, opts, twice } from './helpers.ts'

const P = 'Wiki/Decisions/Pricing Policy.md'
const OLD = 'Wiki/Decisions/Old Pricing.md'

describe('normalize-lifecycle', () => {
  it('maps legacy status strings to the canonical lifecycle and keeps the original in the report', () => {
    const files = mini()
    const r = normalizeLifecycle.run(files, opts())
    const text = r.files.get(P) as string
    expect(text).toMatch(/^lifecycle: active$/m)
    expect(text).not.toMatch(/^status:/m)
    expect(r.edits).toContainEqual(expect.objectContaining({ path: P, queue: 'lifecycle_drift', from: 'approved', to: 'active' }))
    expect(r.files.get('Wiki/Hubs/Ops Hub.md')).toMatch(/^lifecycle: draft$/m)
    expect(r.files.get('Wiki/Decisions/Discount Ladder.md')).toMatch(/^lifecycle: active$/m)
    // body bytes never change
    expect(text.endsWith((files.get(P) as string).slice((files.get(P) as string).indexOf('# Pricing Policy')))).toBe(true)
  })

  it('quarantines unknown status values instead of guessing', () => {
    const files = mini()
    const r = normalizeLifecycle.run(files, opts())
    const path = 'Wiki/SOPs/Onboarding SOP.md'
    expect(r.files.get(path)).toBe(files.get(path))
    expect(r.findings).toContainEqual(expect.objectContaining({ path, code: 'unknown_status', queue: 'lifecycle_drift' }))
  })

  it('flags zombie-active pages with a proposal and leaves them alone by default', () => {
    const files = mini()
    const r = normalizeLifecycle.run(files, opts())
    expect(r.files.get(OLD)).toBe(files.get(OLD))
    const old = r.findings.find((f) => f.path === OLD && f.code === 'zombie_active')
    expect(old?.data).toMatchObject({ target: 'Pricing Policy', resolvedPath: P, action: 'safe_supersession' })
    const tiering = r.findings.find((f) => f.path === 'Wiki/Decisions/Legacy Tiering.md' && f.code === 'zombie_active')
    expect(tiering?.data).toMatchObject({ target: null, action: 'studio_review' })
  })

  it('applies safe supersessions only when asked and only with a resolvable target', () => {
    const r = normalizeLifecycle.run(mini(), opts({ applySafeSupersessions: true }))
    const old = r.files.get(OLD) as string
    expect(old).toMatch(/^lifecycle: superseded$/m)
    expect(old).toMatch(/^superseded_by: Wiki\/Decisions\/Pricing Policy$/m)
    expect(r.files.get('Wiki/Decisions/Legacy Tiering.md')).toMatch(/^lifecycle: active$/m)
  })

  it('is idempotent', () => {
    for (const applySafeSupersessions of [false, true]) {
      const { first, second } = twice(normalizeLifecycle, mini(), opts({ applySafeSupersessions }))
      expect(changed(first.files, second.files)).toEqual([])
      expect(second.edits).toEqual([])
    }
  })
})
