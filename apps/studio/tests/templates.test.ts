import { describe, expect, it } from 'vitest'
import { lintMarkdown } from '../src/kb/lint.ts'
import { TEMPLATE_TYPES, renderTemplate, templateType } from '../src/kb/templates.ts'
import { seedNewDocument } from '../src/screens/NewDocument.tsx'

const ctx = { selfUri: 'pod://acme/law/templates/new-page.md', knownUris: new Set<string>() }

describe('document templates', () => {
  it.each(TEMPLATE_TYPES)('%s lints with zero errors on both lanes', (type) => {
    for (const lane of ['law', 'evidence'] as const) {
      const text = renderTemplate({ title: 'Holiday freeze', type: type === 'default' ? 'note' : type, lane, authority: 'ops-council', validFrom: '2026-12-24T00:00:00Z' })
      const errors = lintMarkdown(text, { ...ctx, selfUri: `pod://acme/${lane}/templates/new-page.md` }).filter((d) => d.severity === 'error')
      expect(errors).toEqual([])
    }
  })

  it('picks the body by type and falls back to the default template', () => {
    expect(renderTemplate({ title: 'R', type: 'runbook', lane: 'law', authority: 'ops', validFrom: '2026-12-24T00:00:00Z' })).toContain('## Roll back')
    expect(renderTemplate({ title: 'D', type: 'decision', lane: 'law', authority: 'ops', validFrom: '2026-12-24T00:00:00Z' })).toContain('## Options considered')
    expect(templateType('playbook')).toBe('default')
    expect(renderTemplate({ title: '', type: 'playbook', lane: 'law', authority: 'ops', validFrom: '2026-12-24T00:00:00Z' })).toContain('# Untitled\n')
  })

  it('starts a past question draft with its question and a place for the answer', () => {
    const input = { title: 'Shipping', type: 'policy', lane: 'law' as const, authority: 'ops', validFrom: '2026-12-24T00:00:00Z', answers: ['Do you ship to Norway?'] }
    const text = seedNewDocument(input)
    expect(text).toContain('---\n# Shipping\n\n## Summary\n\n## Questions\nDo you ship to Norway?\n\n## Answer')
    expect(lintMarkdown(text, ctx).filter(d => d.severity === 'error')).toEqual([])
  })

  it('backs the New document seed', () => {
    const input = { title: 'Holiday freeze', type: 'policy', lane: 'law' as const, authority: 'ops-council', validFrom: '2026-12-24T00:00:00Z' }
    expect(seedNewDocument(input)).toBe(renderTemplate(input))
    expect(seedNewDocument(input)).toMatch(/^---\ntitle: Holiday freeze\ntype: policy\nlane: law\nlifecycle: draft\n/)
  })
})
