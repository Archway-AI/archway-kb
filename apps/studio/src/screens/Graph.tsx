'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { EDGE_KINDS } from '@archwayai/kb-contract'
import { Chip, LifecycleChip } from '../components/Chips.tsx'
import { LinkGraphCanvas, type GraphCanvasApi, type GraphFocus } from '../components/LinkGraphCanvas.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import type { KbClient } from '../kb/client.ts'
import { useAsync, useKb } from '../kb/context.tsx'
import type { EdgeKindValue, KbVaultGraphNode, KbVaultGraphResponse } from '../kb/gaps.ts'
import { ALL_EDGE_KINDS, EDGE_STYLE, assignPodColors, filterGraph, findNode, hubUris, neighborsOf, type LaneFilter } from '../kb/graph.ts'
import { uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import './graph.css'

/** Pod slug -> `Group · Title`, from /v1/kb/pods, else /v1/kb/bases, else nothing (slugs are shown). */
export async function loadPodLabels(client: Pick<KbClient, 'listPods' | 'listBases'>): Promise<Map<string, string>> {
  try {
    return new Map((await client.listPods()).pods.map((p) => [p.slug, podLabel(p)]))
  } catch {
    try {
      return new Map((await client.listBases()).bases.map((b) => [b.slug, podLabel(b)]))
    } catch {
      return new Map()
    }
  }
}

export function GraphScreen({ focus }: { focus?: string }) {
  const { client } = useKb()
  const graph = useAsync(() => client.vaultGraph(), 'vault-graph')
  const labels = useAsync(() => loadPodLabels(client), 'pod-labels')
  if (graph.status === 'loading') return <Loading label="Loading the link graph…" />
  if (graph.status === 'error') return <ErrorState error={graph.error} onRetry={graph.reload} />
  return <Graph data={graph.data} labels={labels.status === 'ready' ? labels.data : new Map()} initialFocus={focus ?? null} />
}

const LANES: readonly LaneFilter[] = ['all', 'law', 'evidence']

function EdgeSample({ kind }: { kind: EdgeKindValue }) {
  const s = EDGE_STYLE[kind]
  return (
    <svg className="ks-graph__edge-sample" viewBox="0 0 24 8" width="24" height="8" aria-hidden="true">
      <line x1="1" y1="4" x2="18" y2="4" strokeWidth={s.width + 0.4} strokeDasharray={s.dash.length ? s.dash.join(' ') : undefined} />
      <path d="M17,1 L23,4 L17,7 z" />
    </svg>
  )
}

function Graph({ data, labels, initialFocus }: { data: KbVaultGraphResponse; labels: ReadonlyMap<string, string>; initialFocus: string | null }) {
  const { href } = useKb()
  const router = useRouter()
  const api = useRef<GraphCanvasApi | null>(null)
  const [pods, setPods] = useState<ReadonlySet<string>>(new Set())
  const [lane, setLane] = useState<LaneFilter>('all')
  const [kinds, setKinds] = useState<ReadonlySet<EdgeKindValue>>(ALL_EDGE_KINDS)
  const [showOrphans, setShowOrphans] = useState(true)
  const [highlightOrphans, setHighlightOrphans] = useState(false)
  const [selected, setSelected] = useState<string | null>(initialFocus)
  const [focus, setFocus] = useState<GraphFocus>({ uri: initialFocus, nonce: 0 })
  const [query, setQuery] = useState('')
  const [searchMiss, setSearchMiss] = useState<string | null>(null)

  const allPods = useMemo(() => [...new Set(data.nodes.map((n) => n.pod))].sort(), [data])
  const podColors = useMemo(() => assignPodColors(allPods), [allPods])
  const view = useMemo(() => filterGraph(data.nodes, data.edges, { pods, lane, kinds, showOrphans }), [data, pods, lane, kinds, showOrphans])
  const hubs = useMemo(() => hubUris(view.nodes), [view])
  const byUri = useMemo(() => new Map(data.nodes.map((n) => [n.uri, n])), [data])
  const highlight = useMemo(() => (selected ? new Set([selected, ...neighborsOf(view.edges, selected)]) : null), [selected, view])
  const label = (slug: string) => labels.get(slug) ?? slug
  const docHref = (uri: string) => href(`/doc/${uriSegments(uri).join('/')}`)

  const select = (uri: string | null, center = false) => {
    setSelected(uri)
    if (center && uri) setFocus((f) => ({ uri, nonce: f.nonce + 1 }))
  }
  const toggle = <T,>(set: ReadonlySet<T>, value: T) => {
    const next = new Set(set)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    return next
  }
  const onSearch = (e: FormEvent) => {
    e.preventDefault()
    const hit = findNode(view.nodes, query)
    setSearchMiss(hit ? null : query.trim() || null)
    if (hit) select(hit.uri, true)
  }

  const node = selected ? byUri.get(selected) : undefined
  const kpis = [
    { label: 'Nodes', value: view.nodes.length },
    { label: 'Edges', value: view.edges.length },
    { label: 'Pods', value: new Set(view.nodes.map((n) => n.pod)).size },
    { label: 'Orphans', value: view.orphans.size },
  ]

  return (
    <div className="ks-page ks-graph">
      <h1 className="ks-page__title">Graph</h1>
      <p className="ks-page__dek">
        Every typed link between the documents you can see, clustered by pod. Drag to pan, scroll to zoom, click a node to inspect it and double-click to open it.
      </p>

      <dl className="ks-kpis" aria-label="Graph totals">
        {kpis.map((k) => (
          <div key={k.label} className="ks-kpi" data-testid={`kpi-${k.label.toLowerCase()}`}>
            <dt className="ks-kpi__label">{k.label}</dt>
            <dd className="ks-kpi__value" data-metric>
              {k.value.toLocaleString()}
            </dd>
          </div>
        ))}
      </dl>
      {data.truncated ? (
        <p className="ks-graph__note ks-dim" role="status">
          Showing the {data.nodes.length.toLocaleString()} most-linked of {data.total_nodes.toLocaleString()} documents.
        </p>
      ) : null}

      <div className="ks-graph__controls">
        <form className="ks-graph__search" onSubmit={onSearch} role="search">
          <label className="ks-visually-hidden" htmlFor="ks-graph-search">
            Find a node
          </label>
          <input id="ks-graph-search" className="ks-input" type="search" placeholder="Find a node by title or URI" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="submit" className="ks-btn">
            Find
          </button>
          {searchMiss ? (
            <span className="ks-dim" role="status">
              No node matches “{searchMiss}”.
            </span>
          ) : null}
        </form>

        <div className="ks-graph__row">
          <div className="ks-segmented" role="group" aria-label="Lane">
            {LANES.map((l) => (
              <button key={l} type="button" aria-pressed={lane === l} onClick={() => setLane(l)}>
                {l === 'all' ? 'All lanes' : l}
              </button>
            ))}
          </div>
          <div className="ks-graph__toggles" role="group" aria-label="Orphans">
            <button type="button" className="ks-graph__toggle" aria-pressed={showOrphans} onClick={() => setShowOrphans((v) => !v)}>
              Show orphans
            </button>
            <button type="button" className="ks-graph__toggle" aria-pressed={highlightOrphans} onClick={() => setHighlightOrphans((v) => !v)} data-testid="highlight-orphans">
              Highlight orphans
            </button>
          </div>
        </div>

        <div className="ks-graph__toggles" role="group" aria-label="Edge kinds">
          {EDGE_KINDS.map((k) => (
            <button key={k} type="button" className="ks-graph__toggle" aria-pressed={kinds.has(k)} onClick={() => setKinds((s) => toggle(s, k))} data-kind={k}>
              <EdgeSample kind={k} />
              {EDGE_STYLE[k].label}
            </button>
          ))}
        </div>

        <div className="ks-graph__toggles" role="group" aria-label="Pods">
          <button type="button" className="ks-graph__toggle" aria-pressed={pods.size === 0} onClick={() => setPods(new Set())}>
            All pods
          </button>
          {allPods.map((slug) => (
            <button key={slug} type="button" className="ks-graph__toggle" aria-pressed={pods.has(slug)} onClick={() => setPods((s) => toggle(s, slug))} data-testid="pod-filter">
              <span className="ks-graph__swatch" style={{ background: `var(${podColors.get(slug)})` }} aria-hidden="true" />
              {label(slug)}
            </button>
          ))}
        </div>
      </div>

      <div className="ks-graph__stage">
        <div className="ks-graph__viewport">
          <LinkGraphCanvas
            nodes={view.nodes}
            edges={view.edges}
            podColors={podColors}
            selected={selected}
            highlight={highlight}
            orphans={view.orphans}
            highlightOrphans={highlightOrphans}
            hubs={hubs}
            focus={focus}
            onSelect={(uri) => select(uri)}
            onOpen={(uri) => router.push(docHref(uri))}
            apiRef={api}
          />
          <div className="ks-graph__zoom" role="group" aria-label="Zoom">
            <button type="button" className="ks-btn" aria-label="Zoom in" onClick={() => api.current?.zoomIn()}>
              +
            </button>
            <button type="button" className="ks-btn" aria-label="Zoom out" onClick={() => api.current?.zoomOut()}>
              −
            </button>
            <button type="button" className="ks-btn" onClick={() => api.current?.fit()}>
              Fit
            </button>
          </div>
        </div>

        <aside className="ks-card ks-graph__inspector" aria-label="Inspector" data-testid="graph-inspector">
          {node ? (
            <Inspector node={node} label={label} edges={data.edges} byUri={byUri} docHref={docHref} editHref={(u) => href(`/edit/${uriSegments(u).join('/')}`)} onPick={(u) => select(u, true)} onClose={() => select(null)} />
          ) : (
            <Legend pods={allPods} podColors={podColors} label={label} />
          )}
        </aside>
      </div>
    </div>
  )
}

function Legend({ pods, podColors, label }: { pods: readonly string[]; podColors: ReadonlyMap<string, string>; label: (s: string) => string }) {
  return (
    <div className="ks-graph__legend">
      <h2 className="ks-card__title">Legend</h2>
      <p className="ks-dim">Click a node to inspect it. Bigger nodes have more links; the most linked are labelled.</p>
      <ul>
        {pods.map((slug) => (
          <li key={slug}>
            <span className="ks-graph__swatch" style={{ background: `var(${podColors.get(slug)})` }} aria-hidden="true" />
            {label(slug)}
          </li>
        ))}
      </ul>
      <ul>
        {EDGE_KINDS.map((k) => (
          <li key={k}>
            <EdgeSample kind={k} />
            {EDGE_STYLE[k].label}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Inspector({
  node,
  label,
  edges,
  byUri,
  docHref,
  editHref,
  onPick,
  onClose,
}: {
  node: KbVaultGraphNode
  label: (s: string) => string
  edges: KbVaultGraphResponse['edges']
  byUri: ReadonlyMap<string, KbVaultGraphNode>
  docHref: (uri: string) => string
  editHref: (uri: string) => string
  onPick: (uri: string) => void
  onClose: () => void
}) {
  const inbound = edges.filter((e) => e.dst_uri === node.uri && e.src_uri !== node.uri).map((e) => ({ uri: e.src_uri, kind: e.kind }))
  const outbound = edges.filter((e) => e.src_uri === node.uri && e.dst_uri !== node.uri).map((e) => ({ uri: e.dst_uri, kind: e.kind }))
  const list = (title: string, items: { uri: string; kind: EdgeKindValue }[]) => (
    <section>
      <h3 className="ks-graph__subhead">
        {title} <span className="ks-graph__count">{items.length}</span>
      </h3>
      {items.length === 0 ? (
        <p className="ks-dim">None</p>
      ) : (
        <ul className="ks-graph__neighbors">
          {items.map((i) => (
            <li key={`${i.kind}:${i.uri}`}>
              <button type="button" className="ks-graph__neighbor" onClick={() => onPick(i.uri)} title={i.uri}>
                {byUri.get(i.uri)?.title ?? i.uri}
              </button>
              <span className="ks-dim">{EDGE_STYLE[i.kind].label.toLowerCase()}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
  return (
    <div className="ks-graph__detail">
      <div className="ks-graph__detail-head">
        <h2 className="ks-graph__detail-title">{node.title}</h2>
        <button type="button" className="ks-btn" onClick={onClose} aria-label="Close inspector">
          ×
        </button>
      </div>
      <p className="ks-mono ks-dim ks-graph__uri">{node.uri}</p>
      <div className="ks-chips">
        <Chip label="pod" value={label(node.pod)} tone="accent" />
        <LifecycleChip lifecycle={node.lifecycle} withLabel />
        <Chip label="lane" value={node.lane} />
        <Chip label="type" value={node.doc_type} />
      </div>
      <dl className="ks-kpis ks-kpis--compact">
        <div className="ks-kpi">
          <dt className="ks-kpi__label">Inbound</dt>
          <dd className="ks-kpi__value">{node.inbound_count.toLocaleString()}</dd>
        </div>
        <div className="ks-kpi">
          <dt className="ks-kpi__label">Outbound</dt>
          <dd className="ks-kpi__value">{node.outbound_count.toLocaleString()}</dd>
        </div>
      </dl>
      <div className="ks-graph__actions">
        <Link className="ks-btn ks-btn--primary" href={docHref(node.uri)} data-testid="inspector-open">
          Open in Reader
        </Link>
        <Link className="ks-btn" href={editHref(node.uri)}>
          Edit
        </Link>
      </div>
      {list('Backlinks', inbound)}
      {list('Outbound', outbound)}
    </div>
  )
}
