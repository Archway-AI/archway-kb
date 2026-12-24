import { describe, expect, it } from 'vitest'
import { splitAppendLogs } from '../src/split-logs.ts'
import { changed, mini, opts, twice } from './helpers.ts'

const P = 'Wiki/Runbooks/Deploy Runbook.md'
const LOG = 'Wiki/Logs/deploy-runbook-log.md'

function section(text: string, heading: string, next: string | null): string {
  const start = text.indexOf(heading)
  return text.slice(start, next === null ? undefined : text.indexOf(next, start + 1))
}

describe('split-append-logs', () => {
  it('leaves pages under the size threshold alone', () => {
    const r = splitAppendLogs.run(mini(), opts())
    expect(changed(mini(), r.files)).toEqual([])
  })

  it('moves older dated sections verbatim into an evidence log and keeps the latest', () => {
    const files = mini()
    const src = files.get(P) as string
    const r = splitAppendLogs.run(files, opts({ minBytes: 0 }))
    const lean = r.files.get(P) as string
    const log = r.files.get(LOG) as string
    const jan = section(src, '## 2026-01-05', '## 2026-02-11')
    const feb = section(src, '## 2026-02-11', '## 2026-03-20')
    const mar = section(src, '## 2026-03-20', null)
    expect(jan).toContain('## 2026-01-06 not a heading, inside a fence')
    expect(feb).toContain('### Details')
    expect(log).toContain(jan + feb)
    expect(lean).not.toContain(jan)
    expect(lean).not.toContain(feb)
    expect(lean.endsWith(mar)).toBe(true)
    expect(lean).toContain('## Current procedure')
    expect(lean).toMatch(/^fed_by:\n {2}- Wiki\/Logs\/deploy-runbook-log$/m)
    expect(lean).toContain('[[Wiki/Logs/deploy-runbook-log|Deploy Runbook Log]]')
    expect(log).toMatch(/^lane: evidence$/m)
    expect(log).toMatch(/^lifecycle: active$/m)
    expect(log).toMatch(/^relates_to: Wiki\/Runbooks\/Deploy Runbook$/m)
    expect(r.edits).toContainEqual(expect.objectContaining({ path: P, queue: 'append_logs' }))
  })

  it('skips pages whose dated sections are interleaved with other sections and says why', () => {
    const files = mini()
    files.set(
      'Wiki/Runbooks/Mixed.md',
      '---\ntitle: Mixed\nlifecycle: active\n---\n# Mixed\n\n## 2026-01-01\n\na\n\n## Notes\n\nb\n\n## 2026-01-02\n\nc\n',
    )
    const r = splitAppendLogs.run(files, opts({ minBytes: 0 }))
    expect(r.files.get('Wiki/Runbooks/Mixed.md')).toBe(files.get('Wiki/Runbooks/Mixed.md'))
    expect(r.findings).toContainEqual(expect.objectContaining({ path: 'Wiki/Runbooks/Mixed.md', code: 'split_skipped', detail: expect.stringContaining('interleaved') }))
  })

  it('never splits evidence pages, even legacy ones whose folder implies the evidence lane', () => {
    const files = mini()
    const path = 'Wiki/MeetingNotes/Weekly Sync.md'
    files.set(path, '---\ntitle: Weekly Sync\nstatus: published\n---\n# Weekly Sync\n\n## 2026-01-01\n\na\n\n## 2026-01-08\n\nb\n\n## 2026-01-15\n\nc\n')
    const r = splitAppendLogs.run(files, opts({ minBytes: 0 }))
    expect(r.files.get(path)).toBe(files.get(path))
    expect(r.edits.map((e) => e.path)).not.toContain(path)
  })

  it('is idempotent', () => {
    const { first, second } = twice(splitAppendLogs, mini(), opts({ minBytes: 0 }))
    expect(changed(first.files, second.files)).toEqual([])
    expect(second.edits).toEqual([])
  })
})
