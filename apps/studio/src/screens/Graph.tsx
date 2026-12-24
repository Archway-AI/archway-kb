'use client'

import { useMemo, useRef, useState, type FormEvent } from 'react'
import { EDGE_KINDS } from '@archwayai/kb-contract'
import { Chip, LifecycleChip } from '../components/Chips.tsx'
import { DocPicker } from '../components/DocPicker.tsx'
import { GraphSvg } from '../components/GraphSvg.tsx'
import { LinkGraphCanvas, type GraphCanvasApi, type GraphFocus } from '../components/LinkGraphCanvas.tsx'
import { ListTwin } from '../components/ListTwin.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import type { KbClient } from '../kb/client.ts'
import { StudioLink, useAsync, useDocIndex, useKb, usePodScope, useStudioLocation, useStudioNavigate, withQuery, type DocIndex } from '../kb/context.tsx'
import type { EdgeKindValue, KbDocIndexRow, KbVaultGraphNode, KbVaultGraphResponse } from '../kb/gaps.ts'
import { ALL_EDGE_KINDS, EDGE_STYLE, assignPodColors, degree, filterGraph, findNode, hubUris, neighborsOf, type LaneFilter } from '../kb/graph.ts'
import {
  GRAPH_MODES,
  impactView,
  lineageView,
  neighbourhoodView,
  overviewView,
  parseSet,
  pathView,
  type GNode,
  type GraphMode,
  type GraphViewModel,
  type HighlightSet,
  type LineageDoc,
  type OverviewGroup,
  type ViewNode,
} from '../kb/graph-views.ts'
import { MOBILE_QUERY, useMediaQuery } from '../kb/media.ts'
import { METRIC_DEFS } from '../kb/metrics.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import { useUrlState } from '../kb/url-state.ts'
import { inLifecycleTab } from './Library.tsx'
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

export type GraphTab = GraphMode | 'cluster'
const TABS: readonly { id: GraphTab; label: string }[] = [...GRAPH_MODES.map((m) => ({ id: m.id, label: m.label })), { id: 'cluster', label: 'Cluster map' }]
const isTab = (v: string): v is GraphTab => TABS.some((t) => t.id === v)
const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
const editHref = (uri: string) => `/edit/${uriSegments(uri).join('/')}`

export interface SetMembers {
  uris: ReadonlySet<string>
  /** `Health · Zombie Active` */
  label: string
  back: { href: string; label: string }
}

/** The documents a `?set=` names: a Health queue in the pod scope, or Library filters. */
export function setMembers(set: HighlightSet, rows: readonly KbDocIndexRow[], now: number, orphanUris: ReadonlySet<string> | undefined, pod: string | null): SetMembers | null {
  if (set.source === 'queue') {
    const def = METRIC_DEFS.find((m) => m.id === set.queue)
    if (!def) return null
    const scoped = pod ? rows.filter((r) => podOf(r.uri) === pod) : rows
    const found = def.rows(scoped, now, { orphanUris }) ?? []
    const q = new URLSearchParams({ queue: def.id, ...(pod ? { pod } : {}) })
    return { uris: new Set(found.map((r) => r.uri)), label: `Health · ${def.label}`, back: { href: `/health?${q.toString()}`, label: 'Back to Health' } }
  }
  const f = set.filters
  const found = rows.filter((r) => (!f.pod || podOf(r.uri) === f.pod) && (!f.lane || r.document.lane === f.lane) && (!f.type || r.document.type === f.type) && (!f.lifecycle || inLifecycleTab(r, f.lifecycle)))
  const parts = Object.entries(f).map(([k, v]) => `${k} ${v}`)
  const q = new URLSearchParams(f)
  return { uris: new Set(found.map((r) => r.uri)), label: `Library${parts.length ? ` · ${parts.join(', ')}` : ''}`, back: { href: `/library${q.size ? `?${q.toString()}` : ''}`, label: 'Back to Library' } }
}

/** `focus` is for embedding hosts that pass a view rather than a query; `?focus=` wins. */
export function GraphScreen({ focus }: { focus?: string } = {}) {
  const { client } = useKb()
  const graph = useAsync(() => client.vaultGraph({ includeUnresolved: true }), 'vault-graph:unresolved', { keep: true })
  const labels = useAsync(() => loadPodLabels(client), 'pod-labels')
  const index = useDocIndex()
  if (graph.status === 'loading') return <Loading label="Loading the link graph…" />
  if (graph.status === 'error') return <ErrorState error={graph.error} onRetry={graph.reload} />
  return <Graph data={graph.data} labels={labels.status === 'ready' ? labels.data : new Map()} index={index.status === 'ready' ? index.data : null} initialFocus={focus ?? null} />
}

function EdgeSample({ kind }: { kind: EdgeKindValue }) {
  const s = EDGE_STYLE[kind]
  return (
    <svg className="ks-graph__edge-sample" viewBox="0 0 24 8" width="24" height="8" aria-hidden="true">
      <line x1="1" y1="4" x2="18" y2="4" strokeWidth={s.width + 0.4} strokeDasharray={s.dash.length ? s.dash.join(' ') : undefined} />
      <path d="M17,1 L23,4 L17,7 z" />
    </svg>
  )
}

function Graph({ data, labels, index, initialFocus }: { data: KbVaultGraphResponse; labels: ReadonlyMap<string, string>; index: DocIndex | null; initialFocus: string | null }) {
  const { search } = useStudioLocation()
  const [url, setUrl] = useUrlState({ mode: '', view: '', focus: '', from: '', to: '', depth: '2', group: 'pods', set: '' })
  const mobile = useMediaQuery(MOBILE_QUERY)
  const { podScope } = usePodScope()
  const [now] = useState(Date.now)
  const [inspect, setInspect] = useState(false)
  const focus = url.focus || initialFocus
  const tab: GraphTab = isTab(url.mode) ? url.mode : focus ? 'neighbourhood' : 'overview'
  const view = url.view === 'graph' || url.view === 'list' ? url.view : mobile ? 'list' : 'graph'

  const allPods = useMemo(() => [...new Set(data.nodes.map((n) => n.pod))].sort(), [data])
  const podColors = useMemo(() => assignPodColors(allPods), [allPods])
  const byUri = useMemo(() => new Map(data.nodes.map((n) => [n.uri, n])), [data])
  const orphanUris = useMemo(() => new Set(data.nodes.filter((n) => degree(n) === 0).map((n) => n.uri)), [data])
  const label = (slug: string) => labels.get(slug) ?? slug

  const set = useMemo(() => parseSet(url.set), [url.set])
  const pod = podScope && index?.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const members = useMemo(() => (set && index ? setMembers(set, index.rows, now, orphanUris, pod) : null), [set, index, now, orphanUris, pod])
  const inSet = members?.uris ?? null
  const dimmed = (n: ViewNode) => {
    if (!inSet) return false
    if (n.kind === 'group') return !(n.members ?? []).some((u) => inSet.has(u))
    return n.uri !== null && !inSet.has(n.uri)
  }

  const focusNode: GNode | null = focus ? (byUri.get(focus) ?? (index?.byUri.get(focus) ? { uri: focus, title: index.byUri.get(focus)?.document.title ?? focus } : null)) : null
  const refocus = (uri: string, mode: GraphTab = tab === 'path' || tab === 'overview' || tab === 'cluster' ? 'neighbourhood' : tab) => withQuery('/graph', new URLSearchParams(search), { mode, focus: uri })
  const hrefFor = (n: ViewNode) => {
    if (n.kind === 'group') return null
    return n.uri ? refocus(n.uri) : null
  }

  const totals = `${data.nodes.length.toLocaleString()} nodes · ${data.edges.length.toLocaleString()} edges · ${allPods.length.toLocaleString()} pods · ${orphanUris.size.toLocaleString()} orphans`
  const question = tab === 'cluster' ? 'Which pods hold what, and do their links stay inside the lines?' : (GRAPH_MODES.find((m) => m.id === tab)?.question ?? '')

  return (
    <div className="ks-page ks-graph" data-tab={tab}>
      <h1 className="ks-page__title">Graph</h1>
      <p className="ks-page__dek">{question}</p>
      <p className="ks-graph__totals ks-muted" data-testid="graph-totals">
        <span data-metric>{totals}</span>
        {data.truncated ? <span className="ks-dim"> · showing the {data.nodes.length.toLocaleString()} most-linked of {data.total_nodes.toLocaleString()}</span> : null}
      </p>

      {members ? (
        <div className="ks-notice ks-graph__set" role="status" data-testid="set-banner" data-size={members.uris.size}>
          <span>
            Highlighting <strong data-metric>{members.uris.size.toLocaleString()}</strong> doc{members.uris.size === 1 ? '' : 's'} from {members.label}
          </span>
          <StudioLink href={members.back.href} data-testid="set-back">
            {members.back.label}
          </StudioLink>
          <button type="button" className="ks-btn ks-btn--ghost" onClick={() => setUrl({ set: null })} data-testid="set-clear">
            Clear highlight
          </button>
        </div>
      ) : null}

      <UnderlineTabs
        label="Graph question"
        tabs={TABS.map((t) => ({ id: t.id, label: t.label, testId: `graph-mode-${t.id}` }))}
        value={tab}
        onChange={(id) => {
          setInspect(false)
          setUrl({ mode: id })
        }}
      />

      {tab === 'cluster' ? (
        <ClusterMap data={data} podColors={podColors} label={label} highlightSet={inSet} initialFocus={focus} view={view} onView={(v) => setUrl({ view: v })} />
      ) : (
        <>
          <div className="ks-graph__toolbar">
            {tab === 'path' ? (
              index ? (
                <>
                  <DocPicker rows={index.rows} value={url.from || null} onPick={(u) => setUrl({ from: u })} label="From" testId="path-from" />
                  <DocPicker rows={index.rows} value={url.to || null} onPick={(u) => setUrl({ to: u })} label="To" testId="path-to" />
                </>
              ) : null
            ) : tab !== 'overview' && index ? (
              <DocPicker rows={index.rows} value={focus} onPick={(u) => setUrl({ focus: u })} label="Document" placeholder="Find a document to centre on" testId="focus-picker" />
            ) : null}
            {tab === 'impact' ? <Segmented label="Depth" value={url.depth === '3' ? '3' : '2'} onChange={(d) => setUrl({ depth: d })} options={[{ id: '2', label: 'Depth 2' }, { id: '3', label: 'Depth 3' }]} testId="impact-depth" /> : null}
            {tab === 'overview' ? <Segmented<OverviewGroup> label="Group by" value={url.group === 'types' ? 'types' : 'pods'} onChange={(g) => setUrl({ group: g })} options={[{ id: 'pods', label: 'Pods' }, { id: 'types', label: 'Types' }]} testId="overview-group" /> : null}
            <span className="ks-graph__spacer" />
            <Segmented label="View" value={view} onChange={(v) => setUrl({ view: v })} options={[{ id: 'graph', label: mobile ? 'Show graph' : 'Graph' }, { id: 'list', label: 'List' }]} testId="graph-view" />
            <LegendPill pods={allPods} podColors={podColors} label={label} />
          </div>

          <QuestionStage
            tab={tab}
            data={data}
            index={index}
            byUri={byUri}
            focusNode={focusNode}
            from={url.from || null}
            to={url.to || null}
            depth={url.depth === '3' ? 3 : 2}
            group={url.group === 'types' ? 'types' : 'pods'}
            label={label}
            view={view}
            hrefFor={hrefFor}
            dimmed={dimmed}
            inSet={inSet}
            podColors={podColors}
            inspect={inspect}
            onInspect={setInspect}
            onPickFocus={(u) => setUrl({ focus: u })}
          />
        </>
      )}
    </div>
  )
}

function QuestionStage(props: {
  tab: GraphMode
  data: KbVaultGraphResponse
  index: DocIndex | null
  byUri: ReadonlyMap<string, KbVaultGraphNode>
  focusNode: GNode | null
  from: string | null
  to: string | null
  depth: number
  group: OverviewGroup
  label: (slug: string) => string
  view: 'graph' | 'list'
  hrefFor: (n: ViewNode) => string | null
  dimmed: (n: ViewNode) => boolean
  inSet: ReadonlySet<string> | null
  podColors: ReadonlyMap<string, string>
  inspect: boolean
  onInspect: (on: boolean) => void
  onPickFocus: (uri: string) => void
}) {
  const { tab, data, index, byUri, focusNode, label } = props
  const [expanded, setExpanded] = useState<{ focus: string | null; sectors: ReadonlySet<string> }>({ focus: null, sectors: new Set() })
  const sectors = expanded.focus === focusNode?.uri ? expanded.sectors : new Set<string>()
  const lineageDocs = useMemo(
    () =>
      new Map<string, LineageDoc>(
        (index?.rows ?? []).map((r) => [r.document.id, { id: r.document.id, uri: r.uri, title: r.document.title, supersedes: r.document.supersedes, superseded_by: r.document.superseded_by, valid_from: r.document.valid_from, lifecycle: r.document.lifecycle }]),
      ),
    [index],
  )

  if (tab === 'impact') return focusNode ? <ImpactStage {...props} focusNode={focusNode} /> : <PickFirst data={data} onPick={props.onPickFocus} />
  if (tab !== 'overview' && tab !== 'path' && !focusNode) return <PickFirst data={data} onPick={props.onPickFocus} />

  // A capped vault graph only holds the most-linked nodes: a known document outside them has no edges here.
  const outsideLoaded = (uri: string | null | undefined) => !!uri && data.truncated && !byUri.has(uri) && !!index?.byUri.has(uri)
  if ((tab === 'neighbourhood' && outsideLoaded(focusNode?.uri)) || (tab === 'path' && (outsideLoaded(props.from) || outsideLoaded(props.to)))) return <OutsideLoadedNotice />

  let model: GraphViewModel | null = null
  if (tab === 'neighbourhood' && focusNode) model = neighbourhoodView({ focus: focusNode, byUri, edges: data.edges, ghosts: data.unresolved ?? [], expanded: sectors })
  else if (tab === 'lineage' && focusNode) {
    const id = byUri.get(focusNode.uri)?.id ?? index?.byUri.get(focusNode.uri)?.document.id
    model = id ? lineageView(id, lineageDocs) : null
  } else if (tab === 'path') {
    const a = props.from ? byUri.get(props.from) : undefined
    const b = props.to ? byUri.get(props.to) : undefined
    if (!a || !b) return <p className="ks-card ks-dim ks-graph__prompt">Pick a From and a To document to see up to three shortest routes between them.</p>
    model = pathView({ from: a, to: b, byUri, edges: data.edges })
  } else if (tab === 'overview') model = overviewView({ nodes: data.nodes, edges: data.edges, group: props.group, labelOf: props.group === 'pods' ? label : (k) => k })
  if (!model) return <p className="ks-card ks-dim">This document is outside your view.</p>
  return (
    <ModelStage
      {...props}
      model={model}
      onExpand={(s) => setExpanded({ focus: focusNode?.uri ?? null, sectors: new Set([...sectors, s]) })}
      groupHref={(k) => (props.group === 'pods' ? `/library?pod=${encodeURIComponent(k)}` : `/library?type=${encodeURIComponent(k)}`)}
    />
  )
}

function OutsideLoadedNotice() {
  return (
    <p className="ks-card ks-dim ks-graph__prompt" data-testid="graph-outside-loaded">
      This document is outside the 2,000 most-linked nodes currently loaded in the vault graph.
    </p>
  )
}

function ImpactStage(props: Parameters<typeof QuestionStage>[0] & { focusNode: GNode }) {
  const { client } = useKb()
  const id = props.byUri.get(props.focusNode.uri)?.id ?? props.index?.byUri.get(props.focusNode.uri)?.document.id ?? ''
  const graph = useAsync(() => client.documentGraph(id, props.depth), `impact:${id}:${props.depth}`)
  if (graph.status === 'loading') return <Loading label="Tracing dependents…" />
  if (graph.status === 'error') return <ErrorState error={graph.error} onRetry={graph.reload} />
  const byUri = new Map<string, GNode>(graph.data.nodes.map((n) => [n.uri, n]))
  const model = impactView({ focus: props.focusNode, byUri, edges: graph.data.edges, depth: props.depth })
  return <ModelStage {...props} model={model} />
}

function ModelStage({
  model,
  view,
  hrefFor,
  dimmed,
  inSet,
  podColors,
  focusNode,
  byUri,
  data,
  label,
  inspect,
  onInspect,
  onPickFocus,
  onExpand,
  groupHref,
}: Parameters<typeof QuestionStage>[0] & { model: GraphViewModel; onExpand?: (sector: string) => void; groupHref?: (key: string) => string }) {
  const inspected = inspect && focusNode ? byUri.get(focusNode.uri) : undefined
  const overflowTotal = model.overflow.reduce((s, o) => s + o.count, 0)
  return (
    <>
      {model.warnings.length > 0 ? (
        <ul className="ks-graph__warnings" data-testid="graph-warnings">
          {model.warnings.map((w) => (
            <li key={w.text} className="ks-graph__warning" data-kind={w.kind}>
              <span aria-hidden="true">⚠</span> {w.text}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="ks-graph__stage" data-inspector={inspected ? 'open' : 'closed'}>
        <div className="ks-graph__viewport" data-testid="graph-viewport" data-view={view} data-set-size={inSet?.size ?? ''}>
          {model.empty ? <p className="ks-dim ks-graph__empty">{model.empty}</p> : null}
          {view === 'list' ? (
            <ListTwin model={model.listModel} dim={inSet ? (u) => !inSet.has(u) : undefined} groupHref={groupHref} />
          ) : model.empty && model.nodes.length <= 1 ? null : (
            <div className="ks-graph__svg-wrap">
              <GraphSvg model={model} hrefFor={hrefFor} podColors={podColors} podOf={(u) => podOf(u)} dimmed={dimmed} onExpand={onExpand} onFocusNode={focusNode ? () => onInspect(!inspect) : undefined} />
            </div>
          )}
          {view === 'graph' && overflowTotal > 0 ? (
            <p className="ks-dim ks-graph__note" data-testid="graph-overflow">
              {overflowTotal.toLocaleString()} more not drawn. Use <strong>+N more</strong> to open a sector, or switch to List for every row.
            </p>
          ) : null}
        </div>
        {inspected ? (
          <aside className="ks-card ks-graph__inspector" aria-label="Inspector" data-testid="graph-inspector">
            <Inspector node={inspected} label={label} edges={data.edges} byUri={byUri} onPick={onPickFocus} onClose={() => onInspect(false)} />
          </aside>
        ) : null}
      </div>
    </>
  )
}

/** A mode that needs a document, with none chosen: offer the most-linked ones. */
function PickFirst({ data, onPick }: { data: KbVaultGraphResponse; onPick: (uri: string) => void }) {
  const top = [...data.nodes].sort((a, b) => degree(b) - degree(a) || a.uri.localeCompare(b.uri)).slice(0, 6)
  return (
    <div className="ks-card ks-graph__prompt" data-testid="graph-pick-first">
      <p className="ks-dim">Pick a document to centre on, or start from one of the most linked:</p>
      <ul className="ks-graph__quick">
        {top.map((n) => (
          <li key={n.uri}>
            <button type="button" className="ks-graph__toggle" onClick={() => onPick(n.uri)}>
              {n.title}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function LegendPill({ pods, podColors, label }: { pods: readonly string[]; podColors: ReadonlyMap<string, string>; label: (s: string) => string }) {
  return (
    <details className="ks-graph__legend-pill" data-testid="graph-legend">
      <summary>Legend</summary>
      <div className="ks-graph__legend">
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
          <li>
            <svg className="ks-graph__edge-sample" viewBox="0 0 24 12" width="24" height="12" aria-hidden="true">
              <circle cx="12" cy="6" r="4.5" fill="none" strokeDasharray="2 2" />
            </svg>
            Unresolved link (ghost)
          </li>
        </ul>
      </div>
    </details>
  )
}

const LANES: readonly LaneFilter[] = ['all', 'law', 'evidence']

/** The pod-cluster force map: proves pod isolation at a glance. */
function ClusterMap({
  data,
  podColors,
  label,
  highlightSet,
  initialFocus,
  view,
  onView,
}: {
  data: KbVaultGraphResponse
  podColors: ReadonlyMap<string, string>
  label: (slug: string) => string
  highlightSet: ReadonlySet<string> | null
  initialFocus: string | null
  view: 'graph' | 'list'
  onView: (v: 'graph' | 'list') => void
}) {
  const navigate = useStudioNavigate()
  const mobile = useMediaQuery(MOBILE_QUERY)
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
  const filtered = useMemo(() => filterGraph(data.nodes, data.edges, { pods, lane, kinds, showOrphans }), [data, pods, lane, kinds, showOrphans])
  const hubs = useMemo(() => hubUris(filtered.nodes), [filtered])
  const byUri = useMemo(() => new Map(data.nodes.map((n) => [n.uri, n])), [data])
  const highlight = useMemo(() => (selected ? new Set([selected, ...neighborsOf(filtered.edges, selected)]) : highlightSet), [selected, filtered, highlightSet])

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
    const hit = findNode(filtered.nodes, query)
    setSearchMiss(hit ? null : query.trim() || null)
    if (hit) select(hit.uri, true)
  }
  const node = selected ? byUri.get(selected) : undefined

  return (
    <>
      <div className="ks-graph__controls">
        <div className="ks-graph__toolbar">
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
          <span className="ks-graph__spacer" />
          <Segmented label="View" value={view} onChange={onView} options={[{ id: 'graph', label: mobile ? 'Show graph' : 'Graph' }, { id: 'list', label: 'List' }]} testId="graph-view" />
          <LegendPill pods={allPods} podColors={podColors} label={label} />
        </div>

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

      <div className="ks-graph__stage" data-inspector={node ? 'open' : 'closed'}>
        <div className="ks-graph__viewport" data-testid="graph-viewport" data-view={view} data-set-size={highlightSet?.size ?? ''}>
          {view === 'list' ? (
            <ClusterList nodes={filtered.nodes} orphans={filtered.orphans} label={label} highlightSet={highlightSet} />
          ) : (
            <>
              <LinkGraphCanvas
                nodes={filtered.nodes}
                edges={filtered.edges}
                podColors={podColors}
                selected={selected}
                highlight={highlight}
                orphans={filtered.orphans}
                highlightOrphans={highlightOrphans}
                hubs={hubs}
                focus={focus}
                onSelect={(uri) => select(uri)}
                onOpen={(uri) => navigate(docHref(uri))}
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
            </>
          )}
        </div>
        {node ? (
          <aside className="ks-card ks-graph__inspector" aria-label="Inspector" data-testid="graph-inspector">
            <Inspector node={node} label={label} edges={data.edges} byUri={byUri} onPick={(u) => select(u, true)} onClose={() => select(null)} />
          </aside>
        ) : null}
      </div>
    </>
  )
}

const TOP_PER_POD = 10

/** The cluster map's twin: the most-linked documents in each pod, then every orphan. */
export function ClusterList({ nodes, orphans, label, highlightSet }: { nodes: readonly KbVaultGraphNode[]; orphans: ReadonlySet<string>; label: (slug: string) => string; highlightSet: ReadonlySet<string> | null }) {
  const pods = [...new Set(nodes.map((n) => n.pod))].sort()
  const orphanNodes = nodes.filter((n) => orphans.has(n.uri)).sort((a, b) => a.title.localeCompare(b.title))
  const dim = (uri: string) => (highlightSet && !highlightSet.has(uri) ? 'true' : undefined)
  return (
    <div className="ks-twin" data-testid="list-twin" data-kind="cluster">
      {pods.map((pod) => {
        const inPod = nodes.filter((n) => n.pod === pod)
        const top = [...inPod].sort((a, b) => degree(b) - degree(a) || a.uri.localeCompare(b.uri)).slice(0, TOP_PER_POD)
        return (
          <table key={pod} className="ks-twin__table">
            <caption>
              {label(pod)} · <span data-metric>{inPod.length.toLocaleString()}</span> documents, most linked first
            </caption>
            <thead>
              <tr>
                <th scope="col">Document</th>
                <th scope="col">In</th>
                <th scope="col">Out</th>
              </tr>
            </thead>
            <tbody>
              {top.map((n) => (
                <tr key={n.uri}>
                  <th scope="row">
                    <StudioLink href={docHref(n.uri)} data-dim={dim(n.uri)} data-testid="twin-link">
                      {n.title}
                    </StudioLink>
                  </th>
                  <td className="ks-twin__num" data-metric>
                    {n.inbound_count}
                  </td>
                  <td className="ks-twin__num" data-metric>
                    {n.outbound_count}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      })}
      <details className="ks-twin__orphans">
        <summary>
          Orphans · <span data-metric>{orphanNodes.length.toLocaleString()}</span>
        </summary>
        <ul>
          {orphanNodes.slice(0, 200).map((n) => (
            <li key={n.uri}>
              <StudioLink href={docHref(n.uri)} data-dim={dim(n.uri)}>
                {n.title}
              </StudioLink>
            </li>
          ))}
          {orphanNodes.length > 200 ? <li className="ks-dim">{(orphanNodes.length - 200).toLocaleString()} more</li> : null}
        </ul>
      </details>
    </div>
  )
}

function Inspector({
  node,
  label,
  edges,
  byUri,
  onPick,
  onClose,
}: {
  node: KbVaultGraphNode
  label: (s: string) => string
  edges: KbVaultGraphResponse['edges']
  byUri: ReadonlyMap<string, KbVaultGraphNode>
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
      <p className="ks-graph__degree ks-muted">
        <span data-metric>{node.inbound_count.toLocaleString()}</span> in · <span data-metric>{node.outbound_count.toLocaleString()}</span> out
      </p>
      <div className="ks-graph__actions">
        <StudioLink className="ks-btn ks-btn--primary" href={docHref(node.uri)} data-testid="inspector-open">
          Open in Reader
        </StudioLink>
        <StudioLink className="ks-btn" href={editHref(node.uri)}>
          Edit
        </StudioLink>
      </div>
      {list('Backlinks', inbound)}
      {list('Outbound', outbound)}
    </div>
  )
}
