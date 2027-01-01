import { ZodError } from 'zod'
import { EditorState } from '@codemirror/state'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ChangedLines } from '../src/components/ChangedLines.tsx'
import { diffLines, unifiedHunks } from '../src/kb/diff.ts'
import { checkSelection } from '../src/components/MarkdownEditor.tsx'
import { scheduleSearch } from '../src/components/CommandPalette.tsx'
import { SendForReview } from '../src/screens/Editor.tsx'
import { ProposalDetail, ProposalList, ProposalsScreen, type Proposal } from '../src/screens/Proposals.tsx'
import { KbHttpError } from '../src/kb/client.ts'
import { useBases, useDocIndex, usePodScope, useProposals } from '../src/kb/context.tsx'
import { validity, visibility } from '../src/kb/document-facts.ts'
import { splitFrontmatter } from '../src/kb/markdown.ts'

const source = vi.hoisted(() => vi.fn<() => unknown>(() => ({ status: 'loading' })))

vi.mock('../src/kb/context.tsx', async (load) => ({
  ...(await load<typeof import('../src/kb/context.tsx')>()),
  usePods: () => ({ status: "loading" }),
  useKb: () => ({}),
  useKbActions: () => ({}),
  useDocIndex: vi.fn(() => ({ version: 1, status: 'error', error: new Error('Unavailable'), reload: vi.fn() })),
  useBases: vi.fn(() => ({ status: 'loading' })),
  useProposals: vi.fn(),
  usePodScope: vi.fn(),
  useAsync: source,
}))

describe('review safeguards', () => {
  it('shows known lint errors beside the decision without changing approval availability', () => {
    const proposal = {
      status: 'open', target_document_id: 'document', proposed_markdown: 'Replacement', proposed_by: 'reviewer',
      created_at: '2026-12-20T09:00:00Z', rationale: 'Update text', evidence_refs: [],
    } as unknown as Proposal
    const render = (lintErrors: number | null) => {
      source.mockReturnValueOnce({ status: 'ready', data: { origin: 'raw', markdown: 'Original' } })
      return renderToStaticMarkup(createElement(ProposalDetail, { proposal, lintErrors, knownUris: new Set<string>(), onDecided: () => {} }))
    }
    const html = render(1)
    const warning = html.indexOf('1 lint error<')
    expect(warning).toBeGreaterThan(html.indexOf('data-testid="decision-panel"'))
    expect(warning).toBeLessThan(html.indexOf('data-testid="accept"'))
    const approve = (markup: string) => markup.match(/<button[^>]*data-testid="accept"[^>]*>/)?.[0]
    expect(approve(html)).toMatch(/^<button(?!.* disabled=)/)
    expect(render(2)).toContain('2 lint errors')
    const clean = render(0)
    expect(clean).not.toMatch(/lint error|Lint not checked/)
    expect(approve(clean)).toMatch(/^<button(?!.*aria-describedby)/)
    const unchecked = render(null)
    expect(unchecked).not.toContain('lint error')
    for (const [markup, notice] of [[html, '1 lint error'], [unchecked, 'Lint not checked']] as const) {
      const id = approve(markup)?.match(/aria-describedby="([^"]+)"/)?.[1]
      expect(id).toBeTruthy()
      const message = markup.match(/<p [^>]*role="status"[^>]*>[^<]+<\/p>/g)?.find(p => p.includes('id="' + id + '"'))
      expect(message).toContain('>' + notice + '</p>')
    }
  })

  const openProposal: Proposal = {
    id: '01980c05-db16-714d-8a21-992101f976b9', status: 'open', proposed_by: 'reviewer', title: 'Kiln schedule',
    created_at: '2026-12-20T09:00:00Z', rationale: 'Record firing times.', target_document_id: null,
    proposed_markdown: 'Tuesday at noon.', evidence_refs: [], decline_code: null, decided_by: null, decided_at: null,
  }

  it('labels unchecked open proposals even while document lookups are pending', () => {
    const proposal = openProposal
    const row = (count?: number | null, status: Proposal['status'] = 'open') =>
      renderToStaticMarkup(createElement(ProposalList, {
        proposals: [{ ...proposal, status }], selectedId: null, uriOf: () => undefined, onSelect: () => {},
        lintErrors: count === undefined ? new Map() : new Map([[proposal.id, count]]),
      }))
    expect(row(null)).toContain('Lint not checked')
    expect(row(1)).toContain('1 lint error')
    expect(row(2)).toContain('2 lint errors')
    expect(row()).toContain('Lint not checked')
    for (const other of [row(0), row(null, 'accepted'), row(undefined, 'declined'), row(null, 'withdrawn')]) {
      expect(other).not.toMatch(/lint error|Lint not checked/)
    }
  })

  it('keeps missing document checks visible and never counts an unavailable collection as empty', () => {
    vi.mocked(useProposals).mockReturnValue({
      status: 'ready', version: 1, reload: vi.fn(), refreshing: false, updatedAt: null,
      data: { proposals: [openProposal], nextCursor: null, pages: 1 },
    })
    vi.mocked(usePodScope).mockReturnValue({ podScope: null, setPodScope: vi.fn() })
    const all = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(all).toContain('Could not load the document list')
    expect(all).toContain('Try again')
    expect(all).toContain('Lint not checked')
    vi.mocked(usePodScope).mockReturnValue({ podScope: 'acme', setPodScope: vi.fn() })
    const scoped = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(scoped).toContain('which proposals belong to this collection')
    expect(scoped).toContain('Try again')
    expect(scoped).not.toMatch(/No requests waiting|No suggestions waiting|No open proposals|Kiln schedule/)
  })

  it('keeps pending collections distinct from All collections and waits to offer pagination', () => {
    const resource = { version: 1, reload: vi.fn(), refreshing: true, updatedAt: null }
    vi.mocked(useProposals).mockReturnValue({
      ...resource, status: 'ready', data: { proposals: [openProposal], nextCursor: 'more', pages: 1 },
    })
    vi.mocked(usePodScope).mockReturnValue({ podScope: 'acme', setPodScope: vi.fn() })
    vi.mocked(useDocIndex).mockReturnValueOnce({ ...resource, status: 'loading' })
    const waiting = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(waiting).toContain('Loading documents for this collection')
    expect(waiting).toContain('Loading collection')
    expect(waiting).not.toMatch(/proposals-load-more|Counts cover|No open proposals/)

    vi.mocked(useDocIndex).mockReturnValueOnce({
      ...resource, status: 'error', refreshing: false, error: new KbHttpError(403, 'denied', 'private server detail'),
    })
    const denied = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(denied).toContain('Ask an administrator for access')
    expect(denied).not.toMatch(/private server detail|proposals-load-more|Counts cover/)

    vi.mocked(usePodScope).mockReturnValue({ podScope: null, setPodScope: vi.fn() })
    vi.mocked(useDocIndex).mockReturnValueOnce({ ...resource, status: 'loading' })
    const all = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(all).toContain('Checking open proposals')
    expect(all).toContain('proposals-load-more')
    expect(all).toContain('Counts cover')
  })

  it('distinguishes a missing collection name from an unreadable document list without exposing errors', () => {
    const resource = { version: 1, reload: vi.fn(), refreshing: false, updatedAt: null }
    vi.mocked(useProposals).mockReturnValue({
      ...resource, status: 'ready', data: { proposals: [openProposal], nextCursor: null, pages: 1 },
    })
    vi.mocked(usePodScope).mockReturnValue({ podScope: 'acme', setPodScope: vi.fn() })
    vi.mocked(useBases).mockReturnValue({ ...resource, status: 'error', error: new Error('private collection name') })
    vi.mocked(useDocIndex).mockReturnValueOnce({ ...resource, status: 'error', error: new ZodError([]) })
    const result = renderToStaticMarkup(createElement(ProposalsScreen))
    expect(result).toContain('Collection name unavailable')
    expect(result).toContain('Try again to load collection names')
    expect(result).toContain('The server returned data Knowledge could not read.')
    expect(result).not.toMatch(/private collection name|Check your connection/)
    vi.mocked(useBases).mockReset()
  })

  it('allows decline while approval waits for the target', () => {
    const proposal = {
      status: 'open',
      target_document_id: 'missing',
      rationale: 'Review this change.',
      proposed_by: 'agent:review-bot',
      created_at: '2026-12-20T09:00:00Z',
      evidence_refs: [],
    } as unknown as Proposal
    const html = renderToStaticMarkup(createElement(ProposalDetail, { proposal, knownUris: new Set<string>(), onDecided: () => {} }))
    expect(html).toContain('Loading the current document')
    expect(html.indexOf('Approval is unavailable')).toBeGreaterThan(0)
    expect(html.indexOf('Approval is unavailable')).toBeLessThan(html.indexOf('data-testid="accept"'))
    expect(html).toContain('Side by side')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="accept"/)
    expect(html.match(/<button[^>]*data-testid="start-decline"[^>]*>/)?.[0]).toMatch(/^<button(?!.* disabled=)/)
    expect(html).toContain('Target · missing')
    expect(html).not.toContain('In the demo')
  })

  it.each([
    ['Rebuilt text', 'composed', 'Replacement'],
    ['Identical text', 'raw', 'Original'],
    ['Large change', 'raw', Array.from({ length: 4100 }, (_, i) => 'Updated clause ' + i).join('\n')],
  ])('shows comparison options and holds approval for %s', (label, origin, proposed_markdown) => {
    source.mockReturnValueOnce({ status: 'ready', data: { origin, markdown: 'Original' } })
    const proposal = {
      status: 'open', target_document_id: 'document', proposed_markdown, proposed_by: 'reviewer',
      created_at: '2026-12-20T09:00:00Z', rationale: 'Update text', evidence_refs: [],
    } as unknown as Proposal
    const html = renderToStaticMarkup(createElement(ProposalDetail, { proposal, knownUris: new Set<string>(), onDecided: () => {} }))
    expect(html).toContain(label)
    expect(html.indexOf('Side by side')).toBeGreaterThan(0)
    expect(html.indexOf('Side by side')).toBeLessThan(html.indexOf(label))
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="accept"/)
    expect(html.match(/<button[^>]*data-testid="start-decline"[^>]*>/)?.[0]).toMatch(/^<button(?!.* disabled=)/)
  })

  it('summarizes headings without hiding a blank-only edit', () => {
    const render = (text: string) => renderToStaticMarkup(createElement(ChangedLines, {
      plain: true, hunks: unifiedHunks(diffLines('# Policy', text)),
    }))
    expect(render('# Returns\n\n')).toContain('Returns')
    expect(render('# Returns\n\n')).not.toMatch(/# |blank line/)
    expect(render('# Policy\n\n')).toContain('Only blank lines changed.')
  })

  it('keeps Send off until checks catch up to an otherwise valid edit', () => {
    const edit = { errors: 0, changed: true, rationale: 'Fix heading', proposing: false }
    const render = (checking: boolean) => renderToStaticMarkup(createElement(SendForReview, { ...edit, checking, onSend: () => {} }))
    expect(render(true)).toContain(' disabled=""')
    expect(render(false)).not.toContain(' disabled=""')
  })

  it('waits for a pause and searches only for the final text', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn().mockResolvedValue({ hits: [] })
      const reply = vi.fn()
      const cancel = scheduleSearch({ search }, '{"query":"sh"}', reply)
      await vi.advanceTimersByTimeAsync(90)
      cancel()
      scheduleSearch({ search }, '{"query":"ship"}', reply)
      await vi.advanceTimersByTimeAsync(149)
      expect(search).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(search).toHaveBeenCalledTimes(1)
      expect(search.mock.calls[0]?.[0]).toEqual({ query: 'ship' })
      expect(reply).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['\r\n', '\n'])('selects the exact check after accented text, emoji and %j', (end) => {
    const text = '---\r\ntitle: café 📝' + end + '---\r\n漢字 ' + end + 'wrong link\r\nnext'
    const state = EditorState.create({ doc: text, extensions: [EditorState.lineSeparator.of('\r\n')] })
    const from = text.indexOf('wrong')
    const { anchor, head } = checkSelection(state, from, from + 10)
    expect(state.sliceDoc(anchor, head)).toBe('wrong link')
    expect(splitFrontmatter(text).frontmatterOffset).toBe(5)
    expect(state.sliceDoc()).toBe(text)
  })
})

it('keeps collection, scope and clearance together', () => {
  expect(visibility({ scope: 'team:billing', clearance: 'confidential' }, 'Policies')).toBe('One team with access to Policies, confidential')
  expect(visibility({ scope: 'personal:editor', clearance: 'restricted' }, 'Notes')).toBe('One person with access to Notes, restricted')
  expect(visibility({ scope: 'company', clearance: 'general' }, 'Policies')).toBe('Everyone with access to Policies')
  expect(visibility(undefined)).toBe('Scope unknown, collection unknown, clearance unknown')
})

it('uses inclusive start and exclusive end instants', () => {
  const from = '2027-01-12T00:00:00Z',
    until = '2027-02-12T00:00:00Z'
  expect(validity(from, until, Date.parse(from) - 1)).toMatchObject({ start: 'Starts', note: 'Search does not show it before that day.' })
  expect(validity(from, until, Date.parse(from))).toEqual({ start: 'In force since', note: null, end: 'Until' })
  expect(validity(from, until, Date.parse(until)).end).toBe('Ended')
})
