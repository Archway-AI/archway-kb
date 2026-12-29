import { describe, expect, it } from 'vitest'
import { activeNavId, canonicalView, knowledgeNav, parseStudioPath, studioPath, type StudioView } from '../src/workspace/routes.ts'
import { withSearchParams } from '../src/kb/redirect.ts'

const split = (path: string) => {
  const [pathname = '/', search = ''] = path.split('?')
  return parseStudioPath(pathname, search)
}

describe('studio routes', () => {
  const views: StudioView[] = [
    { screen: 'home' },
    { screen: 'library' },
    { screen: 'doc', segments: ['acme', 'law', 'policies', 'refund window.md'] },
    { screen: 'graph' },
    { screen: 'graph', focus: 'pod://acme/law/policies/refunds.md' },
    { screen: 'proposals' },
    { screen: 'health' },
    { screen: 'retrieval' },
    { screen: 'pods' },
    { screen: 'setup' },
    { screen: 'new' },
    { screen: 'edit', segments: ['globex', 'evidence', 'notes', 'a#b.md'] },
  ]

  it.each(views)('round-trips $screen through studioPath and parseStudioPath', (view) => {
    expect(split(studioPath(view))).toEqual(view)
  })

  it('resolves the old names to their canonical screens', () => {
    expect(canonicalView({ screen: 'bases' })).toEqual({ screen: 'health' })
    expect(canonicalView({ screen: 'debug' })).toEqual({ screen: 'retrieval' })
    expect(canonicalView({ screen: 'reader' })).toEqual({ screen: 'home' })
    expect(canonicalView({ screen: 'reader', segments: ['acme', 'law', 'x.md'] })).toEqual({ screen: 'doc', segments: ['acme', 'law', 'x.md'] })
    expect(studioPath({ screen: 'bases' })).toBe('/health')
    expect(studioPath({ screen: 'debug' })).toBe('/retrieval')
    expect(split('/bases')).toEqual({ screen: 'health' })
    expect(split('/debug')).toEqual({ screen: 'retrieval' })
  })

  it('serves Day-0 setup at /pods/setup under the Pods nav item', () => {
    expect(studioPath({ screen: 'setup' })).toBe('/pods/setup')
    expect(split('/pods/setup')).toEqual({ screen: 'setup' })
    expect(activeNavId({ screen: 'setup' })).toBe('pods')
  })

  it('opens Home for unknown or empty paths', () => {
    expect(split('/nope')).toEqual({ screen: 'home' })
    expect(split('/doc')).toEqual({ screen: 'home' })
    expect(split('')).toEqual({ screen: 'home' })
  })

  it('keeps an old link’s query when it redirects', () => {
    expect(withSearchParams('/health', { queue: 'broken-links', pod: ['acme', 'globex'] })).toBe('/health?queue=broken-links&pod=acme&pod=globex')
    expect(withSearchParams('/retrieval', {})).toBe('/retrieval')
  })

  it('builds the host navigation with honest badges', () => {
    const groups = knowledgeNav({ openProposals: 3, docCount: null })
    const items = groups.flatMap((g) => g.items)
    expect(items.map((i) => i.id)).toEqual(['home', 'library', 'proposals', 'health', 'graph', 'retrieval', 'pods', 'setup'])
    expect(items.every((i) => i.href.startsWith('/'))).toBe(true)
    expect(items.find((i) => i.id === 'proposals')?.badge).toBe(3)
    expect(items.find((i) => i.id === 'library')?.badge).toBeUndefined()
    expect(knowledgeNav({ openProposals: 0, docCount: 12 }).flatMap((g) => g.items).find((i) => i.id === 'proposals')?.badge).toBe(0)
    expect(activeNavId({ screen: 'doc', segments: ['a', 'law', 'b.md'] })).toBe('library')
    expect(activeNavId({ screen: 'new' })).toBe('library')
  })
})
