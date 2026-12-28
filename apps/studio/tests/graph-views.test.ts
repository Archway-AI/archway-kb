import { describe, expect, it } from 'vitest'
import { EDGE_KINDS } from '@archwayai/kb-contract'
import {
  NEIGHBOUR_CAP,
  PATH_MAX_LEN,
  boxesOverlap,
  countCollisions,
  findRoutes,
  fitText,
  formatSet,
  impactView,
  lineageChain,
  lineageView,
  neighbourhoodView,
  phoneGraph,
  nodeBox,
  overviewView,
  parseSet,
  pathView,
  placeCanvasLabels,
  tw,
  type GEdge,
  type GNode,
  type GraphViewModel,
  type LineageDoc,
} from '../src/kb/graph-views.ts'
import { fitTransform, seedLayout, degree, hubUris } from '../src/kb/graph.ts'
import type { EdgeKindValue, KbVaultGraphNode } from '../src/kb/gaps.ts'
import { fixture } from './helpers.ts'

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A synthetic vault the size of a large real one: 1,236 documents and 7,386 distinct edges. */
function synthetic(nodeCount = 1236, edgeCount = 7386) {
  const r = rng(7)
  const pods = ['archway', 'client-alpha', 'client-beta', 'personal-op']
  const types = ['policy', 'runbook', 'decision', 'spec', 'meeting', 'ticket', 'report', 'note']
  const words = ['Release', 'Deploy', 'Incident', 'Billing', 'Refund', 'Onboarding', 'Wide WWW MMM Header', 'Search', 'Ingest', 'Access']
  const nodes: KbVaultGraphNode[] = Array.from({ length: nodeCount }, (_, i) => ({
    id: `019b4a2e-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
    uri: `pod://${pods[i % pods.length]}/law/docs/doc-${i}.md`,
    pod: pods[i % pods.length] as string,
    title: `${words[i % words.length]} ${types[i % types.length]} with a fairly long descriptive title number ${i}`,
    lane: 'law',
    lifecycle: 'active',
    doc_type: types[(i * 7) % types.length] as string,
    inbound_count: 0,
    outbound_count: 0,
  }))
  const seen = new Set<string>()
  const edges: GEdge[] = []
  // A few hubs pull most links, like a real vault.
  while (edges.length < edgeCount) {
    const a = Math.floor(r() * nodeCount)
    const b = r() < 0.3 ? Math.floor(r() * 12) : Math.floor(r() * nodeCount)
    const kind = EDGE_KINDS[Math.floor(r() * EDGE_KINDS.length)] as EdgeKindValue
    const key = `${a}:${b}:${kind}`
    if (a === b || seen.has(key)) continue
    seen.add(key)
    edges.push({ src_uri: (nodes[a] as KbVaultGraphNode).uri, dst_uri: (nodes[b] as KbVaultGraphNode).uri, kind })
    ;(nodes[a] as KbVaultGraphNode).outbound_count++
    ;(nodes[b] as KbVaultGraphNode).inbound_count++
  }
  return { nodes, edges, byUri: new Map<string, GNode>(nodes.map((n) => [n.uri, n])) }
}

const big = synthetic()
const hub = [...big.nodes].sort((a, b) => degree(b) - degree(a))[0] as KbVaultGraphNode

const fx = {
  nodes: fixture.docs.map((d) => ({ uri: d.uri, title: d.meta.title, pod: d.uri.split('/')[2], doc_type: d.meta.type, lane: d.meta.lane, lifecycle: d.meta.lifecycle })) as GNode[],
  edges: fixture.edges,
}
const fxByUri = new Map(fx.nodes.map((n) => [n.uri, n]))
const V2 = 'pod://archway/law/policies/release-policy-v2.md'

const labelled = (m: GraphViewModel) => m.nodes.filter((n) => n.kind === 'doc' || n.kind === 'ghost')

function expectClean(m: GraphViewModel) {
  expect(m.boxes.length).toBe(m.nodes.filter((n) => n.label).length + m.captions.length)
  expect(countCollisions(m.boxes)).toBe(0)
  // Nothing spills outside the drawing.
  for (const b of m.boxes) {
    expect(b.x).toBeGreaterThanOrEqual(0)
    expect(b.x + b.w).toBeLessThanOrEqual(m.svgViewBox.w)
    expect(b.y).toBeGreaterThanOrEqual(0)
    expect(b.y + b.h).toBeLessThanOrEqual(m.svgViewBox.h)
  }
}

describe('text metrics', () => {
  it('shares one estimator between fitting and collision checks', () => {
    expect(tw('WWW', 12)).toBeGreaterThan(tw('iii', 12))
    expect(tw('abc', 12, true)).toBeCloseTo(3 * 0.62 * 12)
    const cut = fitText('A very long document title that will not fit', 120, 12)
    expect(cut.endsWith('…')).toBe(true)
    expect(tw(cut, 12)).toBeLessThanOrEqual(120)
    expect(fitText('Short', 120, 12)).toBe('Short')
  })

  it('treats touching boxes as clear and shared area as a collision', () => {
    const a = { id: 'a', x: 0, y: 0, w: 10, h: 10 }
    expect(boxesOverlap(a, { id: 'b', x: 10, y: 0, w: 5, h: 5 })).toBe(false)
    expect(boxesOverlap(a, { id: 'c', x: 9, y: 9, w: 5, h: 5 })).toBe(true)
    expect(countCollisions([a, { id: 'c', x: 9, y: 9, w: 5, h: 5 }, { id: 'd', x: 50, y: 50, w: 1, h: 1 }])).toBe(1)
  })
})

describe('neighbourhood', () => {
  it('lays out the fixture focus by verb lane with zero collisions', () => {
    const m = neighbourhoodView({ focus: fxByUri.get(V2) as GNode, byUri: fxByUri, edges: fx.edges })
    expectClean(m)
    expect(m.nodes[0]?.kind).toBe('focus')
    const verbs = m.captions.map((c) => c.text)
    expect(m.captions.length).toBe(m.edges.length)
    expect(m.nodes[0]?.subtitle).toMatch(/active/)
    expect(verbs).toContain('Governs this')
    expect(verbs).toContain('This links to it')
    expect(m.listModel.kind).toBe('neighbourhood')
  })

  it('caps a hub at 25 labelled neighbours and offers +N more, collision-free', () => {
    const m = neighbourhoodView({ focus: hub, byUri: big.byUri, edges: big.edges })
    expectClean(m)
    expect(labelled(m).length).toBe(NEIGHBOUR_CAP)
    expect(m.overflow.length).toBeGreaterThan(0)
    expect(m.nodes.some((n) => n.kind === 'more' && n.expand)).toBe(true)
    // At most four verb lanes per side.
    for (const side of ['in', 'out']) expect(new Set(m.captions.filter((c) => c.key.startsWith('cap:' + side + ':')).map(c => c.text)).size).toBeLessThanOrEqual(4)
    // The List twin keeps every neighbour.
    const listed = m.listModel.kind === 'neighbourhood' ? m.listModel.groups.reduce((s, g) => s + g.rows.length, 0) : 0
    expect(listed).toBe(new Set(big.edges.filter((e) => e.src_uri === hub.uri || e.dst_uri === hub.uri).map((e) => `${e.src_uri === hub.uri ? 'out' : 'in'}:${e.kind}:${e.src_uri === hub.uri ? e.dst_uri : e.src_uri}`)).size)
  })

  it('expands a sector on request and stays collision-free', () => {
    const first = neighbourhoodView({ focus: hub, byUri: big.byUri, edges: big.edges })
    const sector = first.nodes.find((n) => n.kind === 'more' && n.expand && !n.expand.endsWith(':rest'))?.expand as string
    const m = neighbourhoodView({ focus: hub, byUri: big.byUri, edges: big.edges, expanded: new Set([sector, 'in:rest', 'out:rest']) })
    expectClean(m)
    expect(labelled(m).length).toBeGreaterThan(NEIGHBOUR_CAP)
  })

  it('draws ghosts for unresolved links out of the focus, never as links', () => {
    const ghosts = [
      { src_uri: V2, dst_uri: 'pod://archway/law/missing.md', kind: 'cites' as const, reason: 'unresolved' as const },
      { src_uri: 'pod://archway/law/elsewhere.md', dst_uri: 'pod://archway/law/other.md', kind: 'cites' as const, reason: 'unresolved' as const },
    ]
    const m = neighbourhoodView({ focus: fxByUri.get(V2) as GNode, byUri: fxByUri, edges: fx.edges, ghosts })
    expectClean(m)
    const g = m.nodes.filter((n) => n.kind === 'ghost')
    expect(g).toHaveLength(1)
    expect(g[0]?.uri).toBeNull()
    expect(g[0]?.title).toBe('Unresolved link: pod://archway/law/missing.md')
    expect(m.edges.find((e) => e.to === g[0]?.key)?.ghost).toBe(true)
  })
})

describe('impact', () => {
  it('builds a capped tidy tree of dependents with zero collisions', () => {
    for (const depth of [2, 3]) {
      const m = impactView({ focus: hub, byUri: big.byUri, edges: big.edges, depth })
      expectClean(m)
      const perParent = new Map<string, number>()
      for (const e of m.edges) if (!e.to.startsWith('more:')) perParent.set(e.from, (perParent.get(e.from) ?? 0) + 1)
      expect(Math.max(...perParent.values())).toBeLessThanOrEqual(5)
      const levels = new Map<number, number>()
      if (m.listModel.kind === 'impact') for (const r of m.listModel.rows) if (r.ref) levels.set(r.depth, (levels.get(r.depth) ?? 0) + 1)
      for (const n of levels.values()) expect(n).toBeLessThanOrEqual(20)
      expect(m.overflow.length).toBeGreaterThan(0)
    }
  })

  it('follows inbound governs, cites and evidence on the fixture', () => {
    const m = impactView({ focus: fxByUri.get(V2) as GNode, byUri: fxByUri, edges: fx.edges, depth: 2 })
    expectClean(m)
    if (m.listModel.kind === 'impact') expect(m.listModel.rows.find(r => r.depth === 1)?.parent?.uri).toBe(V2)
    const uris = m.listModel.kind === 'impact' ? m.listModel.rows.map((r) => r.ref?.uri) : []
    expect(uris).toContain('pod://archway/law/runbooks/deploy-checklist.md')
    expect(uris).toContain('pod://archway/law/decisions/adr-release-freeze.md')
    expect(uris).not.toContain('pod://archway/law/policies/release-exceptions.md')
  })
})

describe('lineage', () => {
  const doc = (id: string, over: Partial<LineageDoc>): LineageDoc => ({ id, uri: `pod://archway/law/${id}.md`, title: id.toUpperCase(), supersedes: null, superseded_by: null, valid_from: null, lifecycle: 'active', ...over })

  it('dates replacements by their end and active versions by their start', () => {
    const start = '2026-04-02T00:00:00Z'
    const end = '2026-07-06T00:00:00Z'
    const old = doc('old', { lifecycle: 'superseded', valid_from: start, valid_until: end, superseded_by: 'new' })
    const current = doc('new', { supersedes: 'old', valid_from: end })
    const chain = new Map([['old', old], ['new', current]])
    expect(lineageView('old', chain).nodes.map(node => node.subtitle)).toEqual(['Replaced 6 Jul 2026', 'In force since 6 Jul 2026'])
    chain.set('old', { ...old, valid_until: null })
    expect(lineageView('new', chain).nodes[0]?.subtitle).toBe('Replaced')
  })

  it('orders the fixture chain oldest first', () => {
    const byId = new Map(fixture.docs.map((d) => [d.meta.id, { id: d.meta.id, uri: d.uri, title: d.meta.title, supersedes: d.meta.supersedes, superseded_by: d.meta.superseded_by, valid_from: d.meta.valid_from, lifecycle: d.meta.lifecycle }]))
    const v2 = fixture.byUri.get(V2)?.meta.id as string
    const m = lineageView(v2, byId)
    expectClean(m)
    expect(m.edges[0]).toMatchObject({ from: m.nodes[0]?.key, to: m.nodes[1]?.key, sentence: 'Release Policy v1 is replaced by Release Policy v2.' })
    expect(m.captions[0]?.text).toBe('replaced by')
    expect(m.listModel.kind === 'lineage' && m.listModel.rows.map((r) => r.ref.title)).toEqual(['Release Policy v1', 'Release Policy v2'])
  })

  it('flags a cycle instead of looping', () => {
    const byId = new Map([doc('a', { superseded_by: 'b' }), doc('b', { supersedes: 'a', superseded_by: 'a' })].map((d) => [d.id, d]))
    const { chain, warnings } = lineageChain('a', byId)
    expect(chain.map((d) => d.id)).toEqual(['a', 'b'])
    expect(warnings.some((w) => w.kind === 'cycle' && w.text.includes('↔'))).toBe(true)
  })

  it('flags a successor that starts before its predecessor', () => {
    const byId = new Map([doc('a', { superseded_by: 'b', valid_from: '2026-06-01T00:00:00Z' }), doc('b', { supersedes: 'a', valid_from: '2026-01-01T00:00:00Z' })].map((d) => [d.id, d]))
    const m = lineageView('b', byId)
    expectClean(m)
    expect(m.warnings.map((w) => w.kind)).toContain('date-inversion')
  })

  it('reports a link out of view without naming it', () => {
    const byId = new Map([doc('a', { superseded_by: 'zzz' })].map((d) => [d.id, d]))
    const { warnings } = lineageChain('a', byId)
    expect(warnings).toEqual([{ kind: 'outside-view', text: 'A is replaced by a document outside your view.' }])
  })
})

describe('path', () => {
  it('shares endpoints across routes and names the parent of an indirect dependency', () => {
    const from = { uri: 'a', title: 'Start' }
    const to = { uri: 'd', title: 'End' }
    const byUri = new Map([from, to, { uri: 'b', title: 'North' }, { uri: 'c', title: 'South' }].map(n => [n.uri, n]))
    const edges: GEdge[] = ['ab', 'bd', 'ac', 'cd'].map(pair => ({ src_uri: pair[0]!, dst_uri: pair[1]!, kind: 'cites' }))
    const graph = pathView({ from, to, byUri, edges })
    expect(graph.nodes.map(n => n.uri).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(graph.edges).toHaveLength(4)
    expectClean(graph)
    const dependencies = impactView({ focus: to, byUri, edges, depth: 2 })
    expect(dependencies.nodes.find(n => n.uri === 'a')?.subtitle).toMatch(/^Through (North|South)$/)
  })

  it('returns at most three routes of at most five links, deterministically', () => {
    const from = big.nodes[100] as KbVaultGraphNode
    const to = big.nodes[900] as KbVaultGraphNode
    const a = findRoutes(from.uri, to.uri, big.edges)
    const b = findRoutes(from.uri, to.uri, [...big.edges].reverse())
    expect(a.length).toBeGreaterThan(0)
    expect(a.length).toBeLessThanOrEqual(3)
    expect(a).toEqual(b)
    for (const r of a) {
      expect(r.nodes.length - 1).toBeLessThanOrEqual(PATH_MAX_LEN)
      expect(r.nodes[0]).toBe(from.uri)
      expect(r.nodes.at(-1)).toBe(to.uri)
      expect(new Set(r.nodes).size).toBe(r.nodes.length)
    }
    const lengths = a.map((r) => r.nodes.length)
    expect([...lengths].sort((x, y) => x - y)).toEqual(lengths)
    const m = pathView({ from, to, byUri: big.byUri, edges: big.edges })
    expectClean(m)
    expect(m.captions.some((c) => c.text.includes('this') || c.text.includes('This'))).toBe(true)
  })

  it('finds the fixture route through a shared neighbour and shows the verbs', () => {
    const m = pathView({ from: fxByUri.get('pod://archway/law/runbooks/deploy-checklist.md') as GNode, to: fxByUri.get('pod://archway/law/decisions/adr-release-freeze.md') as GNode, byUri: fxByUri, edges: fx.edges })
    expectClean(m)
    const first = m.listModel.kind === 'path' ? m.listModel.routes[0] : undefined
    expect(first?.steps.map((s) => s.uri)).toEqual(['pod://archway/law/runbooks/deploy-checklist.md', V2, 'pod://archway/law/decisions/adr-release-freeze.md'])
    expect(first?.verbs).toEqual(['governs →', '← cites'])
  })

  it('says so when no route exists', () => {
    const m = pathView({ from: { uri: 'pod://a/law/x.md', title: 'X' }, to: { uri: 'pod://a/law/y.md', title: 'Y' }, byUri: new Map(), edges: [] })
    expect(m.empty).toMatch(/No route/)
  })
})

describe('overview', () => {
  it('separates the same type in different collections and marks cross-collection links', () => {
    const nodes = big.nodes.slice(0, 3).map((n, i) => ({
      ...n, pod: i === 2 ? 'shared' : 'acme', doc_type: i === 1 ? 'runbook' : 'policy',
    }))
    const edges = nodes.slice(1).map(n => ({ ...big.edges[0]!, src_uri: nodes[0]!.uri, dst_uri: n.uri }))
    const view = overviewView({ nodes, edges, group: 'collection-type' })
    expect(view.nodes.map(n => n.label).sort()).toEqual(['acme policy', 'acme runbook', 'shared policy'])
    expect(view.edges.filter(e => e.crossCollection)).toHaveLength(1)
  })

  it('keeps small collection groups together across three columns with a vertical link', () => {
    const nodes = big.nodes.slice(0, 6).map((n, i) => ({
      ...n, pod: i < 4 ? 'acme' : 'shared', doc_type: 'type-' + i,
    }))
    const edges = [[0, 2], [1, 2], [1, 3], [2, 5], [4, 5]].map(([a, b]) => ({
      ...big.edges[0]!, src_uri: nodes[a!]!.uri, dst_uri: nodes[b!]!.uri,
    }))
    const view = overviewView({ nodes, edges, group: 'collection-type' })
    expectClean(view)
    expect(new Set(view.nodes.map(n => n.x)).size).toBe(3)
    const phone = overviewView({ nodes, edges, group: 'collection-type', narrow: true })
    expect(phone.svgViewBox.w).toBeLessThanOrEqual(390)
    if (phone.listModel.kind !== 'overview') throw new Error('wrong list')
    expect(phone.listModel.groups).toHaveLength(nodes.length)
    expect(phone.listModel.matrix.flat().reduce((a, b) => a + b)).toBe(edges.length)
    expect(view.edges.some(edge => edge.d.includes('V'))).toBe(true)
    expect(view.edges.filter(edge => edge.crossCollection)).toHaveLength(1)
  })

  it('separates outgoing links by source on dense collection and type maps', () => {
    const nodes = big.nodes.slice(0, 24).map((n, i) => ({ ...n, pod: 'acme', doc_type: 'type-' + i }))
    const edges = nodes.flatMap(a => nodes.filter(b => b !== a).map(b => ({
      ...big.edges[0]!, src_uri: a.uri, dst_uri: b.uri,
    })))
    for (const narrow of [false, true]) {
      for (const source of ['acme/type-0', 'acme/type-17']) {
        const view = overviewView({ nodes, edges, group: 'collection-type', source, narrow })
        expectClean(view)
        expect(view.nodes).toHaveLength(24)
        expect(view.edges).toHaveLength(23)
        expect(view.edges.every(edge => edge.from === 'g:' + source)).toBe(true)
        expect(view.captions).toHaveLength(23)
        if (view.listModel.kind !== 'overview') throw new Error('wrong list')
        expect(view.listModel.matrix.flat().reduce((a, b) => a + b)).toBe(edges.length)
      }
    }
  })

  it('aggregates pods and types into a collision-free box diagram and matrix', () => {
    for (const group of ['pods', 'types', 'collection-type'] as const) {
      for (const g of [big, fx]) {
        const m = overviewView({ nodes: g.nodes, edges: g.edges, group })
        expectClean(m)
        if (m.listModel.kind !== 'overview') throw new Error('wrong list')
        const total = m.listModel.matrix.flat().reduce((s, n) => s + n, 0)
        expect(total).toBe(g.edges.filter((e) => e.src_uri !== e.dst_uri).length)
        expect(m.listModel.groups.reduce((s, x) => s + x.count, 0)).toBe(g.nodes.length)
      }
    }
  })
})

describe('cluster map labels', () => {
  it('places zero overlapping labels on 1,236 nodes at every zoom', () => {
    const L = seedLayout(big.nodes, big.edges)
    const hubs = hubUris(big.nodes)
    for (const [w, h, zoom] of [[1200, 700, 1], [1200, 700, 3], [390, 600, 1], [1440, 900, 8]] as const) {
      const t = fitTransform(L, w, h)
      // Zoom around node 0 and bring it to the centre, as focusing a node does.
      const ox = (L.x[0] as number) * t.scale + t.tx
      const oy = (L.y[0] as number) * t.scale + t.ty
      const cands = big.nodes.map((n, i) => ({
        key: i,
        x: ((L.x[i] as number) * t.scale + t.tx - ox) * zoom + w / 2,
        y: ((L.y[i] as number) * t.scale + t.ty - oy) * zoom + h / 2,
        text: n.title.length > 42 ? `${n.title.slice(0, 41)}…` : n.title,
        px: i === 0 ? 13 : 11.5,
        priority: (i === 0 ? 4e9 : hubs.has(n.uri) ? 2e9 : 0) + degree(n),
      }))
      const placed = placeCanvasLabels(cands, { width: w, height: h })
      expect(placed.length).toBeGreaterThan(0)
      expect(countCollisions(placed.map((p) => p.box))).toBe(0)
      expect(placed.some((p) => p.key === 0)).toBe(true)
    }
  })

  it('places the highest priority label first', () => {
    const cands = [
      { key: 1, x: 100, y: 50, text: 'Low', px: 12, priority: 1 },
      { key: 2, x: 102, y: 52, text: 'Selected', px: 13, priority: 10 },
    ]
    expect(placeCanvasLabels(cands, { width: 300, height: 100 }).map((p) => p.key)).toEqual([2])
  })

  it('clamps a selected or hovered label inside the canvas instead of dropping it at an edge', () => {
    const measure = (t: string) => t.length * 7
    const W = 300
    const H = 100
    const edge = [
      { key: 1, x: 4, y: 50, text: 'Selected near left', px: 13, priority: 4e9, pin: true },
      { key: 2, x: 296, y: 4, text: 'Hovered top right', px: 13, priority: 3e9, pin: true },
      { key: 3, x: 2, y: 98, text: 'Unpinned corner', px: 11.5, priority: 1 },
    ]
    const placed = placeCanvasLabels(edge, { width: W, height: H, measure })
    expect(placed.map((p) => p.key).sort()).toEqual([1, 2])
    for (const p of placed) {
      expect(p.box.x).toBeGreaterThanOrEqual(3)
      expect(p.box.y).toBeGreaterThanOrEqual(3)
      expect(p.box.x + p.box.w).toBeLessThanOrEqual(W - 3)
      expect(p.box.y + p.box.h).toBeLessThanOrEqual(H - 3)
      // The text is drawn at the box's centre, so it moves with the box.
      expect(p.x).toBeCloseTo(p.box.x + p.box.w / 2)
    }
    expect(countCollisions(placed.map((p) => p.box))).toBe(0)
    // Two pinned labels clamped onto the same spot still never overlap: the later one is dropped.
    const clash = placeCanvasLabels(
      [
        { key: 1, x: 0, y: 0, text: 'First pinned', px: 13, priority: 2, pin: true },
        { key: 2, x: 1, y: 1, text: 'Second pinned', px: 13, priority: 1, pin: true },
      ],
      { width: W, height: H, measure },
    )
    expect(clash.map((p) => p.key)).toEqual([1])
    expect(countCollisions(clash.map((p) => p.box))).toBe(0)
  })
})

describe('highlight sets', () => {
  it('round-trips queue and library sets and ignores junk', () => {
    expect(parseSet('queue:zombie-active')).toEqual({ source: 'queue', queue: 'zombie-active' })
    const lib = parseSet('library:pod=archway&type=policy&evil=1')
    expect(lib).toEqual({ source: 'library', filters: { pod: 'archway', type: 'policy' } })
    expect(parseSet(formatSet(lib as NonNullable<typeof lib>))).toEqual(lib)
    expect(parseSet('filter:lane=law')).toEqual({ source: 'library', filters: { lane: 'law' } })
    expect(parseSet('nope')).toBeNull()
    expect(parseSet(null)).toBeNull()
  })
})

it('keeps all neighbours, labels and links inside the phone map', () => {
  const desktop = neighbourhoodView({ focus: fxByUri.get(V2) as GNode, byUri: fxByUri, edges: fx.edges })
  const phone = phoneGraph(desktop)
  expect(phone.nodes.map(n => n.key)).toEqual(desktop.nodes.map(n => n.key))
  expect(phone.edges.map(e => e.sentence)).toEqual(desktop.edges.map(e => e.sentence))
  expect(phone.svgViewBox.w).toBeLessThanOrEqual(390)
  for (const n of phone.nodes) {
    const box = nodeBox(n, phone.mode)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(phone.svgViewBox.w)
    expect(box.y + box.height).toBeLessThanOrEqual(phone.svgViewBox.h)
  }
})
