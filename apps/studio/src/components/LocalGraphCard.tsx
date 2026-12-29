import { useId } from 'react'
import type { z } from 'zod'
import type { KbGraphResponse } from '@archwayai/kb-contract'
import { EDGE_STYLE } from '../kb/graph.ts'
import { StudioLink } from '../kb/navigation.tsx'
import { uriSegments } from '../kb/paths.ts'

type Graph = z.infer<typeof KbGraphResponse>
type Kind = Graph['edges'][number]['kind']

const MAX_SIDE = 6

interface Side {
  uri: string
  title: string
  kind: Kind
}

/** 1-hop neighbourhood from the per-document graph: who points here (left) and what this points to (right). */
export function localNeighbourhood(graph: Graph, uri: string) {
  const title = new Map(graph.nodes.map((n) => [n.uri, n.title]))
  const pick = (items: Side[]) => {
    const seen = new Set<string>()
    return items.filter((i) => !seen.has(i.uri) && seen.add(i.uri))
  }
  const inbound = pick(graph.edges.filter((e) => e.dst_uri === uri && e.src_uri !== uri).map((e) => ({ uri: e.src_uri, title: title.get(e.src_uri) ?? e.src_uri, kind: e.kind })))
  const outbound = pick(graph.edges.filter((e) => e.src_uri === uri && e.dst_uri !== uri).map((e) => ({ uri: e.dst_uri, title: title.get(e.dst_uri) ?? e.dst_uri, kind: e.kind })))
  return { inbound, outbound, title: title.get(uri) ?? uri }
}

export function graphFocusHref(uri: string) {
  return `/graph?focus=${encodeURIComponent(uri)}`
}

export function LocalGraphCard({ graph, uri, collection }: { graph: Graph; uri: string; collection?: string }) {
  const { inbound, outbound, title } = localNeighbourhood(graph, uri)
  const arrow = useId()
  const pair = inbound.length === 1 && outbound.length === 1
  const count = Math.min(inbound.length, MAX_SIDE) + Math.min(outbound.length, MAX_SIDE)
  const node = (item: Side, side: 'in' | 'out') => (
    <StudioLink key={side + item.uri} href={`/doc/${uriSegments(item.uri).join('/')}`}
      data-side={side} data-kind={item.kind} data-testid="local-graph-node" title={EDGE_STYLE[item.kind].label}>
      {item.title}
      <small>{side === 'in' ? 'Links here' : 'Based on'}</small>
    </StudioLink>
  )
  return (
    <div className="ks-localgraph" data-pair={pair} data-testid="local-graph">
      <div>
        {inbound.slice(0, MAX_SIDE).map(item => node(item, 'in'))}
        {outbound.slice(0, MAX_SIDE).map(item => node(item, 'out'))}
      </div>
      <svg aria-hidden>
        <defs>
          <marker id={arrow} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
            <path d="M1 1 7 4 1 7" stroke="currentColor" fill="none" />
          </marker>
        </defs>
        <g stroke="currentColor" markerEnd={`url(#${arrow})`}>
          {pair ? <>
            <line x1="54%" y1="16.67%" x2="62%" y2="33.33%" />
            <line x1="74%" y1="66.67%" x2="60%" y2="83.33%" />
          </> : Array.from({ length: count }, (_, i) => {
            const y = 100 * (i + .5) / count + '%'
            return i < inbound.length
              ? <line key={i} x1="0" y1={y} x2="100%" y2="50%" />
              : <line key={i} x1="100%" y1="50%" x2="0" y2={y} />
          })}
        </g>
      </svg>
      <strong>{title}<small>{collection}</small></strong>
    </div>
  )
}
