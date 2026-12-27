'use client'

import type { z } from 'zod'
import { EDGE_KINDS, type KbGraphResponse } from '@archwayai/kb-contract'
import { StudioLink } from '../kb/navigation.tsx'
import { uriSegments } from '../kb/paths.ts'
import { LocalGraphCard, localNeighbourhood, graphFocusHref } from './LocalGraphCard.tsx'

type Graph = z.infer<typeof KbGraphResponse>

const KIND_LABEL: Record<(typeof EDGE_KINDS)[number], { in: string; out: string }> = {
  governs: { in: 'Governed by', out: 'Governs' },
  supersedes: { in: 'Replaced by', out: 'Replaces' },
  cites: { in: 'Cited by', out: 'Cites' },
  evidence: { in: 'Evidence from', out: 'Evidence for' },
  related: { in: 'Linked from', out: 'Links to' },
}

interface EdgeItem {
  uri: string
  title: string
  kind: (typeof EDGE_KINDS)[number]
}

function group(items: EdgeItem[]) {
  return EDGE_KINDS.map((kind) => ({ kind, items: items.filter((i) => i.kind === kind) })).filter((g) => g.items.length > 0)
}

export function edgeLists(graph: Graph, uri: string) {
  const title = new Map(graph.nodes.map((n) => [n.uri, n.title]))
  const inbound = graph.edges.filter((e) => e.dst_uri === uri && e.src_uri !== uri).map((e) => ({ uri: e.src_uri, title: title.get(e.src_uri) ?? e.src_uri, kind: e.kind }))
  const outbound = graph.edges.filter((e) => e.src_uri === uri && e.dst_uri !== uri).map((e) => ({ uri: e.dst_uri, title: title.get(e.dst_uri) ?? e.dst_uri, kind: e.kind }))
  return { inbound, outbound }
}

/** `N in · M out`, counting each linked document once per side. */
export function connectionCounts(graph: Graph, uri: string) {
  const { inbound, outbound } = localNeighbourhood(graph, uri)
  return { inbound: inbound.length, outbound: outbound.length }
}

/**
 * Connections: the 1-hop local graph, then typed backlinks (edges that point here) and outbound
 * edges grouped by archway.kb.v1 edge kind. Rendered once per document page.
 */
export function EdgesRail({ graph, uri, collection, preview }: {
  graph: Graph
  uri: string
  collection?: string
  preview?: boolean
}) {
  const { inbound, outbound } = edgeLists(graph, uri)

  const list = (items: EdgeItem[], direction: 'in' | 'out', testId: string) =>
    items.length === 0 ? (
      <p className="ks-dim ks-edges__empty">None</p>
    ) : (
      group(items).map((g) => (
        <div key={g.kind} className="ks-edges__group">
          <h4 className="ks-visually-hidden">
            {KIND_LABEL[g.kind][direction]} <span className="ks-dim">{g.items.length}</span>
          </h4>
          <ul>
            {g.items.map((i) => (
              <li key={`${g.kind}:${i.uri}`}>
                <StudioLink href={`/doc/${uriSegments(i.uri).join('/')}`} data-testid={testId} data-kind={g.kind} title={KIND_LABEL[g.kind][direction] + ' · ' + i.uri}>
                  <span className="ks-edge-arrow" aria-hidden>› </span>{i.title}
                </StudioLink>
              </li>
            ))}
          </ul>
        </div>
      ))
    )

  return (
    <div className="ks-edges" aria-label="Typed edges">
      <details className="ks-edges__graph" data-preview={preview} open={preview}>
        <summary>Connections</summary>
        <LocalGraphCard graph={graph} uri={uri} collection={collection ?? uriSegments(uri)[0] ?? 'Not known'} />
      </details>
      <StudioLink className="ks-map-link" href={graphFocusHref(uri)} data-testid="view-in-graph"><span aria-hidden>›</span> Open Map</StudioLink>
      <section>
        <h3 className="ks-section-label">Linked from</h3>
        {list(inbound.slice(0, 3), 'in', 'backlink')}
        {inbound.length > 3 && (
          <details>
            <summary><span className="ks-edge-arrow" aria-hidden>› </span>Show {inbound.length - 3} more</summary>
            {list(inbound.slice(3), 'in', 'backlink')}
          </details>
        )}
      </section>
      <section>
        <h3 className="ks-section-label">Based on</h3>
        {list(outbound, 'out', 'outbound-edge')}
      </section>
    </div>
  )
}
