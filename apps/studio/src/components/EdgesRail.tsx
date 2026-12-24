'use client'

import Link from 'next/link'
import type { z } from 'zod'
import { EDGE_KINDS, type KbGraphResponse } from '@archwayai/kb-contract'
import { uriSegments } from '../kb/paths.ts'
import { LocalGraphCard } from './LocalGraphCard.tsx'

type Graph = z.infer<typeof KbGraphResponse>

const KIND_LABEL: Record<(typeof EDGE_KINDS)[number], { in: string; out: string }> = {
  governs: { in: 'Governed by', out: 'Governs' },
  supersedes: { in: 'Superseded by', out: 'Supersedes' },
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

/** Typed backlinks (edges that point here) and outbound edges, grouped by archway.kb.v1 edge kind. */
export function EdgesRail({ graph, uri, href, navigate }: { graph: Graph; uri: string; href: (p: string) => string; navigate?: (path: string) => void }) {
  const title = new Map(graph.nodes.map((n) => [n.uri, n.title]))
  const inbound = graph.edges.filter((e) => e.dst_uri === uri && e.src_uri !== uri).map((e) => ({ uri: e.src_uri, title: title.get(e.src_uri) ?? e.src_uri, kind: e.kind }))
  const outbound = graph.edges.filter((e) => e.src_uri === uri && e.dst_uri !== uri).map((e) => ({ uri: e.dst_uri, title: title.get(e.dst_uri) ?? e.dst_uri, kind: e.kind }))

  const list = (items: EdgeItem[], direction: 'in' | 'out', testId: string) =>
    items.length === 0 ? (
      <p className="ks-dim ks-edges__empty">None</p>
    ) : (
      group(items).map((g) => (
        <div key={g.kind} className="ks-edges__group">
          <h4 className="ks-edges__kind">
            {KIND_LABEL[g.kind][direction]} <span className="ks-dim">{g.items.length}</span>
          </h4>
          <ul>
            {g.items.map((i) => (
              <li key={`${g.kind}:${i.uri}`}>
                <Link href={href(`/doc/${uriSegments(i.uri).join('/')}`)} data-testid={testId} data-kind={g.kind} title={i.uri}>
                  {i.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))
    )

  return (
    <div className="ks-edges" aria-label="Typed edges">
      <section className="ks-edges__graph">
        <h3 className="ks-card__title">Local graph</h3>
        <LocalGraphCard graph={graph} uri={uri} href={href} navigate={navigate} />
      </section>
      <section>
        <h3 className="ks-card__title">Backlinks</h3>
        {list(inbound, 'in', 'backlink')}
      </section>
      <section>
        <h3 className="ks-card__title">Outbound edges</h3>
        {list(outbound, 'out', 'outbound-edge')}
      </section>
    </div>
  )
}
