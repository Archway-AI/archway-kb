import { describe, expect, it } from 'vitest'
import { createKbClient } from '../src/kb/client.ts'
import {
  collectionGroups,
  ALL_EDGE_KINDS,
  POD_COLOR_VARS,
  SETTLE_THRESHOLD,
  arrangeFocused,
  assignPodColors,
  filterGraph,
  findNode,
  fitTransform,
  hubUris,
  neighborsOf,
  seedLayout,
  settleLayout,
  stepLayout,
  zoomAt,
} from '../src/kb/graph.ts'
import type { KbVaultGraphEdge, KbVaultGraphNode } from '../src/kb/gaps.ts'
import { fixtureFetch } from './helpers.ts'

const node = (pod: string, name: string, lane: 'law' | 'evidence' = 'law', inbound = 0, outbound = 0): KbVaultGraphNode => ({
  id: '019b4a2e-0000-7001-8000-000000000000',
  uri: `pod://${pod}/${lane}/${name}.md`,
  pod,
  title: name.replace(/-/g, ' '),
  lane,
  lifecycle: 'active',
  doc_type: 'policy',
  inbound_count: inbound,
  outbound_count: outbound,
})
const edge = (src: KbVaultGraphNode, dst: KbVaultGraphNode, kind: KbVaultGraphEdge['kind'] = 'cites'): KbVaultGraphEdge => ({
  src_document_id: src.id,
  src_uri: src.uri,
  dst_uri: dst.uri,
  kind,
})

const a = node('acme', 'refund-policy', 'law', 1, 1)
const b = node('acme', 'refund-runbook', 'law', 1, 1)
const c = node('globex', 'voice-guide', 'evidence', 1, 0)
const lone = node('northstar-cdp', 'tracking-plan', 'law')
const nodes = [a, b, c, lone]
const edges = [edge(a, b, 'governs'), edge(b, a, 'cites'), edge(a, c, 'evidence'), edge(a, a, 'related')]
const all = { pods: new Set<string>(), lane: 'all' as const, kinds: ALL_EDGE_KINDS, showOrphans: true }

describe('graph filtering', () => {
  it('keeps every node and drops self-edges by default', () => {
    const v = filterGraph(nodes, edges, all)
    expect(v.nodes).toHaveLength(4)
    expect(v.edges).toHaveLength(3)
    expect([...v.orphans]).toEqual([lone.uri])
  })

  it('filters by pod and lane, dropping edges that leave the view', () => {
    expect(filterGraph(nodes, edges, { ...all, pods: new Set(['acme']) }).edges.map((e) => e.kind)).toEqual(['governs', 'cites'])
    const law = filterGraph(nodes, edges, { ...all, lane: 'law' })
    expect(law.nodes.map((n) => n.pod)).toEqual(['acme', 'acme', 'northstar-cdp'])
    expect(law.edges.some((e) => e.kind === 'evidence')).toBe(false)
  })

  it('treats nodes left without a visible edge as orphans and can hide them', () => {
    const noEvidence = { ...all, kinds: new Set(['governs', 'cites'] as const) }
    const v = filterGraph(nodes, edges, noEvidence)
    expect([...v.orphans].sort()).toEqual([c.uri, lone.uri].sort())
    const hidden = filterGraph(nodes, edges, { ...noEvidence, showOrphans: false })
    expect(hidden.nodes.map((n) => n.uri)).toEqual([a.uri, b.uri])
    expect(hidden.orphans.size).toBe(2)
  })

  it('finds 1-hop neighbours in both directions', () => {
    expect([...neighborsOf(edges, a.uri)].sort()).toEqual([b.uri, c.uri].sort())
    expect([...neighborsOf(edges, c.uri)]).toEqual([a.uri])
  })

  it('matches search queries exactly first, then by prefix, then anywhere', () => {
    expect(findNode(nodes, 'refund runbook')?.uri).toBe(b.uri)
    expect(findNode(nodes, 'refund')?.uri).toBe(a.uri)
    expect(findNode(nodes, 'tracking-plan')?.uri).toBe(lone.uri)
    expect(findNode(nodes, '   ')).toBeUndefined()
  })

  it('labels hubs by degree', () => {
    const hub = node('acme', 'hub', 'law', 9, 3)
    expect([...hubUris([...nodes, hub], 1)]).toEqual([hub.uri])
  })
})

describe('pod colors', () => {
  it('assigns theme tokens by sorted slug, whatever the input order', () => {
    const one = assignPodColors(['globex', 'acme', 'northstar-cdp', 'acme'])
    const two = assignPodColors(['northstar-cdp', 'globex', 'acme'])
    expect([...one]).toEqual([...two])
    expect(one.get('acme')).toBe('--ds-foreground')
    const groups = collectionGroups(
      [node('acme', 'one'), node('globex', 'two'), node('acme', 'three')],
      (slug) => (slug === 'acme' ? 'Policies' : 'Operations'),
      'acme'
    )
    expect(groups).toEqual([
      { name: 'Policies', indices: [0, 2], dimmed: false },
      { name: 'Operations', indices: [1], dimmed: true },
    ])
    expect(one.size).toBe(3)
  })

  it('only uses shared tokens and cycles past the palette', () => {
    const many = assignPodColors(Array.from({ length: POD_COLOR_VARS.length + 2 }, (_, i) => `pod-${String(i).padStart(2, '0')}`))
    expect([...many.values()].every((v) => v.startsWith('--ds-'))).toBe(true)
    expect(many.get('pod-00')).toBe(many.get(`pod-${String(POD_COLOR_VARS.length).padStart(2, '0')}`))
  })
})

describe('force layout', () => {
  it('seeds deterministically from URIs and clusters by pod', () => {
    const one = seedLayout(nodes, edges)
    const two = seedLayout([...nodes].reverse(), edges)
    for (const n of nodes) {
      const i = one.index.get(n.uri) as number
      const j = two.index.get(n.uri) as number
      expect([one.x[i], one.y[i]]).toEqual([two.x[j], two.y[j]])
    }
    expect(one.src.length).toBe(3)
  })

  it('settles the fixture vault under the threshold and stays put afterwards', async () => {
    const graph = await createKbClient('', fixtureFetch).vaultGraph()
    const L = seedLayout(graph.nodes, graph.edges)
    const steps = settleLayout(L)
    expect(steps).toBeLessThan(800)
    const settled = [...L.x]
    expect(settled.every(Number.isFinite)).toBe(true)
    expect(stepLayout(L)).toBeLessThan(SETTLE_THRESHOLD)
    const again = seedLayout(graph.nodes, graph.edges)
    expect(settleLayout(again)).toBe(steps)
    expect([...again.x]).toEqual(settled)
  })

  it('keeps the pinned node still', () => {
    const L = seedLayout(nodes, edges)
    L.pinned = 0
    const before = [L.x[0], L.y[0]]
    for (let i = 0; i < 20; i++) stepLayout(L)
    expect([L.x[0], L.y[0]]).toEqual(before)
  })

  it('fits nodes into the viewport and zooms around a point', () => {
    const L = seedLayout(nodes, edges)
    settleLayout(L)
    const t = fitTransform(L, 800, 600)
    for (let i = 0; i < L.x.length; i++) {
      const sx = (L.x[i] as number) * t.scale + t.tx
      const sy = (L.y[i] as number) * t.scale + t.ty
      expect(sx).toBeGreaterThanOrEqual(0)
      expect(sx).toBeLessThanOrEqual(800)
      expect(sy).toBeGreaterThanOrEqual(0)
      expect(sy).toBeLessThanOrEqual(600)
    }
    const z = zoomAt(t, 2, 100, 50)
    expect(z.scale).toBeCloseTo(t.scale * 2)
    expect((100 - z.tx) / z.scale).toBeCloseTo((100 - t.tx) / t.scale)
  })
})

it('spreads direct neighbours on both sides of the selected document', () => {
  const nodes = ['focus', 'a', 'b', 'c', 'd'].map(uri => ({ uri, pod: 'acme' }))
  const layout = seedLayout(nodes, [], 'focus')
  expect(layout.x[0]).toBe(0)
  expect(layout.y[0]).toBe(0)
  expect(new Set(layout.x.slice(1)).size).toBe(2)
  expect(new Set(layout.y.slice(1)).size).toBe(2)
})

it('leaves room around a focused title on narrow maps', () => {
  const nodes = ['focus', 'a', 'b', 'c', 'd', 'e', 'f'].map(uri => ({ uri, pod: 'acme' }))
  const layout = seedLayout(nodes, [], 'focus')
  arrangeFocused(layout, 'focus', true)
  const { scale } = fitTransform(layout, 350, 520, undefined, 64)
  const ordered = Array.from(layout.y).sort((a, b) => a - b)
  for (const [i, y] of ordered.entries()) {
    if (i) expect((y - ordered[i - 1]!) * scale).toBeGreaterThan(36)
  }
})
