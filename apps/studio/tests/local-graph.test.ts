import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { EdgesRail } from '../src/components/EdgesRail.tsx'
import { localNeighbourhood } from '../src/components/LocalGraphCard.tsx'
import { createKbClient } from '../src/kb/client.ts'
import { HostNavigation } from '../src/kb/navigation.tsx'
import { V2, fixture, fixtureFetch } from './helpers.ts'

const client = createKbClient('', fixtureFetch)
const id = fixture.byUri.get(V2)?.meta.id ?? ''

describe('LocalGraphCard in the Reader rail', () => {
  it('puts backlinks on the left and outbound targets on the right', async () => {
    const graph = await client.documentGraph(id, 1)
    const { inbound, outbound } = localNeighbourhood(graph, V2)
    expect(inbound.map((i) => i.uri)).toContain('pod://archway/law/runbooks/deploy-checklist.md')
    expect(outbound.map((o) => o.uri)).toContain('pod://client-alpha/law/policies/release-policy.md')
  })

  it('renders inside EdgesRail from the edges the rail already has', async () => {
    const graph = await client.documentGraph(id, 1)
    const { inbound, outbound } = localNeighbourhood(graph, V2)
    const html = renderToStaticMarkup(createElement(HostNavigation, { pathname: '/', linkBase: '/base', navigate: () => {}, children: createElement(EdgesRail, { graph, uri: V2 }) }))
    expect(html).toContain('data-testid="local-graph"')
    expect(html).toContain('Links here')
    expect(html).toContain('Based on')
    expect(html).not.toContain('…</text>')
    expect(html.match(/data-side="in"/g)).toHaveLength(Math.min(6, inbound.length))
    expect(html.match(/data-side="out"/g)).toHaveLength(Math.min(6, outbound.length))
    expect(html).toContain('href="/base/doc/archway/law/runbooks/deploy-checklist.md"')
    expect(html).toContain(`href="/base/graph?focus=${encodeURIComponent(V2)}"`)
    expect(html).toContain('Open Map')
    expect(html).toContain('data-testid="backlink"')
    expect(html).toContain("Show 2 more")
  })
})
