'use client'

import { Search } from 'lucide-react'
import { Disclosure, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SidePanel } from '@archwayai/ui/ui'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { LifecycleChip } from '../components/Chips.tsx'
import { DocPicker } from '../components/DocPicker.tsx'
import { GraphSvg } from '../components/GraphSvg.tsx'
import { LinkGraphCanvas, type GraphCanvasApi, type GraphFocus } from '../components/LinkGraphCanvas.tsx'
import { ListTwin } from '../components/ListTwin.tsx'
import { ScopeSwitcher } from '../components/StudioShell.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import type { KbClient } from '../kb/client.ts'
import { StudioLink, useAsync, useDocIndex, useKb, usePodScope, useStudioLocation, useStudioNavigate, withQuery, type DocIndex } from '../kb/context.tsx'
import type { EdgeKindValue, KbDocIndexRow, KbVaultGraphNode, KbVaultGraphResponse } from '../kb/gaps.ts'
import { ALL_EDGE_KINDS, EDGE_STYLE, degree, filterGraph, findNode, hubUris, neighborsOf, type LaneFilter } from '../kb/graph.ts'
import {
  GRAPH_MODES,
  linkVerb,
  impactView,
  lineageView,
  neighbourhoodView,
  overviewView,
  phoneGraph,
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
import { podOf, readablePath, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import { useUrlState } from '../kb/url-state.ts'
import { useMapSelection } from '../components/OpenInGraph.tsx'
import { inLifecycleTab, filterLibrary } from './Library.tsx'
import { PageActions } from '@archwayai/ui/frame'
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
const isTab = (v: string): v is GraphTab => v === 'cluster' || GRAPH_MODES.some((t) => t.id === v)
const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
const editHref = (uri: string) => `/edit/${uriSegments(uri).join('/')}`

export interface SetMembers {
  uris: ReadonlySet<string>
  /** `Health · Zombie Active` */
  label: string
  detail?: string
  back: { href: string; label: string }
}

/** The documents a `?set=` names: a Health queue in the pod scope, or Library filters. */
export function setMembers(set: HighlightSet, rows: readonly KbDocIndexRow[], now: number, orphanUris: ReadonlySet<string> | undefined, pod: string | null, collectionLabel: (slug: string) => string): SetMembers | null {
  if (set.source === 'queue') {
    const def = METRIC_DEFS.find((m) => m.id === set.queue)
    if (!def) return null
    const scoped = pod ? rows.filter((r) => podOf(r.uri) === pod) : rows
    const found = def.rows(scoped, now, { orphanUris }) ?? []
    const q = new URLSearchParams({ queue: def.id, ...(pod ? { pod } : {}) })
    return { uris: new Set(found.map((r) => r.uri)), label: `Health · ${def.label}`, back: { href: `/health?${q.toString()}`, label: 'Return to Health' } }
  }
  const f = set.filters
  const found = filterLibrary(rows, {
    pod: f.pod ?? null, lane: f.lane ?? '', folder: f.folder ?? '', type: f.type ?? '', sort: 'updated',
  }).filter(r => !f.lifecycle || inLifecycleTab(r, f.lifecycle))
  const parts = Object.entries(f).map(([key, value]) => {
    if (key === 'pod') return collectionLabel(value)
    if (key === 'lane' && value === 'law') return 'Rule'
    if (key === 'folder') return value
    return value.charAt(0).toUpperCase() + value.slice(1)
  })
  const q = new URLSearchParams(f)
  return { uris: new Set(found.map((r) => r.uri)), label: 'Library', detail: parts.join(' · '), back: { href: `/library${q.size ? `?${q.toString()}` : ''}`, label: 'Return to Library' } }
}

/** `focus` is for embedding hosts that pass a view rather than a query; `?focus=` wins. */
export function GraphScreen({ focus }: { focus?: string } = {}) {
  const { client } = useKb()
  const { search } = useStudioLocation()
  const graph = useAsync(() => client.vaultGraph({ includeUnresolved: true }), 'vault-graph:unresolved', { keep: true })
  const labels = useAsync(() => loadPodLabels(client), 'pod-labels')
  const index = useDocIndex()
  if (graph.status === 'loading') return <Loading onRetry={graph.reload} label="Loading the link graph…" />
  if (graph.status === 'error') return search.get('mode') === 'impact'
    ? <DependencyFailure error={graph.error} onRetry={graph.reload} />
    : <ErrorState title="Could not load the map" error={graph.error} onRetry={graph.reload} />
  return <>
    {index.status === 'error' && <ErrorState error={index.error} onRetry={index.reload} />}
    <Graph loadingIndex={index.status === 'loading'} data={graph.data} labels={labels.status === 'ready' ? labels.data : new Map()} index={index.status === 'ready' ? index.data : null} initialFocus={focus ?? null} />
  </>
}

function Graph({ data, labels, index, initialFocus, loadingIndex }: { loadingIndex: boolean; data: KbVaultGraphResponse; labels: ReadonlyMap<string, string>; index: DocIndex | null; initialFocus: string | null }) {
  const { search } = useStudioLocation()
  const [url, setUrl] = useUrlState({ mode: '', view: '', focus: '', from: '', to: '', depth: '2', group: 'pods', set: '', selection: '' })
  const group = url.group === 'collection-type' || url.group === 'types' ? url.group : 'pods'
  const mobile = useMediaQuery(MOBILE_QUERY)
  const { podScope } = usePodScope()
  const [now] = useState(Date.now)
  const [inspect, setInspect] = useState(false)
  const focus = url.focus || initialFocus
  const tab: GraphTab = isTab(url.mode) ? url.mode : focus ? 'neighbourhood' : 'overview'
  const view = url.view === 'graph' || url.view === 'list' ? url.view : mobile ? 'list' : 'graph'

  const set = useMemo(() => parseSet(url.set), [url.set])
  const overview = tab === 'overview' || tab === 'cluster'
  const { byUri, allPods, orphanUris } = useMemo(() => {
    const byUri = new Map<string, KbVaultGraphNode>()
    const pods = new Set<string>()
    const orphanUris = new Set<string>()
    for (const node of data.nodes) {
      byUri.set(node.uri, node)
      pods.add(node.pod)
      if ((overview || set) && degree(node) === 0) orphanUris.add(node.uri)
    }
    return { byUri, allPods: [...pods].sort(), orphanUris }
  }, [data, overview, set])
  const suggestions = useMemo(() => [...byUri.values()]
    .sort((a, b) => degree(b) - degree(a) || a.uri.localeCompare(b.uri))
    .flatMap(node => index?.byUri.get(node.uri) ?? [])
    .slice(0, 8), [byUri, index])
  const label = (slug: string) => labels.get(slug) ?? slug
  const pod = podScope && index?.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const selection = useMapSelection()
  const expired = search.has('selection') && !selection
  const members = useMemo(() => {
    if (!set || !index || expired) return null
    const rows = selection ? index.rows.filter(row => selection.uris.has(row.uri)) : index.rows
    return setMembers(set, rows, now, orphanUris, pod, slug => labels.get(slug) ?? slug)
  }, [set, index, now, orphanUris, pod, selection, expired, labels])
  const inSet = members?.uris ?? null
  const scopeDetail = [members?.detail, selection?.query].filter(Boolean).join(' · ')
  const dimmed = (n: ViewNode) => {
    if(pod && (n.kind==='group'?!(n.members??[]).some(u=>podOf(u)===pod):n.uri && podOf(n.uri)!==pod))return true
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

  const totals = overview && `${data.nodes.length.toLocaleString()} documents · ${data.edges.length.toLocaleString()} links · ${allPods.length.toLocaleString()} collection${allPods.length === 1 ? '' : 's'} · ${orphanUris.size.toLocaleString()} not linked`

  return (
    <div className="ks-page ks-graph" data-tab={tab}>
      <h1 className="ks-page__title">Map</h1>
      <PageActions title="Map"><Segmented label="View" value={view} onChange={(v) => setUrl({ view: v })} options={[{ id: 'graph', label: 'Map' }, { id: 'list', label: 'List' }]} testId="graph-view" /></PageActions>
      {expired && <p role="status">This filtered selection is no longer available. Open the list and select the documents again.</p>}
      <div className="ks-controls">
        <UnderlineTabs
          label="Map view"
          tabs={GRAPH_MODES.map((t) => ({ id: t.id, label: t.label, testId: `graph-mode-${t.id}` }))}
          value={tab === 'cluster' ? 'overview' : tab}
          onChange={(id) => {
            setInspect(false)
            setUrl({ mode: id })
          }}
        />
      </div>
      <div className="ks-controls ks-graph__filters">
        {overview && (
          <Select
            value={tab === 'cluster' ? 'cluster' : group}
            onValueChange={g => setUrl(g === 'cluster' ? { mode: 'cluster' } : { mode: 'overview', group: g })}
          >
            <SelectTrigger aria-label="Group by" className="ks-graph__group">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pods"><span className="ks-dim">Group by</span> Collection</SelectItem>
              <SelectItem value="collection-type"><span className="ks-dim">Group by</span> Collection and type</SelectItem>
              <SelectItem value="types"><span className="ks-dim">Group by</span> Type</SelectItem>
              <SelectItem value="cluster"><span className="ks-dim">Group by</span> Documents</SelectItem>
            </SelectContent>
          </Select>
        )}
        {tab === 'path' ? (
          index ? (
            <>
              <DocPicker podLabel={label} suggestions={suggestions} rows={index.rows} value={url.from || null} onPick={(u) => setUrl({ from: u })} label="From" testId="path-from" />
              <DocPicker podLabel={label} suggestions={suggestions} rows={index.rows} value={url.to || null} onPick={(u) => setUrl({ to: u })} label="To" testId="path-to" />
            </>
          ) : null
        ) : tab !== 'overview' && tab !== 'cluster' && index ? (
          <DocPicker podLabel={label} suggestions={suggestions} rows={index.rows} value={focus} onPick={(u) => setUrl({ focus: u })} label="Document" placeholder="Choose a document" testId="focus-picker" />
        ) : null}
        {tab !== 'cluster' && <ScopeSwitcher />}
        {tab === 'impact' ? <Segmented label="Depth" value={url.depth === '3' ? '3' : '2'} onChange={(d) => setUrl({ depth: d })} options={[{ id: '2', label: 'Depth 2' }, { id: '3', label: 'Depth 3' }]} testId="impact-depth" /> : null}
        {tab !== 'cluster' && <LegendPill pods={allPods} label={label} />}
      </div>
      {overview && <p className="ks-graph__totals ks-muted" data-testid="graph-totals">{totals}</p>}
      {members ? (
        <div className="ks-notice ks-graph__set" data-tone="warning" role="status" data-testid="set-banner" data-size={members.uris.size}>
          <span>
            Highlighting <strong data-metric>{members.uris.size.toLocaleString()}</strong> document{members.uris.size === 1 ? '' : 's'} from {members.label} <span className="ks-muted">{scopeDetail}</span>
          </span>
          <StudioLink href={members.back.href + (selection ? (members.back.href.includes('?') ? '&' : '?') + 'selection=' + selection.key : '')} className="ks-btn" data-testid="set-back">
            {members.back.label}
          </StudioLink>
          <button type="button" className="ks-btn" onClick={() => setUrl({ set: null, selection: null })} data-testid="set-clear">
            Clear highlight
          </button>
        </div>
      ) : null}

      {data.truncated && <p className="ks-dim">Showing the {data.nodes.length.toLocaleString()} most-linked of {data.total_nodes.toLocaleString()} documents.</p>}
      {tab !== 'overview' && tab !== 'cluster' && tab !== 'path' && focus && !focusNode ? (
        <div role="status" className="ks-state ks-empty-result">
          {loadingIndex ? <Loading label="Looking up document" /> : <>
            <Search aria-hidden="true" size={18} />
            <strong>{index ? 'No document in your view at this address' : 'Document index unavailable.'}</strong>
            <span>{label(podOf(focus))} / {readablePath(focus).replaceAll('-', ' ')}</span>
            <button className="ks-btn ks-btn--primary" onClick={() => document.querySelector<HTMLInputElement>('[data-testid=focus-picker-trigger]')?.click()}>Choose a document</button>
          </>}
        </div>
      ) : tab === 'lineage' && !index ? (
        loadingIndex ? <p role="status">Loading history…</p> : null
      ) : tab === 'cluster' ? (
        <ClusterMap data={data} label={label} highlightSet={inSet} initialFocus={focus} view={view} />
      ) : (
        <QuestionStage
          tab={tab}
          data={data}
          index={index}
          byUri={byUri}
          focusNode={focusNode}
          from={url.from || null}
          to={url.to || null}
          depth={url.depth === '3' ? 3 : 2}
          group={group}
          label={label}
          view={view}
          hrefFor={hrefFor}
          dimmed={dimmed}
          inSet={inSet}
          inspect={inspect}
          onInspect={setInspect}
          onPickFocus={(u) => setUrl({ focus: u })}
        />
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
  inspect: boolean
  onInspect: (on: boolean) => void
  onPickFocus: (uri: string) => void
}) {
  const { tab, data, index, byUri, focusNode, label } = props
  const [source, setSource] = useState<string>()
  const narrow = useMediaQuery(MOBILE_QUERY)
  const [expanded, setExpanded] = useState<{ focus: string | null; sectors: ReadonlySet<string> }>({ focus: null, sectors: new Set() })
  const sectors = expanded.focus === focusNode?.uri ? expanded.sectors : new Set<string>()
  const lineageDocs = useMemo(
    () =>
      new Map<string, LineageDoc>(
        (tab === 'lineage' ? index?.rows ?? [] : []).map((r) => [r.document.id, { id: r.document.id, uri: r.uri, title: r.document.title, supersedes: r.document.supersedes, superseded_by: r.document.superseded_by, valid_from: r.document.valid_from, valid_until: r.document.valid_until, lifecycle: r.document.lifecycle }]),
      ),
    [index, tab],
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
    if (!a || !b) return <p className="ks-card ks-dim ks-graph__prompt">Choose two documents to see up to three paths.</p>
    model = pathView({ from: a, to: b, byUri, edges: data.edges, narrow })
  } else if (tab === 'overview') model = overviewView({ nodes: data.nodes, edges: data.edges, group: props.group, labelOf: label, source, narrow })
  if (!model) return <p className="ks-card ks-dim">This document is outside your view.</p>
  return (
    <ModelStage
      {...props}
      model={model}
      onSource={setSource}
      onExpand={(s) => setExpanded({ focus: focusNode?.uri ?? null, sectors: new Set([...sectors, s]) })}
      groupHref={(k) => {
        if (props.group === 'pods') return `/library?pod=${encodeURIComponent(k)}`
        if (props.group === 'types') return `/library?type=${encodeURIComponent(k)}`
        const split = k.indexOf('/')
        return '/library?' + new URLSearchParams({ pod: k.slice(0, split), type: k.slice(split + 1) })
      }}
    />
  )
}

function OutsideLoadedNotice() {
  return (
    <p className="ks-card ks-dim ks-graph__prompt" data-testid="graph-outside-loaded">
      This document is outside the 2,000 most-linked documents currently loaded in the map.
    </p>
  )
}

function DependencyFailure({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return <>
    <p className="ks-graph__totals ks-muted">Unavailable</p>
    <ErrorState title="Could not load dependencies" error={error} onRetry={onRetry} />
    <table className="ks-twin__table">
      <thead><tr><th>Depth</th><th>Document</th><th>Via</th></tr></thead>
      <tbody><tr><td colSpan={3}>Document links unavailable</td></tr></tbody>
    </table>
  </>
}

function ImpactStage(props: Parameters<typeof QuestionStage>[0] & { focusNode: GNode }) {
  const { client } = useKb()
  const id = props.byUri.get(props.focusNode.uri)?.id ?? props.index?.byUri.get(props.focusNode.uri)?.document.id ?? ''
  const graph = useAsync(() => client.documentGraph(id, props.depth), `impact:${id}:${props.depth}`)
  if (graph.status === 'loading') return <Loading onRetry={graph.reload} label="Tracing dependents…" />
  if (graph.status === 'error') return <DependencyFailure error={graph.error} onRetry={graph.reload} />
  const byUri = new Map<string, GNode>(graph.data.nodes.map((n) => [n.uri, n]))
  const model = impactView({ focus: props.focusNode, byUri, edges: graph.data.edges, depth: props.depth })
  return <ModelStage {...props} model={model} />
}

function summary(list: GraphViewModel['listModel'], asList: boolean) {
  const count = (n: number, noun: string) => `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`
  switch (list.kind) {
    case 'neighbourhood': {
      if (asList) return count(list.groups.reduce((n, g) => n + g.rows.length, 0), 'connection')
      const incoming = new Set(list.groups.filter(g => g.side === 'in').flatMap(g => g.rows.filter(r => !r.ghost).map(r => r.uri)))
      const out = list.groups.filter(g => g.side === 'out').reduce((n,g) => n + g.rows.length, 0)
      return `${count(incoming.size, 'document')} link${incoming.size === 1 ? 's' : ''} here, ${count(out, 'link')} go${out === 1 ? 'es' : ''} out`
    }
    case 'impact':
      if (!list.rows.length) return '0 dependents'
      return `${list.rows.filter(r => r.ref && r.depth === 1).length} directly, ${list.rows.filter(r => r.ref && r.depth > 1).length} more through them`
    case 'path': return count(list.routes.length, list.routes.length ? 'short route' : 'route')
    case 'lineage': return count(list.rows.length, 'document') + ' in history'
    case 'overview': return null
  }
}

function ModelStage({
  model: desktop,
  view,
  hrefFor,
  dimmed,
  inSet,
  index,
  focusNode,
  byUri,
  data,
  label,
  inspect,
  onInspect,
  onPickFocus,
  onExpand,
  groupHref,
  onSource,
}: Parameters<typeof QuestionStage>[0] & { model: GraphViewModel; onSource?: (source: string) => void; onExpand?: (sector: string) => void; groupHref?: (key: string) => string }) {
  const model = useMediaQuery(MOBILE_QUERY) ? phoneGraph(desktop) : desktop
  const source = model.listModel.kind === 'overview' ? model.listModel.source : undefined
  const inspected = inspect && focusNode ? byUri.get(focusNode.uri) : undefined
  const overflowTotal = model.overflow.reduce((s, o) => s + o.count, 0)
  return (
    <>
      {model.mode !== 'overview' && <p className="ks-graph__totals ks-muted" data-testid="graph-totals">{summary(model.listModel, view === 'list')}</p>}
      {model.warnings.length > 0 ? (
        <ul className="ks-graph__warnings" data-testid="graph-warnings">
          {model.warnings.map((w) => w.kind === 'outside-view' && w.text.includes(' replaced a document') ? (
            <li key={w.text} className="ks-notice" data-tone="warning" title={w.text}>
              <strong>Earlier version outside your view</strong>
              <span className="ks-muted">The list includes the versions you can open.</span>
            </li>
          ) : (
            <li key={w.text} className="ks-graph__warning" data-kind={w.kind}>
              <span aria-hidden="true">⚠</span> {w.text}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="ks-graph__stage" data-inspector={inspected ? 'open' : 'closed'}>
        <div className="ks-graph__viewport" data-testid="graph-viewport" data-view={view} data-set-size={inSet?.size ?? ''}>
          {view === 'graph' && model.listModel.kind === 'overview' && model.listModel.source && (
            <div className="ks-map-groups" role="group" aria-label="Links from">
              {model.listModel.groups.map(g => (
                <button key={g.key} type="button" aria-pressed={source === g.key} onClick={() => onSource?.(g.key)}>
                  {g.label} <span className="ks-muted">{g.count.toLocaleString()} documents</span>
                </button>
              ))}
            </div>
          )}
          {model.empty && model.mode !== 'impact' && model.mode !== 'path' ? <p className="ks-dim ks-graph__empty">{model.empty}</p> : null}
          {view === 'list' || (model.empty && (model.mode === 'impact' || model.mode === 'path')) ? (
            <ListTwin describe={(uri) => {
              const doc = byUri.get(uri)
              return doc ? [label(doc.pod), doc.lane === 'law' ? 'Rule' : 'Evidence'] : null
            }} model={model.listModel} dim={inSet ? (u) => !inSet.has(u) : undefined} groupHref={groupHref} />
          ) : model.empty && model.nodes.length <= 1 ? null : (
            <div className="ks-graph__svg-wrap" data-source={source} key={source}>
              <GraphSvg model={model} hrefFor={hrefFor} kindOf={uri => {
                const lane = byUri.get(uri)?.lane ?? index?.byUri.get(uri)?.document.lane
                return lane ? lane === 'law' ? 'Rule' : 'Evidence' : undefined
              }} dimmed={dimmed} onExpand={onExpand} onFocusNode={focusNode ? () => onInspect(!inspect) : undefined} />
            </div>
          )}
          {view === 'graph' && model.mode === 'overview' && model.listModel.kind === 'overview' && model.listModel.group !== 'types' && <p className="ks-dim">Dashed lines cross from one collection to another.</p>}
          {view === 'graph' && overflowTotal > 0 ? (
            <p className="ks-dim ks-graph__note" data-testid="graph-overflow">
              {overflowTotal.toLocaleString()} more not drawn. Use <strong>+N more</strong> to open a sector, or switch to List for every row.
            </p>
          ) : null}
        </div>
        {inspected ? (
          <aside style={{display:"contents"}} aria-label="Inspector" data-testid="graph-inspector">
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

function LegendPill({ pods, label }: { pods: readonly string[]; label: (s: string) => string }) {
  return (
    <Disclosure className="ks-graph__legend-pill" data-testid="graph-legend" summary="Legend">
      <div className="ks-graph__legend">
        <h3>Legend</h3>
        <table><tbody>
          <tr><th>Collections</th><td>{pods.map(label).join(' · ')}</td></tr>
          <tr><th>Arrow</th><td>Arrows point along links, or toward dependent documents in Depends on it.</td></tr>
          <tr><th>Dashed link</th><td>Unresolved destination</td></tr>
        </tbody></table>
        <p>Links to · Cites · Based on · Replaces · Governs</p>
        <p>If the map is limited, it shows up to 2,000 of the most-linked documents.</p>
      </div>
    </Disclosure>
  )
}

const LANES: readonly LaneFilter[] = ['all', 'law', 'evidence']

/** The pod-cluster force map: proves pod isolation at a glance. */
function ClusterMap({
  data,
  label,
  highlightSet,
  initialFocus,
  view,
}: {
  data: KbVaultGraphResponse
  label: (slug: string) => string
  highlightSet: ReadonlySet<string> | null
  initialFocus: string | null
  view: 'graph' | 'list'
}) {
  const navigate = useStudioNavigate()
  const {podScope}=usePodScope()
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
  const collection = pods.size === 1 ? [...pods][0] ?? null : pods.size ? null : podScope
  const filtered = useMemo(() => filterGraph(data.nodes, data.edges, { pods: pods.size===1 ? new Set<string>():pods, lane, kinds, showOrphans }), [data, pods, lane, kinds, showOrphans])
  const visible = useMemo(()=>collection?new Set(filtered.nodes.filter(n=>n.pod===collection && (!highlightSet||highlightSet.has(n.uri))).map(n=>n.uri)):highlightSet,[collection,filtered,highlightSet])
  const hubs = useMemo(() => hubUris(filtered.nodes), [filtered])
  const byUri = useMemo(() => new Map(data.nodes.map((n) => [n.uri, n])), [data])
  const sentences = useMemo(() => filtered.edges.map(e =>
    `${byUri.get(e.src_uri)?.title ?? e.src_uri} ${linkVerb[e.kind]} ${byUri.get(e.dst_uri)?.title ?? e.dst_uri}.`
  ).join(' '), [filtered, byUri])
  const highlight = useMemo(() => (selected ? new Set([selected, ...neighborsOf(filtered.edges, selected)]) : highlightSet), [selected, filtered, highlightSet])

  const neighbourhood = useMemo(() => {
    if (!selected || selected !== focus.uri || !highlight || !focus.nonce || !filtered.nodes.some(n => n.uri === selected)) return filtered
    return {
      nodes: filtered.nodes.filter(n => highlight.has(n.uri)),
      edges: filtered.edges.filter(e => highlight.has(e.src_uri) && highlight.has(e.dst_uri)),
    }
  }, [filtered, selected, highlight, focus])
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
        <div className="ks-controls">
          <form className="ks-graph__search" onSubmit={onSearch} role="search">
            <label className="ks-visually-hidden" htmlFor="ks-graph-search">
              Find a document
            </label>
            <Search size={15} aria-hidden />
            <input id="ks-graph-search" className="ks-input" type="search" placeholder="Find a document" value={query} onChange={(e) => setQuery(e.target.value)} />
            <button type="submit" className="ks-btn">
              Find
            </button>
            {searchMiss ? (
              <span className="ks-dim" role="status">
                No document matches “{searchMiss}”.
              </span>
            ) : null}
          </form>
          <span className="ks-graph__spacer" />
          <LegendPill pods={allPods} label={label} />
        </div>

        <div className="ks-graph__row">
          <ScopeSwitcher />
          <div className="ks-graph__toggles" role="group" aria-label="Lane">
            {LANES.map((l) => (
              <button key={l} type="button" className="ks-graph__toggle" aria-pressed={lane === l} onClick={() => setLane(l)}>
                {l === 'all' ? 'All documents' : l === 'law' ? 'Rules' : 'Evidence'}
              </button>
            ))}
          </div>
          <div className="ks-graph__toggles" role="group" aria-label="Not linked">
            <button type="button" className="ks-graph__toggle" aria-pressed={showOrphans} onClick={() => setShowOrphans((v) => !v)}>
              Show unlinked
            </button>
            <button type="button" className="ks-graph__toggle" aria-pressed={highlightOrphans} onClick={() => setHighlightOrphans((v) => !v)} data-testid="highlight-orphans">
              Highlight unlinked
            </button>
          </div>
        </div>

        <div className="ks-graph__toggles" role="group" aria-label="Edge kinds">
          {(['related', 'cites', 'evidence', 'governs', 'supersedes'] as const).map((k) => (
            <button key={k} type="button" className="ks-graph__toggle" aria-pressed={kinds.has(k)} onClick={() => setKinds((s) => toggle(s, k))} data-kind={k}>
              {k === 'cites' ? 'Cites' : EDGE_STYLE[k].label}
            </button>
          ))}
        </div>

        {view === 'graph' && (
          <div className="ks-graph__zoom" role="group" aria-label="Zoom">
            <button type="button" className="ks-btn" onClick={() => api.current?.zoomOut()}>Zoom out</button>
            <button type="button" className="ks-btn" onClick={() => api.current?.zoomIn()}>Zoom in</button>
            <button type="button" className="ks-btn" onClick={() => { setFocus({ uri: null, nonce: 0 }); api.current?.fit() }}>Fit</button>
          </div>
        )}
        {allPods.length > 1 && <Disclosure summary={pods.size ? `More · ${pods.size} collections selected` : 'More'}>
          <div className="ks-graph__toggles" role="group" aria-label="Collections">
            <button type="button" className="ks-graph__toggle" aria-pressed={pods.size === 0} onClick={() => setPods(new Set())}>
              All collections
            </button>
            {allPods.map((slug) => (
              <button key={slug} type="button" className="ks-graph__toggle" aria-pressed={pods.has(slug)} onClick={() => setPods((s) => toggle(s, slug))} data-testid="pod-filter">
                {label(slug)}
              </button>
            ))}
          </div>
        </Disclosure>}
      </div>

      <div className="ks-graph__stage" data-inspector={node ? 'open' : 'closed'}>
        <div className="ks-graph__viewport" data-testid="graph-viewport" data-view={view} data-set-size={highlightSet?.size ?? ''}>
          {view === 'list' ? (
            <ClusterList nodes={filtered.nodes} orphans={filtered.orphans} label={label} highlightSet={visible} />
          ) : (
            <>
              <LinkGraphCanvas label={label} collection={collection}
                focusedUri={neighbourhood !== filtered ? selected ?? undefined : undefined}
                nodes={neighbourhood.nodes}
                edges={neighbourhood.edges}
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
              <p className="ks-visually-hidden">{sentences}</p>
            </>
          )}
        </div>
        {node ? (
          <aside style={{display:"contents"}} aria-label="Inspector" data-testid="graph-inspector">
            <Inspector node={node} label={label} edges={data.edges} byUri={byUri} onPick={(u) => select(u, true)} onClose={() => select(null)} />
          </aside>
        ) : null}
      </div>
    </>
  )
}


/** The cluster map's twin: the all documents in each collection, then every orphan. */
export function ClusterList({ nodes, orphans, label, highlightSet }: { nodes: readonly KbVaultGraphNode[]; orphans: ReadonlySet<string>; label: (slug: string) => string; highlightSet: ReadonlySet<string> | null }) {
  const pods = [...new Set(nodes.map((n) => n.pod))].sort()
  const dim = (uri: string) => (highlightSet && !highlightSet.has(uri) ? 'true' : undefined)
  return (
    <div className="ks-twin" data-testid="list-twin" data-kind="cluster">
      {pods.flatMap((pod) => [false, true].map(unlinked => {
        const inPod = nodes.filter((n) => n.pod === pod && orphans.has(n.uri) === unlinked)
        if (!inPod.length) return null
        const top = [...inPod].sort((a, b) => degree(b) - degree(a) || a.uri.localeCompare(b.uri))
        return (
          <table key={pod + String(unlinked)} className="ks-twin__table">
            <caption>
              {unlinked ? `Not linked · ${label(pod)}` : `${label(pod)} · Most linked first`}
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
      }))}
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
  const inbound = edges.filter((e) => e.dst_uri === node.uri && e.src_uri !== node.uri && byUri.has(e.src_uri)).map((e) => ({ uri: e.src_uri, kind: e.kind }))
  const outbound = edges.filter((e) => e.src_uri === node.uri && e.dst_uri !== node.uri && byUri.has(e.dst_uri)).map((e) => ({ uri: e.dst_uri, kind: e.kind }))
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
    <SidePanel title="Document inspector" recordKey={node.uri} onClose={onClose} footer={
      <div className="ks-graph__actions">
        <StudioLink className="ks-btn ks-btn--primary" href={docHref(node.uri)} data-testid="inspector-open">
          Open document
        </StudioLink>
        <StudioLink className="ks-btn" href={editHref(node.uri)}>
          Edit
        </StudioLink>
      </div>
    }>
      <header className="ks-inspector-heading">
        <h2>{node.title}</h2>
        <p>{label(node.pod)}</p>
        <LifecycleChip lifecycle={node.lifecycle} />
      </header>
      <dl className="ks-preview__props">
        <dt>Kind</dt><dd>{node.lane === 'law' ? 'Rule' : 'Evidence'}</dd>
        <dt>Type</dt><dd>{node.doc_type}</dd>
        <dt>Links in</dt><dd>{node.inbound_count.toLocaleString()}</dd>
        <dt>Links out</dt><dd>{node.outbound_count.toLocaleString()}</dd>
      </dl>
      {list('Linked from', inbound)}
      {list('Based on', outbound)}
      <Disclosure summary="For developers">{node.uri}</Disclosure>
    </SidePanel>
  )
}
