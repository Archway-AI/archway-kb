import { describe, expect, it } from 'vitest'
import { chunkSections } from '@archwayai/kb-contract'
import { lintMarkdown } from '../src/kb/lint.ts'
import { composeMarkdown, splitFrontmatter } from '../src/kb/markdown.ts'
import { planRename, renameProposal, validateRenameTarget } from '../src/kb/rename.ts'
import { createKbClient } from '../src/kb/client.ts'
import { V1, V2, fixture, fixtureFetch } from './helpers.ts'

const client = createKbClient('', fixtureFetch)
const knownUris = new Set(fixture.byUri.keys())
const doc = fixture.byUri.get(V2)
if (!doc) throw new Error('fixture lacks v2')
const sections = doc.chunks.map((c) => ({ chunk_id: c.chunk_id, ord: c.ord, breadcrumb: c.breadcrumb, anchor: c.anchor, body: c.body }))
const markdown = composeMarkdown(doc.meta, sections)
const lint = (text: string) => lintMarkdown(text, { selfUri: V2, knownUris })
const rules = (text: string) => lint(text).map((d) => d.rule)

describe('composeMarkdown', () => {
  it('round-trips through the contract chunker', () => {
    const body = splitFrontmatter(markdown).body
    expect(chunkSections(body).map((c) => [c.breadcrumb, c.body])).toEqual(sections.map((s) => [s.breadcrumb, s.body]))
  })
})

describe('lintMarkdown', () => {
  it('passes a document the server stored', () => {
    expect(lint(markdown)).toEqual([])
  })

  it('validates frontmatter against KbDocumentMeta and points at the key', () => {
    const bad = markdown.replace('lifecycle: active', 'lifecycle: zombie')
    const d = lint(bad).find((x) => x.rule === 'frontmatter-schema')
    expect(d?.message).toMatch(/^lifecycle:/)
    expect(bad.slice(d?.from, d?.to)).toContain('lifecycle')
  })

  it('enforces the cross-field supersession rule', () => {
    expect(rules(markdown.replace('lifecycle: active', 'lifecycle: superseded'))).toContain('frontmatter-schema')
  })

  it('reports missing frontmatter and broken YAML', () => {
    expect(rules('# Title\n')).toContain('frontmatter-missing')
    expect(rules('---\ntitle: [unclosed\n---\n')).toContain('frontmatter-yaml')
  })

  it('checks wikilinks: boundary, broken, unnormalized, malformed', () => {
    expect(rules(`${markdown}\n[[pod://personal-operator/evidence/notes/release-thoughts.md]]`)).toContain('pod-boundary')
    expect(rules(`${markdown}\n[[pod://client-alpha/law/policies/release-policy.md]]`)).toEqual([])
    expect(rules(`${markdown}\n[[pod://archway/law/nowhere.md]]`)).toContain('wikilink-broken')
    expect(rules(`${markdown}\n[[runbooks/deploy.md]]`)).toContain('wikilink-unnormalized')
    expect(rules(`${markdown}\n[[pod://Archway/law/x.md]]`)).toContain('wikilink-malformed')
  })

  it('flags raw secrets by kind without echoing the value', () => {
    const fake = ['gh', 'p_', 'A'.repeat(36)].join('')
    const d = lint(`${markdown}\ntoken ${fake}`).find((x) => x.rule === 'raw-secret')
    expect(d?.message).toContain('github_token')
    expect(d?.message).not.toContain(fake)
  })

  it('flags personal paths and zombie-active phrasing', () => {
    expect(rules(`${markdown}\nsee ${'/' + 'home'}/someone/notes`)).toContain('personal-path')
    expect(rules(`${markdown}\nThis page is superseded by the new one.`)).toContain('zombie-active')
  })
})

describe('lintMarkdown on a raw source file the engine accepts', () => {
  const raw = (front: string, body = '# Release Policy v2\n\nShip on Tuesdays.\n') =>
    `---\n${front}edges:\n  - kind: related\n    to: "[[pod://archway/law/runbooks/deploy-checklist.md]]"\n---\n\n${body}`
  const errors = (text: string) => lint(text).filter((d) => d.severity === 'error')

  it('fills scope, lifecycle, clearance and title the way the engine does', () => {
    expect(errors(raw('type: policy\nauthority: ops\n'))).toEqual([])
  })

  it('takes the title from the filename stem when the body has no H1', () => {
    expect(errors(raw('type: policy\nauthority: ops\n', 'Ship on Tuesdays.\n'))).toEqual([])
  })

  it('treats a key left empty in YAML as omitted', () => {
    expect(errors(raw('type: policy\nauthority: ops\nscope:\nlifecycle:\nclearance:\ntitle:\n'))).toEqual([])
  })

  it('still requires type and authority', () => {
    expect(errors(raw('authority: ops\n')).map((d) => d.message)).toEqual([expect.stringMatching(/^type:/)])
    expect(errors(raw('type: policy\n')).map((d) => d.message)).toEqual([expect.stringMatching(/^authority:/)])
  })

  it('still rejects an invalid value', () => {
    expect(errors(raw('type: policy\nauthority: ops\nscope: invalid\n')).map((d) => d.message)).toEqual([expect.stringMatching(/^scope:/)])
    expect(errors(raw('type: policy\nauthority: ops\nlifecycle: zombie\n')).map((d) => d.message)).toEqual([expect.stringMatching(/^lifecycle:/)])
  })
})

describe('rename dry run', () => {
  it('validates the target URI', () => {
    expect(validateRenameTarget(V2, V2, knownUris)).toMatch(/same/)
    expect(validateRenameTarget(V2, 'pod://archway/law/Bad Path.md', knownUris)).toMatch(/lowercase/)
    expect(validateRenameTarget(V2, 'pod://client-alpha/law/x.md', knownUris)).toMatch(/one pod/)
    expect(validateRenameTarget(V2, V1, knownUris)).toMatch(/already exists/)
    expect(validateRenameTarget(V2, 'pod://archway/law/policies/release-policy.md', knownUris)).toBeNull()
  })

  it('previews every inbound wikilink with exact before and after lines, from contract reads only', async () => {
    const to = 'pod://archway/law/policies/release-policy.md'
    const plan = await planRename({ from: V2, to, knownUris, graph: await client.documentGraph(doc.meta.id), read: (id) => client.readDocument(id) })
    if (!plan.ok) throw new Error(plan.error)
    expect(plan.documents).toBe(5)
    expect(plan.links).toHaveLength(5)
    for (const link of plan.links) {
      expect(link.before).toContain(`[[${V2}`)
      expect(link.after).toBe(link.before.replace(V2, to))
    }
    expect(new Set(plan.edges.map((e) => e.kind))).toEqual(new Set(['governs', 'evidence', 'cites', 'related']))
    const proposal = renameProposal(plan, doc.meta.id, markdown)
    expect(proposal.rationale).toContain('5 wikilink(s) in 5 document(s)')
    expect((await client.createProposal(proposal)).status).toBe('open')
  })
})
