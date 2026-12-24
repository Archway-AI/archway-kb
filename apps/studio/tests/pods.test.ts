import { describe, expect, it } from 'vitest'
import { KbBasesResponse, checkPodLink, inferPodKind } from '@archwayai/kb-contract'
import { lintMarkdown } from '../src/kb/lint.ts'
import { podKindsOf, podLabel, podLabels } from '../src/kb/pods.ts'
import { createKbClient } from '../src/kb/client.ts'
import { fixtureFetch } from './helpers.ts'

const base = (over: Record<string, unknown>) => ({
  id: '019b4a2e-0000-7100-8000-000000000000',
  slug: 'globex',
  kind: 'primary',
  title: 'Globex',
  document_count: 3,
  ...over,
})

describe('neutral pods in Studio', () => {
  it('parses neutral and legacy slugs with hub-assigned kinds', () => {
    const { bases } = KbBasesResponse.parse({
      contract: 'archway.kb.v1',
      bases: [
        base({ description: 'Brand brain', group: 'Clients' }),
        base({ slug: 'northstar-cdp', kind: 'shared', title: 'Northstar CDP' }),
        base({ slug: 'acme', kind: 'personal', title: 'Acme' }),
        base({ slug: 'client-acme', kind: 'shared', title: 'Acme (legacy)' }),
        base({ slug: 'personal-sam', kind: 'personal', title: 'Sam' }),
      ],
    })
    expect(bases.map((b) => [b.slug, b.kind, b.description])).toEqual([
      ['globex', 'primary', 'Brand brain'],
      ['northstar-cdp', 'shared', ''],
      ['acme', 'personal', ''],
      ['client-acme', 'shared', ''],
      ['personal-sam', 'personal', ''],
    ])
  })

  it('rejects the retired kinds and malformed slugs', () => {
    for (const bad of [base({ kind: 'archway' }), base({ kind: 'client' }), base({ slug: 'Globex' }), base({ slug: 'client-' }), base({ extra: 1 })]) {
      expect(KbBasesResponse.safeParse({ contract: 'archway.kb.v1', bases: [bad] }).success, JSON.stringify(bad)).toBe(false)
    }
  })

  it('labels pods by group and title', () => {
    expect(podLabel({ title: 'Globex', group: 'Clients' })).toBe('Clients · Globex')
    expect(podLabel({ title: 'Archway', group: null })).toBe('Archway')
    expect(podLabel({ title: 'Archway' })).toBe('Archway')
  })

  it('labels the fixture pods the way the Bases facet shows them', async () => {
    const { bases } = await createKbClient('', fixtureFetch).listBases()
    expect([...podLabels(bases).values()]).toEqual(['Archway', 'Clients · Client Alpha', 'Clients · Client Beta', 'Personal (Operator)'])
    expect(bases.map((b) => b.kind)).toEqual(['primary', 'shared', 'shared', 'personal'])
  })

  it('checks editor links against the kinds the hub assigned', () => {
    const selfUri = 'pod://globex/law/brand.md'
    const knownUris = new Set(['pod://shopify-docs/law/checkout.md', 'pod://northstar-cdp/law/a.md'])
    const text = '---\ntitle: Brand\ntype: policy\nauthority: ops\n---\n# Brand\nSee [[pod://shopify-docs/law/checkout.md]] and [[pod://northstar-cdp/law/a.md]].\n'
    const boundary = (podKinds?: Record<string, 'primary' | 'shared' | 'personal'>) =>
      lintMarkdown(text, { selfUri, knownUris, ...(podKinds ? { podKinds } : {}) }).filter((d) => d.rule === 'pod-boundary').length
    expect(inferPodKind('globex')).toBe('shared')
    expect(boundary(), 'inferred: shared -> shared twice').toBe(2)
    const kinds = podKindsOf(KbBasesResponse.parse({ contract: 'archway.kb.v1', bases: [base({}), base({ slug: 'shopify-docs', kind: 'shared' })] }).bases)
    expect(boundary(kinds), 'northstar-cdp is not listed, so it infers shared; globex is primary').toBe(0)
    expect(boundary({ ...kinds, 'northstar-cdp': 'personal' })).toBe(1)
    expect(checkPodLink('pod://shopify-docs/law/a.md', selfUri, kinds)).toEqual({ ok: false, reason: 'link_not_allowed' })
  })
})
