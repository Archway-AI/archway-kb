import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { generateFixture } from '../fixture/generate.ts'
import { createFixtureHandler } from '../fixture/server.ts'
import { createKbClient } from '../src/kb/client.ts'
import { diffLines, diffStats, unifiedHunks } from '../src/kb/diff.ts'
import {
  DecisionPanel,
  DiffView,
  NewDocumentView,
  ProposalList,
  buildDecision,
  countByStatus,
  filterByStatus,
  proposalHeading,
  submitDecision,
  type Proposal,
} from '../src/screens/Proposals.tsx'
import { V2, fetchFor } from './helpers.ts'

const fx = generateFixture()
const fresh = (operator = true) => {
  const calls: Array<{ path: string; body: unknown }> = []
  const inner = fetchFor(createFixtureHandler(fx, { operator }))
  const recording: typeof fetch = async (input, init) => {
    if (init?.method === 'POST') calls.push({ path: new URL(String(input), 'http://x').pathname, body: JSON.parse(String(init.body)) })
    return inner(input, init)
  }
  return { client: createKbClient('', recording), calls }
}
// Radix mounts the options in a portal only after opening. Inspect the choices passed to it.
vi.mock('@archwayai/ui/ui', async (load) => ({
  ...(await load<typeof import('@archwayai/ui/ui')>()),
  DialogContent: ({ children }: { children: React.ReactNode }) => children,
  DialogTitle: 'h2',
  DialogDescription: 'p',
  SelectField: ({ options }: import('@archwayai/ui/ui').SelectFieldProps) =>
    createElement(
      'select',
      {},
      options.map((o) => createElement('option', { value: o.value, key: o.value }, o.label))
    ),
}))
const uriOf = (id: string) => fx.byId.get(id)?.uri
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)

describe('proposal list', () => {
  it('counts every status tab and filters by status', async () => {
    const { proposals } = await fresh().client.listProposals()
    expect(countByStatus(proposals)).toEqual({ open: 5, accepted: 1, declined: 1, withdrawn: 1, all: 2 })
    expect(filterByStatus(proposals, 'open').every((p) => p.status === 'open')).toBe(true)
    expect(filterByStatus(proposals, 'withdrawn')).toHaveLength(1)
    expect(filterByStatus(proposals, 'all')).toEqual(proposals.filter(p => p.status === 'accepted' || p.status === 'declined'))
  })

  it('renders title or target URI, author, time, status and decline code', async () => {
    const { proposals } = await fresh().client.listProposals()
    const out = html(createElement(ProposalList, { proposals, selectedId: proposals[0]?.id ?? null, uriOf, onSelect: () => {} }))
    expect(out.match(/data-testid="proposal-item"/g)).toHaveLength(8)
    expect(out).toContain(V2)
    expect(out).toContain('Globex campaign freeze window')
    expect(out).toContain('Support bot')
    expect(out).not.toContain('agent:support-bot')
    const filed = '2026-12-20T09:00:00.000Z'
    expect(out).toContain('dateTime="' + filed + '"')
    expect(out).toContain(new Date(filed).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))
    expect(out).not.toContain(' UTC')
    expect(out).toContain('Bad or stale data')
    expect(out).toContain('aria-current="true"')
    expect(proposalHeading({ ...(proposals[0] as Proposal), title: null, target_document_id: null }, uriOf)).toBe('Untitled new document')
  })
})

describe('proposal diff', () => {
  it('shows a unified diff of the current source against the proposal', async () => {
    const { client } = fresh()
    const p = (await client.listProposals()).proposals.find((x) => x.status === 'open' && x.target_document_id) as Proposal
    const raw = await client.readDocRaw(p.target_document_id as string)
    const lines = diffLines(raw.markdown, p.proposed_markdown)
    const { added, removed } = diffStats(lines)
    expect([added, removed]).toEqual([1, 1])
    const out = html(createElement(DiffView, { hunks: unifiedHunks(lines), added, removed }))
    expect(out).toContain('Friday deploys need an on-call sign-off')
    expect(out).toMatch(/data-op="add"/)
    expect(out).toMatch(/data-op="del"/)
    expect(out).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/)
  })

  it('shows an untargeted proposal as a new document', () => {
    const out = html(createElement(NewDocumentView, { markdown: '# New\n\nBody\n' }))
    expect(out).toContain('New document')
    expect(out.match(/data-op="add"/g)).toHaveLength(3)
  })

  it('locks approval on a read-only collection and keeps decline available', () => {
    const out = html(createElement(DecisionPanel, { busy: false, ready: true, readOnly: true, onDecide: () => {} }))
    expect(out).toContain('This collection is read only')
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*data-testid="accept"/)
    expect(out.match(/<button[^>]*data-testid="start-decline"[^>]*>/)?.[0]).not.toContain(' disabled=')
  })

  it('renders approval and the decline dialog opener', () => {
    const out = html(createElement(DecisionPanel, { busy: false, onDecide: () => {} }))
    expect(out.match(/<option value="\w+"/g)).toEqual([
      '<option value="missing_business_rule"', '<option value="wrong_judgment"', '<option value="wrong_tone_or_creative"',
      '<option value="bad_or_stale_data"', '<option value="timing_only"',
    ])
    expect(out).toContain('data-testid="start-decline"')
    expect(out).toContain('data-testid="accept"')
    expect(out).toContain('Approve change')
    expect(html(createElement(DecisionPanel, { busy: false, newDocument: true, onDecide: () => {} }))).toContain('Approve new document')
  })
})

describe('deciding a proposal', () => {
  it('builds accept and decline bodies, leaving out an empty note', () => {
    expect(buildDecision('accept', '', '  ')).toEqual({ ok: true, decision: { decision: 'accept' } })
    expect(buildDecision('decline', 'timing_only', ' later ')).toEqual({
      ok: true,
      decision: { decision: 'decline', decline_code: 'timing_only', note: 'later' },
    })
    expect(buildDecision('decline', '', '')).toMatchObject({ ok: false })
  })

  it('accepts an open proposal and returns the decided proposal', async () => {
    const { client, calls } = fresh()
    const p = (await client.listProposals()).proposals.find((x) => x.status === 'open' && x.target_document_id) as Proposal
    const out = await submitDecision(client, p.id, { decision: 'accept', note: 'ok' })
    expect(out).toMatchObject({ ok: true, proposal: { id: p.id, status: 'accepted', decline_code: null, decided_by: 'operator' } })
    expect(calls).toEqual([{ path: `/v1/kb/proposals/${p.id}/decision`, body: { decision: 'accept', note: 'ok' } }])
    expect((await client.listProposals()).proposals.find((x) => x.id === p.id)?.status).toBe('accepted')
  })

  it('sends the decline code and refuses a second decision with 409', async () => {
    const { client, calls } = fresh()
    const p = (await client.listProposals()).proposals.find((x) => x.status === 'open') as Proposal
    const body = buildDecision('decline', 'missing_business_rule', '')
    if (!body.ok) throw new Error(body.message)
    const out = await submitDecision(client, p.id, body.decision)
    expect(out).toMatchObject({ ok: true, proposal: { status: 'declined', decline_code: 'missing_business_rule' } })
    expect(calls[0]?.body).toEqual({ decision: 'decline', decline_code: 'missing_business_rule' })
    const again = await submitDecision(client, p.id, { decision: 'accept' })
    expect(again).toEqual({ ok: false, message: 'Already decided: Proposal is already declined.' })
  })

  it('explains a 403 for a principal without can_decide', async () => {
    const { client } = fresh(false)
    const p = (await client.listProposals()).proposals.find((x) => x.status === 'open') as Proposal
    const out = await submitDecision(client, p.id, { decision: 'accept' })
    expect(out.ok).toBe(false)
    expect(!out.ok && out.message).toMatch(/^You can't decide this proposal: .*can_decide/)
  })

  it('refuses to accept a proposal that writes to a read-only pod', async () => {
    const { client } = fresh()
    const p = (await client.listProposals()).proposals.find((x) => x.evidence_refs.some((u) => u.startsWith('pod://globex/'))) as Proposal
    const out = await submitDecision(client, p.id, { decision: 'accept' })
    expect(out).toEqual({ ok: false, message: "You can't decide this proposal: The proposal writes to a read-only pod." })
  })
})
