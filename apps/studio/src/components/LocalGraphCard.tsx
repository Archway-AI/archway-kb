import Link from 'next/link'
import { useId, type MouseEvent } from 'react'
import type { z } from 'zod'
import type { KbGraphResponse } from '@archwayai/kb-contract'
import { EDGE_STYLE } from '../kb/graph.ts'
import { uriSegments } from '../kb/paths.ts'

type Graph = z.infer<typeof KbGraphResponse>
type Kind = Graph['edges'][number]['kind']

export const LOCAL_GRAPH_WIDTH = 240
export const LOCAL_GRAPH_HEIGHT = 170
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

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const columnY = (count: number, i: number) => (count === 1 ? LOCAL_GRAPH_HEIGHT / 2 : 18 + (i * (LOCAL_GRAPH_HEIGHT - 36)) / (count - 1))

export function graphFocusHref(uri: string) {
  return `/graph?focus=${encodeURIComponent(uri)}`
}

/** A 240x170 SVG radial view of one document's typed links, embedded in the Reader rail. */
export function LocalGraphCard({ graph, uri, href, navigate }: { graph: Graph; uri: string; href: (p: string) => string; navigate?: (path: string) => void }) {
  const arrowId = `ks-localgraph-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { inbound, outbound, title } = localNeighbourhood(graph, uri)
  const cx = LOCAL_GRAPH_WIDTH / 2
  const cy = LOCAL_GRAPH_HEIGHT / 2
  const left = inbound.slice(0, MAX_SIDE)
  const right = outbound.slice(0, MAX_SIDE)
  const docPath = (u: string) => href(`/doc/${uriSegments(u).join('/')}`)
  const go = (path: string) => (e: MouseEvent) => {
    if (!navigate || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
    e.preventDefault()
    navigate(path)
  }

  const node = (item: Side, side: 'in' | 'out', i: number, count: number) => {
    const x = side === 'in' ? 14 : LOCAL_GRAPH_WIDTH - 14
    const y = columnY(count, i)
    const style = EDGE_STYLE[item.kind]
    const [x1, y1, x2, y2] = side === 'in' ? [x + 5, y, cx - 10, cy] : [cx + 10, cy, x - 5, y]
    const path = docPath(item.uri)
    return (
      <g key={`${side}:${item.uri}`} className="ks-localgraph__node" data-side={side} data-kind={item.kind}>
        <path
          d={`M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`}
          className="ks-localgraph__edge"
          strokeWidth={style.width}
          strokeDasharray={style.dash.length ? style.dash.join(' ') : undefined}
          markerEnd={`url(#${arrowId})`}
        />
        <a href={path} onClick={go(path)} aria-label={`${item.title} (${style.label.toLowerCase()})`} data-testid="local-graph-node">
          <title>{`${style.label}: ${item.title}`}</title>
          <circle cx={x} cy={y} r={5} />
          <text x={side === 'in' ? x + 9 : x - 9} y={y - 7} textAnchor={side === 'in' ? 'start' : 'end'}>
            {short(item.title, 13)}
          </text>
        </a>
      </g>
    )
  }

  const more = (n: number, side: 'in' | 'out') =>
    n > 0 ? (
      <text x={side === 'in' ? 6 : LOCAL_GRAPH_WIDTH - 6} y={LOCAL_GRAPH_HEIGHT - 2} textAnchor={side === 'in' ? 'start' : 'end'} className="ks-localgraph__more">
        +{n} more
      </text>
    ) : null

  const focus = href(graphFocusHref(uri))
  return (
    <figure className="ks-localgraph" data-testid="local-graph">
      <svg
        viewBox={`0 0 ${LOCAL_GRAPH_WIDTH} ${LOCAL_GRAPH_HEIGHT}`}
        width={LOCAL_GRAPH_WIDTH}
        height={LOCAL_GRAPH_HEIGHT}
        role="group"
        aria-label={`Local graph: ${inbound.length} backlinks, ${outbound.length} outbound`}
      >
        <defs>
          <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="ks-localgraph__arrow" />
          </marker>
        </defs>
        {left.map((item, i) => node(item, 'in', i, left.length))}
        {right.map((item, i) => node(item, 'out', i, right.length))}
        <g className="ks-localgraph__center">
          <title>{title}</title>
          <circle cx={cx} cy={cy} r={9} />
          <text x={cx} y={cy + 22} textAnchor="middle">
            {short(title, 16)}
          </text>
        </g>
        {more(inbound.length - left.length, 'in')}
        {more(outbound.length - right.length, 'out')}
      </svg>
      <figcaption className="ks-localgraph__caption">
        <span className="ks-dim">
          <span className="ks-localgraph__count">{inbound.length}</span> in · <span className="ks-localgraph__count">{outbound.length}</span> out
        </span>
        <Link href={focus} data-testid="view-in-graph">
          View in Graph →
        </Link>
      </figcaption>
    </figure>
  )
}
