import { describe, expect, it } from 'vitest'
import { generateFixture } from '../fixture/generate.ts'
import { PROPOSAL_PAGE_SIZE, createFixtureHandler, type FixtureEvent } from '../fixture/server.ts'
import { createKbClient } from '../src/kb/client.ts'
import { loadNextProposalPage, loadProposalPages, mergeProposals, openCount } from '../src/kb/proposal-pages.ts'
import { createResourceStore } from '../src/kb/resources.ts'
import { newDocUri, proposedAddress, seedNewDocument, slugify } from '../src/screens/NewDocument.tsx'
import { lintMarkdown } from '../src/kb/lint.ts'
import { fetchFor } from './helpers.ts'

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('resource store', () => {
  it('fetches once per version, keeps data while refetching and refetches only wanted keys', async () => {
    const calls = { a: 0, b: 0 }
    const store = createResourceStore<{ a: number; b: number }>({ a: async () => ++calls.a, b: async () => ++calls.b })
    let notified = 0
    store.subscribe(() => notified++)
    store.ensure('a')
    store.ensure('a')
    await tick()
    expect(calls.a).toBe(1)
    expect(store.get('a').data).toBe(1)
    store.invalidate(['a', 'b'])
    expect(store.get('a').data).toBe(1)
    await tick()
    expect(calls).toEqual({ a: 2, b: 0 })
    expect(store.get('a').data).toBe(2)
    expect(notified).toBeGreaterThan(0)
  })
})

describe('fixture live API', () => {
  it('emits proposal on file and decide, and reindexed on index and accept', async () => {
    const events: FixtureEvent[] = []
    const fx = generateFixture()
    const client = createKbClient('', fetchFor(createFixtureHandler(fx, { onEvent: (e) => events.push(e) })))
    const target = fx.docs.find((d) => d.meta.title === 'Deploy Checklist')
    if (!target) throw new Error('fixture lost its showcase doc')
    const markdown = target.source.replace(/\n## /, '\n## Applied by test\n\nNew line from the proposal.\n\n## ')
    const filed = await client.createProposal({ target: target.meta.id, proposed_markdown: markdown, rationale: 'test' })
    expect(events).toEqual(['proposal'])
    await client.decideProposal(filed.proposal_id, { decision: 'accept' })
    expect(events).toEqual(['proposal', 'proposal', 'reindexed'])
    const read = await client.readDocument(target.meta.id)
    expect(read.sections.some((s) => s.body.includes('New line from the proposal.'))).toBe(true)
    await client.triggerIndex(false)
    expect(events.at(-1)).toBe('reindexed')
  })

  it('files a new document with no target', async () => {
    const fx = generateFixture()
    const client = createKbClient('', fetchFor(createFixtureHandler(fx)))
    const out = await client.createProposal({ title: 'Holiday freeze', proposed_markdown: '# Holiday freeze\n', rationale: 'Needed' })
    const { proposals } = await client.listProposals()
    expect(proposals.find((p) => p.id === out.proposal_id)?.target_document_id).toBeNull()
  })

  it('pages proposals with next_cursor', async () => {
    const fx = generateFixture()
    const client = createKbClient('', fetchFor(createFixtureHandler(fx)))
    for (let i = 0; i < PROPOSAL_PAGE_SIZE + 3; i++) await client.createProposal({ title: `Page test ${i}`, proposed_markdown: '# x\n', rationale: 'r' })
    const first = await loadProposalPages(client)
    expect(first.proposals).toHaveLength(PROPOSAL_PAGE_SIZE)
    expect(first.nextCursor).not.toBeNull()
    const all = await loadNextProposalPage(client, first)
    expect(all.nextCursor).toBeNull()
    expect(all.proposals.length).toBeGreaterThan(PROPOSAL_PAGE_SIZE)
    expect(new Set(all.proposals.map((p) => p.id)).size).toBe(all.proposals.length)
    expect(openCount(all)).toBe(all.proposals.filter((p) => p.status === 'open').length)
    expect(openCount(undefined)).toBeNull()
    expect(mergeProposals(all.proposals, all.proposals)).toHaveLength(all.proposals.length)
    // A refresh after Load more keeps both pages.
    expect((await loadProposalPages(client, 2)).proposals).toHaveLength(all.proposals.length)
  })
})

describe('new document helpers', () => {
  it('slugs a title and builds a pod:// URI', () => {
    expect(slugify('Holiday Freeze Window!')).toBe('holiday-freeze-window')
    expect(newDocUri({ pod: 'acme', lane: 'law', folder: 'Policies/Release', title: 'Holiday Freeze' })).toBe('pod://acme/law/policies/release/holiday-freeze.md')
    expect(newDocUri({ pod: 'acme', lane: 'evidence', folder: '', title: 'Notes' })).toBe('pod://acme/evidence/notes.md')
    expect(newDocUri({ pod: 'acme', lane: 'law', folder: '', title: '!!!' })).toBeNull()
  })

  it('shows a collection and readable folder names without changing the address', () => {
    expect(proposedAddress('pod://acme/law/shipping/northern-europe/norway-shipping.md', 'Goods', 'Norway shipping'))
      .toBe('Goods / Rules / Shipping / Northern europe / Norway shipping')
    expect(proposedAddress('pod://acme/evidence/notes.md', 'Goods', 'Notes')).toBe('Goods / Evidence / Notes')
  })

  it('seeds frontmatter that lints without errors', () => {
    const text = seedNewDocument({ title: 'Holiday freeze', type: 'policy', lane: 'law', authority: 'ops-council', validFrom: '2026-12-24T00:00:00Z' })
    expect(text).toMatch(/^---\n/)
    expect(text).toContain('lifecycle: draft')
    const errors = lintMarkdown(text, { selfUri: 'pod://acme/law/policies/holiday-freeze.md', knownUris: new Set() }).filter((d) => d.severity === 'error')
    expect(errors).toEqual([])
  })
})
