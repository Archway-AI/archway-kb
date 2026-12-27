import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import type { KbProposal } from '@archwayai/kb-contract'
import { generateFixture } from '../fixture/generate.ts'
import { createFixtureHandler } from '../fixture/server.ts'
import { createKbClient } from '../src/kb/client.ts'
import { BATCH_WINDOW_MS, batchAcceptable, bindTriageKeys, groupInbox, inboxLane, proposalLintErrors, proposedLocation } from '../src/kb/proposal-triage.ts'
import { readDrawerFields, writeDrawerFields } from '../src/kb/frontmatter-fields.ts'
import { openWikilink, wikilinkOptions } from '../src/kb/wikilink-complete.ts'
import { splitRows } from '../src/screens/Proposals.tsx'
import { diffLines } from '../src/kb/diff.ts'
import { useKb } from '../src/kb/context.tsx'
import { StudioRoot } from '../src/workspace/StudioRoot.tsx'
import { fetchFor } from './helpers.ts'

type Proposal = z.infer<typeof KbProposal>
const fx = generateFixture()
const client = () => createKbClient('', fetchFor(createFixtureHandler(fx, { operator: true })))
const P = (over: Partial<Proposal>): Proposal => ({
  id: '00000000-0000-7000-8000-000000000001',
  target_document_id: null,
  proposed_by: 'codex',
  title: null,
  proposed_markdown: '',
  rationale: '',
  evidence_refs: [],
  status: 'open',
  decline_code: null,
  decided_by: null,
  decided_at: null,
  created_at: '2026-12-23T14:00:00.000Z',
  ...over,
})

describe('proposal inbox', () => {
  it('splits open proposals into law-lane requests and evidence or new-page suggestions', async () => {
    const { proposals } = await client().listProposals()
    const open = proposals.filter((p) => p.status === 'open')
    const laneOf = (id: string) => fx.byId.get(id)?.meta.lane
    const lanes = open.map((p) => [p.title ?? fx.byId.get(p.target_document_id ?? '')?.uri, inboxLane(p, laneOf)])
    expect(lanes.filter(([, l]) => l === 'requests').map(([u]) => u)).toEqual(['pod://archway/law/policies/release-policy-v2.md'])
    expect(lanes.filter(([, l]) => l === 'suggestions')).toHaveLength(4)
    expect(inboxLane(P({ target_document_id: '00000000-0000-7000-8000-00000000ffff' }), () => undefined)).toBe('requests')
  })

  it('folds the fixture agent burst into one batch and leaves the rest single', async () => {
    const { proposals } = await client().listProposals()
    const items = groupInbox(proposals.filter((p) => p.status === 'open'))
    const batches = items.filter((i) => i.kind === 'batch')
    expect(batches).toHaveLength(1)
    expect(batches[0]).toMatchObject({ kind: 'batch', proposedBy: 'codex', startedAt: '2026-12-23T14:02:00.000Z' })
    expect(batches[0]?.kind === 'batch' && batches[0].proposals.map((p) => p.created_at.slice(11, 16))).toEqual(['14:09', '14:05', '14:02'])
    expect(items.filter((i) => i.kind === 'single')).toHaveLength(2)
  })

  it('needs two proposals from one proposer, each within ten minutes of the last', () => {
    const at = (min: number) => new Date(Date.parse('2026-12-23T14:00:00Z') + min * 60_000).toISOString()
    const ids = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
    const items = groupInbox([
      P({ id: ids(1), created_at: at(0) }),
      P({ id: ids(2), created_at: at(9) }),
      P({ id: ids(3), created_at: at(18) }),
      P({ id: ids(4), created_at: at(18 + BATCH_WINDOW_MS / 60_000 + 1) }),
      P({ id: ids(5), proposed_by: 'Dana Kim', created_at: at(5) }),
    ])
    expect(items.map((i) => (i.kind === 'batch' ? i.proposals.length : 1))).toEqual([1, 3, 1])
  })

  it('lints each proposal where it would live and gates Accept all clean on zero errors', async () => {
    const { proposals } = await client().listProposals()
    const uriOf = (id: string) => fx.byId.get(id)?.uri
    const knownUris = new Set(fx.byUri.keys())
    const codex = proposals.filter((p) => p.proposed_by === 'codex')
    const errorsOf = (p: Proposal) => proposalLintErrors(p, { uriOf, knownUris })
    expect(codex.map(errorsOf)).toEqual([0, 0, 0])
    expect(batchAcceptable(codex, errorsOf)).toBe(true)
    const broken = { ...(codex[0] as Proposal), proposed_markdown: 'no frontmatter' }
    expect(errorsOf(broken)).toBeGreaterThan(0)
    expect(batchAcceptable([...codex, broken], errorsOf)).toBe(false)
    expect(batchAcceptable(codex.map((p) => ({ ...p, status: 'accepted' as const })), errorsOf)).toBe(false)
    expect(proposedLocation(P({ rationale: 'Why.\n\nProposed location: pod://acme/law/new.md' }))).toBe('pod://acme/law/new.md')
    expect(errorsOf(P({ rationale: 'no location' }))).toBeNull()
  })

  it('pairs removed and added lines side by side', () => {
    const rows = splitRows(diffLines('a\nb\nc\nd', 'a\nx\ny\nd'))
    expect(rows.map((r) => [r.left?.text ?? null, r.right?.text ?? null])).toEqual([
      ['a', 'a'],
      ['b', 'x'],
      ['c', 'y'],
      ['d', 'd'],
    ])
  })
})

describe('wikilink completion', () => {
  const rows = [...fx.byUri.values()].map((d) => ({ uri: d.uri, document: d.meta }))
  const indexRows = rows as unknown as Parameters<typeof wikilinkOptions>[0]

  it('finds the open [[ before the cursor', () => {
    expect(openWikilink('See [[rel')).toEqual({ query: 'rel', offset: 4 })
    expect(openWikilink('See [[pod://a/law/x.md]] done')).toBeNull()
    expect(openWikilink('See [[x|Label')).toBeNull()
  })

  it('identifies a replaced link target before insertion', () => {
    const options = wikilinkOptions(indexRows, 'Release Policy v1', { selfUri: 'pod://archway/law/policies/release-policy-v2.md' })
    expect(options.find(o => o.title === 'Release Policy v1')).toMatchObject({ detail: 'Replaced' })
  })

  it('ranks by title, alias and URI and never offers a link the pod boundary forbids', () => {
    const selfUri = 'pod://client-alpha/law/policies/release-policy.md'
    const out = wikilinkOptions(indexRows, 'release policy', { selfUri })
    expect(out[0]?.title.toLowerCase().startsWith('release policy')).toBe(true)
    expect(out.every((o) => !o.uri.startsWith('pod://client-beta/'))).toBe(true)
    expect(out.some((o) => o.uri === selfUri)).toBe(false)
    expect(out[0]?.insert).toBe(`[[${out[0]?.uri}|${out[0]?.title}]]`)
    expect(wikilinkOptions(indexRows, '', { selfUri, limit: 5 }).every((o) => o.uri.startsWith('pod://client-alpha/'))).toBe(true)
  })
})

describe('frontmatter drawer', () => {
  it('edits the owner and questions as a name and a YAML list without touching the body', () => {
    const source = '---\nauthority: Operations\nanswers: [Where?, When?]\nextra: keep\n---\nBody\n'
    expect(readDrawerFields(source)).toMatchObject({ values: { authority: 'Operations', answers: 'Where?\nWhen?' } })
    const next = writeDrawerFields(source, { authority: 'Support', answers: 'Who?\nWhat?' })
    expect(next).toContain('answers:\n  - Who?\n  - What?')
    expect(next).toContain('authority: Support')
    expect(next).toContain('extra: keep\n---\nBody\n')
  })

  const text = '---\ntitle: Freeze\ntype: policy\nanswers: []\nedges:\n  - kind: cites\n    to: "[[pod://acme/law/x.md]]"\n---\n\n# Freeze\n\nBody.\n'

  it('reads the drawer keys and leaves others alone on write', () => {
    expect(readDrawerFields(text)).toMatchObject({ ok: true, values: { title: 'Freeze', type: 'policy', lifecycle: '' } })
    const next = writeDrawerFields(text, { lifecycle: 'active', type: '', scope: 'team:ops' })
    expect(next).toContain('lifecycle: active')
    expect(next).toContain('scope: team:ops')
    expect(next).not.toMatch(/^type:/m)
    expect(next).toContain('edges:\n  - kind: cites')
    expect(next.endsWith('\n# Freeze\n\nBody.\n')).toBe(true)
    expect(writeDrawerFields(text, readDrawerFields(text).ok ? (readDrawerFields(text) as { values: Record<string, string> }).values : {})).toBe(text)
  })

  it('adds frontmatter to a page without one and refuses broken YAML', () => {
    expect(writeDrawerFields('# X\n', { title: 'X' })).toBe('---\ntitle: X\n---\n\n# X\n')
    const bad = '---\ntitle: [oops\n---\n\n# X\n'
    expect(readDrawerFields(bad)).toEqual({ ok: false, reason: 'yaml', line: expect.any(Number), message: expect.stringMatching(/\S/) })
    expect(writeDrawerFields(bad, { title: 'Y' })).toBe(bad)
  })
})

describe('triage keys and the embedded shortcuts flag', () => {
  const TRIAGE_KEYS = ['j', 'k', 'a', 'd', 'e', 'o']
  const spies = () => {
    const state = { selected: 'p1' }
    const navigate = vi.fn()
    const actions = {
      move: vi.fn((step: 1 | -1) => ((state.selected = step === 1 ? 'p2' : 'p0'), true)),
      focusAccept: vi.fn(() => true),
      focusDecline: vi.fn(() => true),
      open: vi.fn((where: 'edit' | 'doc') => (navigate(`/${where}/acme/law/x.md`), true)),
    }
    return { state, navigate, actions }
  }
  const press = (target: EventTarget, key: string) => {
    const e = Object.assign(new Event('keydown', { cancelable: true }), { key, metaKey: false, ctrlKey: false, altKey: false })
    target.dispatchEvent(e)
    return e.defaultPrevented
  }

  it('registers nothing when shortcuts are off: no navigate, no state change, no key stolen', () => {
    const target = new EventTarget()
    const add = vi.spyOn(target, 'addEventListener')
    const { state, navigate, actions } = spies()
    const off = bindTriageKeys(target, false, actions)
    expect(add).not.toHaveBeenCalled()
    for (const key of TRIAGE_KEYS) expect(press(target, key)).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
    for (const fn of Object.values(actions)) expect(fn).not.toHaveBeenCalled()
    expect(state.selected).toBe('p1')
    off()
  })

  it('handles every triage key when shortcuts are on, and unbinds cleanly', () => {
    const target = new EventTarget()
    const { state, navigate, actions } = spies()
    const off = bindTriageKeys(target, true, actions)
    for (const key of TRIAGE_KEYS) expect(press(target, key)).toBe(true)
    expect(actions.move).toHaveBeenCalledTimes(2)
    expect(state.selected).toBe('p0')
    expect(navigate.mock.calls).toEqual([['/edit/acme/law/x.md'], ['/doc/acme/law/x.md']])
    off()
    navigate.mockClear()
    press(target, 'e')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('carries the flag through StudioRoot: on standalone, off when the embedding host says so', () => {
    const Probe = () => createElement('i', { 'data-shortcuts': String(useKb().shortcuts) })
    const read = (shortcuts?: boolean) => renderToStaticMarkup(createElement(StudioRoot, { location: { pathname: '/proposals' }, navigate: () => {}, shortcuts, children: createElement(Probe) }))
    expect(read()).toContain('data-shortcuts="true"')
    expect(read(false)).toContain('data-shortcuts="false"')
  })
})
