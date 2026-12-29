import { EditorState } from '@codemirror/state'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ChangedLines } from '../src/components/ChangedLines.tsx'
import { diffLines, unifiedHunks } from '../src/kb/diff.ts'
import { checkSelection } from '../src/components/MarkdownEditor.tsx'
import { scheduleSearch } from '../src/components/CommandPalette.tsx'
import { SendForReview } from '../src/screens/Editor.tsx'
import { ProposalDetail, type Proposal } from '../src/screens/Proposals.tsx'
import { validity, visibility } from '../src/kb/document-facts.ts'
import { splitFrontmatter } from '../src/kb/markdown.ts'

const source = vi.hoisted(() => vi.fn<() => unknown>(() => ({ status: 'loading' })))

vi.mock('../src/kb/context.tsx', async (load) => ({
  ...(await load<typeof import('../src/kb/context.tsx')>()),
  usePods: () => ({ status: "loading" }),
  useKb: () => ({}),
  useKbActions: () => ({}),
  useDocIndex: () => ({ version: 1 }),
  useAsync: source,
}))

describe('review safeguards', () => {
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
