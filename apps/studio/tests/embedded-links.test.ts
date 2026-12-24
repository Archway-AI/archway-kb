import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DocBody } from '../src/components/DocBody.tsx'
import { EdgesRail } from '../src/components/EdgesRail.tsx'
import { createKbClient } from '../src/kb/client.ts'
import { KbProvider } from '../src/kb/context.tsx'
import { HostNavigation } from '../src/kb/navigation.tsx'
import { DocBreadcrumb } from '../src/screens/DocView.tsx'
import { Scores } from '../src/screens/Retrieval.tsx'
import { V2, fixture, fixtureFetch } from './helpers.ts'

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
  const wrap = (child: ReactNode) => createElement(HostNavigation, { pathname: '/doc/x', linkBase: BASE, navigate, children: createElement(KbProvider, { linkBase: BASE, live: false, children: child }) })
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
    const sections = [{ chunk_id: '019b4a2e-0000-7000-8000-000000000001', ord: 0, breadcrumb: 'Doc > Links', anchor: 'links', body: `See [[${target}|Deploy checklist]] and [[pod://archway/law/missing.md]].` }]
    const out = embedded(createElement(DocBody, { sections, title: 'Doc', tldr: '', knownUris: new Set([target]) }))
    expectSinglePrefixed(out, 1)
    expect(out.html).toContain(`<a href="${BASE}/doc/archway/law/runbooks/deploy-checklist.md">Deploy checklist</a>`)
    expect(out.html).toContain('ks-broken-link')
  })

  it('Retrieval: winning section and every hit row', async () => {
    const current = await client.debugSearch({ query: 'release policy', limit: 20 })
    expect(current.hits.length).toBeGreaterThan(0)
    const out = embedded(createElement(Scores, { current, baseline: null, query: 'release policy', lensLabel: 'Default', focus: null, focusMiss: null }))
    const internal = expectSinglePrefixed(out, current.hits.length + 1)
    const top = current.hits[0]
    expect(internal[0]?.href).toBe(`${BASE}/doc/${top?.uri.slice('pod://'.length)}#${top?.anchor}`)
  })

  it('DocView: the pod breadcrumb', () => {
    const out = embedded(createElement(DocBreadcrumb, { items: [{ label: 'Archway', href: '/library?pod=archway' }, { label: 'law' }, { label: 'Release policy' }] }))
    const [crumb] = expectSinglePrefixed(out, 1)
    expect(crumb?.href).toBe(`${BASE}/library?pod=archway`)
    expect(out.html).toContain('aria-current="page"')
  })
})
