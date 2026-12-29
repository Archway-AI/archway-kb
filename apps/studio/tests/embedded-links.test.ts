import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DocBody } from '../src/components/DocBody.tsx'
import { EdgesRail } from '../src/components/EdgesRail.tsx'
import { createKbClient } from '../src/kb/client.ts'
import { KbProvider } from '../src/kb/context.tsx'
import { HostNavigation } from '../src/kb/navigation.tsx'
import { DocBreadcrumb } from '../src/screens/DocView.tsx'
import { GraphSvg } from '../src/components/GraphSvg.tsx'
import { OpenInGraph } from '../src/components/OpenInGraph.tsx'
import { neighbourhoodView, type GNode, type ViewNode } from '../src/kb/graph-views.ts'
import { Day0Cta } from '../src/screens/Home.tsx'
import { PreviewPopover } from '../src/screens/Library.tsx'
import { PodCard } from '../src/screens/Pods.tsx'
import { PodsSetupScreen } from '../src/screens/PodsSetup.tsx'
import { Scores } from '../src/screens/Retrieval.tsx'
import { ReplayPanel, TelemetryBlocks } from '../src/screens/RetrievalTelemetry.tsx'
import type { KbPodRow } from '../src/kb/gaps.ts'
import { V2, fixture, fixtureFetch } from './helpers.ts'

// Render the panel slots inline for the server-side link probe. The real dialog is portaled in the browser.
vi.mock('@archwayai/ui/ui', async (load) => ({
  ...(await load<typeof import('@archwayai/ui/ui')>()),
  SidePanel: ({ footer, children }: { footer: ReactNode; children: ReactNode }) => createElement('section', {}, footer, children),
}))

// Console mounts Studio under a path and owns routing: every link must carry the base exactly once,
// and every plain click must reach the host's navigate with that same single-prefixed path.
const BASE = '/apps/knowledge'
const client = createKbClient('', fixtureFetch)
const id = fixture.byUri.get(V2)?.meta.id ?? ''

type AnchorProps = { href?: string; onClick?: (e: unknown) => void; [k: string]: unknown }

/**
 * Expands `node` inside the current render (function components are called in place, so their
 * hooks read the providers around the probe) and collects the props of every `<a>`. No DOM needed.
 */
function anchors(node: ReactNode, out: AnchorProps[] = []): AnchorProps[] {
  if (Array.isArray(node)) {
    for (const n of node) anchors(n, out)
    return out
  }
  if (!isValidElement(node)) return out
  const el = node as ReactElement<{ children?: ReactNode } & AnchorProps>
  if (typeof el.type === 'function') return anchors((el.type as (props: unknown) => ReactNode)(el.props), out)
  if (el.type === 'a') out.push(el.props)
  return anchors(el.props.children, out)
}

/** Renders `ui` embedded under BASE with a spy navigate: the static HTML and the live anchors. */
function embedded(ui: ReactElement) {
  const navigate = vi.fn()
  let found: AnchorProps[] = []
  const Probe = () => {
    found = anchors(ui)
    return null
  }
  const wrap = (child: ReactNode) =>
    createElement(HostNavigation, { pathname: '/doc/x', linkBase: BASE, navigate, children: createElement(KbProvider, { linkBase: BASE, live: false, children: child }) })
  const html = renderToStaticMarkup(wrap(ui))
  renderToStaticMarkup(wrap(createElement(Probe)))
  return { html, anchors: found, navigate }
}

const click = () => {
  const e = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, preventDefault: () => (e.defaultPrevented = true) }
  return e
}

/** Every internal href is single-prefixed, and clicking each one calls navigate once with that href. */
function expectSinglePrefixed({ html, anchors: found, navigate }: ReturnType<typeof embedded>, min: number) {
  expect(html).not.toContain(`${BASE}${BASE}`)
  const internal = found.filter((a) => typeof a.href === 'string' && a.href.startsWith('/'))
  expect(internal.length).toBeGreaterThanOrEqual(min)
  for (const a of internal) {
    expect(a.href?.startsWith(`${BASE}/`)).toBe(true)
    expect(a.href).not.toContain(`${BASE}${BASE}`)
    expect(html).toContain(`href="${String(a.href).replace(/&/g, '&amp;')}"`)
    navigate.mockClear()
    const e = click()
    a.onClick?.(e)
    expect(e.defaultPrevented).toBe(true)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith(a.href, undefined)
  }
  return internal
}

describe('embedded links (linkBase + host navigate)', () => {
  it('Connections: backlinks, outbound edges, local graph nodes and View in Graph', async () => {
    const graph = await client.documentGraph(id, 1)
    const out = embedded(createElement(EdgesRail, { graph, uri: V2 }))
    const internal = expectSinglePrefixed(out, 4)
    const testIds = new Set(internal.map((a) => a['data-testid']))
    for (const t of ['backlink', 'outbound-edge', 'local-graph-node', 'view-in-graph']) expect(testIds).toContain(t)
    expect(out.html).toContain(`href="${BASE}/doc/archway/law/runbooks/deploy-checklist.md"`)
    expect(out.html).toContain(`href="${BASE}/graph?focus=${encodeURIComponent(V2)}"`)
  })

  it('leaves modified clicks (new tab) to the browser', async () => {
    const graph = await client.documentGraph(id, 1)
    const out = embedded(createElement(EdgesRail, { graph, uri: V2 }))
    const svgNode = out.anchors.find((a) => a['data-testid'] === 'local-graph-node')
    const backlink = out.anchors.find((a) => a['data-testid'] === 'backlink')
    for (const a of [svgNode, backlink]) {
      const e = { ...click(), metaKey: true }
      a?.onClick?.(e)
      expect(e.defaultPrevented).toBe(false)
    }
    expect(out.navigate).not.toHaveBeenCalled()
  })

  it('DocBody: resolved wikilinks', () => {
    const target = 'pod://archway/law/runbooks/deploy-checklist.md'
    const sections = [
      {
        chunk_id: '019b4a2e-0000-7000-8000-000000000001',
        ord: 0,
        breadcrumb: 'Doc > Links',
        anchor: 'links',
        body: `See [[${target}|Deploy checklist]] and [[pod://archway/law/missing.md]].`,
      },
    ]
    const out = embedded(createElement(DocBody, { sections, title: 'Doc', tldr: '', knownUris: new Set([target]) }))
    expectSinglePrefixed(out, 1)
    expect(out.html).toContain(`<a href="${BASE}/doc/archway/law/runbooks/deploy-checklist.md">Deploy checklist</a>`)
    expect(out.html).toContain('ks-broken-link')
  })

  it('Retrieval: winning section in the first of all linked hit rows', async () => {
    const current = await client.debugSearch({ query: 'release policy', limit: 20 })
    expect(current.hits.length).toBeGreaterThan(0)
    const out = embedded(createElement(Scores, { current, baseline: null, query: 'release policy', lensLabel: 'Default', focus: null, focusMiss: null }))
    const internal = expectSinglePrefixed(out, current.hits.length)
    const top = current.hits[0]
    expect(internal[0]?.href).toBe(`${BASE}/doc/${top?.uri.slice('pod://'.length)}#${top?.anchor}`)
  })

  it('Telemetry: New document, hot docs, deadwood, Open in Health and replay sections', async () => {
    const t = await client.retrievalTelemetry({ since: new Date(Date.now() - 7 * 86_400_000).toISOString() })
    const out = embedded(createElement(TelemetryBlocks, { t }))
    const internal = expectSinglePrefixed(out, t.zero_hit_queries.length + 2)
    const testIds = new Set(internal.map((a) => a['data-testid']))
    for (const tid of ['telemetry-new-doc', 'hot-doc', 'deadwood-health']) expect(testIds).toContain(tid)
    expect(out.html).toContain(`href="${BASE}/health?queue=orphans"`)
    expect(internal.find((a) => a['data-testid'] === 'telemetry-new-doc')?.href).toMatch(new RegExp(`^${BASE}/new\\?question=1`))

    const event = t.recent_events.find((e) => e.sections.length > 0)
    if (!event) throw new Error('fixture has no resolved event')
    const replay = expectSinglePrefixed(embedded(createElement(ReplayPanel, { event })), event.sections.length)
    expect(replay[0]?.href).toBe(`${BASE}/doc/${event.sections[0]?.uri.slice('pod://'.length)}#${event.sections[0]?.anchor}`)
  })

  it('DocView: the pod breadcrumb', () => {
    const out = embedded(createElement(DocBreadcrumb, { items: [{ label: 'Archway', href: '/library?pod=archway' }, { label: 'law' }, { label: 'Release policy' }] }))
    const [crumb] = expectSinglePrefixed(out, 1)
    expect(crumb?.href).toBe(`${BASE}/library?pod=archway`)
    expect(out.html).toContain('aria-current="page"')
  })

  it('Graph SVG: every document node is a real link with role, tab stop and name', () => {
    const nodes = fixture.docs.map((d) => ({
      uri: d.uri,
      title: d.meta.title,
      pod: d.uri.split('/')[2],
      doc_type: d.meta.type,
      lane: d.meta.lane,
      lifecycle: d.meta.lifecycle,
    })) as GNode[]
    const byUri = new Map(nodes.map((n) => [n.uri, n]))
    const model = neighbourhoodView({ focus: byUri.get(V2) as GNode, byUri, edges: fixture.edges })
    const hrefFor = (n: ViewNode) => (n.uri && n.kind === 'doc' ? `/graph?mode=neighbourhood&focus=${encodeURIComponent(n.uri)}` : null)
    const out = embedded(createElement(GraphSvg, { model, hrefFor }))
    const internal = expectSinglePrefixed(out, model.nodes.filter((n) => n.kind === 'doc').length)
    for (const a of internal) {
      expect(a.role).toBe('link')
      expect(a.tabIndex).toBe(0)
      expect(String(a['aria-label'])).not.toBe('')
    }
  })

  it('Health and Library: Open in Graph hands off the set with the pod kept', () => {
    const health = embedded(createElement(OpenInGraph, { set: { source: 'queue', queue: 'zombie-active' }, pod: 'archway', testId: 'open-in-graph' }))
    const [h] = expectSinglePrefixed(health, 1)
    expect(h?.href).toBe(`${BASE}/graph?mode=overview&set=queue%3Azombie-active&pod=archway`)
    const library = embedded(createElement(OpenInGraph, { set: { source: 'library', filters: { lane: 'law', type: 'policy' } }, pod: null, testId: 'library-open-in-graph' }))
    const [l] = expectSinglePrefixed(library, 1)
    expect(l?.href).toBe(`${BASE}/graph?mode=overview&set=library%3Alane%3Dlaw%26type%3Dpolicy`)
  })

  it('Pods: the pod card title opens its Library', async () => {
    const { pods } = await client.listPods()
    const pod = pods[0] as KbPodRow
    const [title, open] = expectSinglePrefixed(embedded(createElement(PodCard, { pod, canManage: false })), 2)
    expect(open?.href).toBe(title?.href)
    expect(title?.['data-testid']).toBe('pod-title')
    expect(title?.href).toBe(`${BASE}/library?pod=${encodeURIComponent(pod.slug)}`)
  })

  it('Home: the Day-0 CTA opens the setup guide', () => {
    const [cta] = expectSinglePrefixed(embedded(createElement(Day0Cta)), 1)
    expect(cta?.['data-testid']).toBe('day0-setup-link')
    expect(cta?.href).toBe(`${BASE}/pods/setup`)
  })

  it('Day-0 setup: back to Pods', () => {
    const internal = expectSinglePrefixed(embedded(createElement(PodsSetupScreen)), 1)
    expect(internal.map((a) => a.href)).toContain(`${BASE}/pods`)
  })

  it('Library preview: Open goes through the host', () => {
    const row = {
      uri: V2,
      document: fixture.byUri.get(V2)?.meta,
      size_bytes: 1,
      dated_headers: 0,
      supersession_phrases: 0,
      broken_links: 0,
      unnormalized_edges: 0,
      updated_at: '2026-12-20T09:00:00Z',
    }
    const props = {
      row,
      trigger: {} as HTMLElement,
      podLabel: 'Archway',
      degrees: { inbound: 4, outbound: 2 },
      href: '/doc/archway/law/policies/release-policy-v2.md',
      now: Date.parse('2026-12-24T00:00:00Z'),
      onClose: () => {},
    }
    const out = embedded(createElement(PreviewPopover, props as Parameters<typeof PreviewPopover>[0]))
    const [open] = expectSinglePrefixed(out, 1)
    expect(open?.['data-testid']).toBe('preview-open')
    expect(out.html).toContain('data-testid="library-preview-popover"')
    expect(out.html).toContain('data-testid="preview-inbound">4 documents<')
  })
})

import { ListTwin } from '../src/components/ListTwin.tsx'

it('shows collection and kind in Connections without exposing a hidden target', () => {
  const focus = { uri: V2, title: 'Release' }
  const model = neighbourhoodView({
    focus, byUri: new Map([[V2, focus]]), edges: [],
    ghosts: [{ src_uri: V2, dst_uri: 'pod://private/law/secret.md', kind: 'cites', reason: 'hidden' }],
  })
  const table = embedded(createElement(ListTwin, { model: model.listModel })).html
  expect(table).toContain('Collection')
  expect(table).toContain('Kind')
  for (const html of [table, embedded(createElement(GraphSvg, { model, hrefFor: () => null })).html]) {
    expect(html).toContain('One document you cannot see')
    expect(html).not.toContain('secret.md')
  }
})
