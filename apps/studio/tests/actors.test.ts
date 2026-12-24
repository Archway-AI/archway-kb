import { describe, expect, it } from 'vitest'
import { classifyActor } from '../src/kb/actors.ts'

describe('classifyActor', () => {
  it.each([
    ['agent:support-bot', 'agent', 'Support bot'],
    ['release-bot', 'agent', 'Release bot'],
    ['triage-agent', 'agent', 'Triage agent'],
    ['claude-code', 'agent', 'Claude'],
    ['codex', 'agent', 'Codex'],
    ['cursor-ide', 'agent', 'Cursor'],
    ['hermes-7', 'agent', 'Hermes'],
    ['eve', 'agent', 'Eve'],
    ['dana@acme.example', 'person', 'dana'],
    ['Dana Kim', 'person', 'Dana Kim'],
    ['Eve Moreau', 'person', 'Eve Moreau'],
    ['operator', 'unknown', 'operator'],
    ['', 'unknown', 'unknown'],
  ])('%s → %s', (raw, kind, name) => {
    const a = classifyActor(raw)
    expect(a.kind).toBe(kind)
    expect(a.name).toBe(name)
    expect(a.initials).toMatch(/^[A-Z?]{1,2}$/)
  })

  it('makes two-letter initials from two words', () => {
    expect(classifyActor('Dana Kim').initials).toBe('DK')
    expect(classifyActor('agent:support-bot').initials).toBe('SB')
  })
})
