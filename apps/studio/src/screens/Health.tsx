'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Disclosure, DataTable, ListControls, SelectField, type DataTableColumn } from '@archwayai/ui/ui'
import { shortDate } from './Library.tsx'
import { LifecycleChip } from '../components/Chips.tsx'
import { OpenInGraph, useMapSelection } from '../components/OpenInGraph.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { Button, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui'
import { ErrorState, Loading } from '../components/States.tsx'
import { ScopeSwitcher } from '../components/StudioShell.tsx'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, usePodScope, type DocIndex } from '../kb/context.tsx'
import { FIX_GUIDE, editHrefFor } from '../kb/fix-guide.ts'
import type { KbDocIndexRow, KbUnresolvedLink } from '../kb/gaps.ts'
import { NARROW_QUERY, useMediaQuery } from '../kb/media.ts'
import { METRIC_DEFS, metricDef, sourceLevelGuard, type MetricDef } from '../kb/metrics.ts'
import { documentName, podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { monthLabel, timelineGroups } from '../kb/timeline.ts'
import { useStudioAnchor } from '../kb/navigation.tsx'
import { useUrlState } from '../kb/url-state.ts'
import './health.css'

interface Selection {
  metric: MetricDef
  rows: KbDocIndexRow[] | null
  /** Time spent running the queue predicate over every row, in milliseconds. */
  filterMs: number
}

function select(rows: readonly KbDocIndexRow[], metric: MetricDef, now: number, orphanUris: ReadonlySet<string> | undefined): Selection {
  const start = performance.now()
  const out = metric.rows(rows, now, { orphanUris })
  return { metric, rows: out, filterMs: performance.now() - start }
}

export type HealthView = 'table' | 'list' | 'timeline'
const VIEWS: readonly { id: HealthView; label: string }[] = [
  { id: 'table', label: 'Table' },
  { id: 'list', label: 'List' },
  { id: 'timeline', label: 'Timeline' },
]

export interface LinkBreakdown {
  /** True when the server told us why links are missing: only operators get reasons. */
  operator: boolean
  dangling: number
  hidden: number
  notLoaded: number
  unresolved: number
  unnormalized: number
}

/** Counts the unresolved links leaving `rows`, by the reason the server gave. */
export function linkBreakdown(rows: readonly KbDocIndexRow[], unresolved: readonly KbUnresolvedLink[] | undefined): LinkBreakdown {
  const inScope = new Set(rows.map((r) => r.uri))
  const out: LinkBreakdown = {
    operator: false,
    dangling: 0,
    hidden: 0,
    notLoaded: 0,
    unresolved: 0,
    unnormalized: rows.reduce((s, r) => s + r.unnormalized_edges, 0),
  }
  for (const u of unresolved ?? []) {
    if (!inScope.has(u.src_uri)) continue
    out.unresolved++
    if (u.reason === 'dangling') out.dangling++
    else if (u.reason === 'hidden') out.hidden++
    else if (u.reason === 'not_loaded') out.notLoaded++
    if (u.reason !== 'unresolved') out.operator = true
  }
  return out
}

export function HealthScreen() {
  const index = useDocIndex()
  if (index.status === 'loading') return <Loading onRetry={index.reload} label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  return <Health index={index.data} />
}

function Health({ index }: { index: DocIndex }) {
  const { client } = useKb()
  // A queue switch replaces many links at once. Route on click without prefetching every row.
  const anchor = useStudioAnchor()
  const queues = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const menu = queues.current
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false
    }
    document.addEventListener('pointerdown', closeOutside, true)
    return () => document.removeEventListener('pointerdown', closeOutside, true)
  }, [])
  const restored = useMapSelection()
  const [query, setQuery] = useState(restored?.query ?? '')
  const [limit, setLimit] = useState(25)
  const [status, setStatus] = useState(restored?.status ?? '*')
  const [type, setType] = useState(restored?.type ?? '*')
  const bases = useBases()
  const { podScope } = usePodScope()
  const narrow = useMediaQuery(NARROW_QUERY)
  const [url, setUrl] = useUrlState({ queue: 'broken-links', view: '' })
  const [now] = useState(Date.now)
  // Local first, URL second: the tab answers on the click, and the URL follows for reload and sharing.
  const [picked, setPicked] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const graph = useAsync(() => client.vaultGraph({ includeUnresolved: true }), 'vault-graph:unresolved')
  const orphanUris = useMemo(
    () => (graph.status === 'ready' ? new Set(graph.data.nodes.filter((n) => n.inbound_count + n.outbound_count === 0).map((n) => n.uri)) : undefined),
    [graph]
  )
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const scoped = useMemo(() => (pod ? index.rows.filter((r) => podOf(r.uri) === pod) : index.rows), [index, pod])
  const counts = useMemo(() => new Map(METRIC_DEFS.map((m) => [m.id, m.rows(scoped, now, { orphanUris })?.length ?? null])), [scoped, now, orphanUris])
  const baseMetric = metricDef(picked ?? url.queue)
  const metric = useMemo(() => {
    if (baseMetric.id !== 'broken-links' || graph.status !== 'ready') return baseMetric
    const targets = new Map<string, Set<string>>()
    for (const link of graph.data.unresolved ?? []) {
      if (link.reason === 'hidden' || !link.dst_uri) continue
      const names = targets.get(link.src_uri) ?? new Set<string>()
      names.add(documentName(link.dst_uri))
      targets.set(link.src_uri, names)
    }
    return {
      ...baseMetric,
      reason(row: KbDocIndexRow) {
        const names = targets.get(row.uri)
        if (row.broken_links === 1 && names?.size === 1 && !row.unnormalized_edges) return 'Unresolved link to ' + [...names][0]
        if (!row.broken_links && row.unnormalized_edges === 1) return 'A link needs a full address'
        const reason = baseMetric.reason(row)
        return names && row.broken_links ? reason + ' · ' + [...names].join(', ') : reason
      },
    }
  }, [baseMetric, graph])
  const selection = useMemo(() => select(scoped, metric, now, orphanUris), [scoped, metric, now, orphanUris])
  const view: HealthView = url.view === 'table' || url.view === 'list' || url.view === 'timeline' ? url.view : narrow ? 'list' : 'table'

  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
  const editPath = (uri: string) => editHrefFor(uriSegments(uri), selection.metric.id)
  const rows = selection.rows ?? []
  const guarded = selection.rows !== null && sourceLevelGuard(rows.length, scoped.length)
  const hidden = guarded && !showAll
  const guide = FIX_GUIDE[selection.metric.id]
  const choose = (id: string) => {
    setPicked(id)
    setLimit(25)
    setShowAll(false)
    setUrl({ queue: id })
  }

  const needle = query.trim().toLowerCase()
  const filtered = !!needle || type !== '*' || status !== '*'
  const matches = !filtered ? rows : rows.filter(
    (r) =>
      (type === '*' || type === r.document.type) &&
      (status === '*' || status === r.document.lifecycle) &&
      (!needle || [r.document.title, r.uri, r.document.type, labels.get(podOf(r.uri)), selection.metric.reason(r)].some((v) =>
        v?.toLowerCase().includes(needle)
      ))
  )
  const options = (field: 'type' | 'lifecycle') => [
    { value: '*', label: 'All' },
    ...[...new Set((selection.rows ?? scoped).map((r) => r.document[field]))].map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })),
  ]
  const [extraColumns, setExtraColumns] = useState(false)
  const [viewOpen, setViewOpen] = useState(false)
  const primary = narrow ? ['broken-links', 'no-summary'] : ['broken-links', 'no-summary', 'long-drafts', 'orphans']
  const mapAction = hidden || !matches.length ? <Button variant="secondary" disabled>Open in Map</Button> :
    <OpenInGraph set={{ source: 'queue', queue: selection.metric.id }} pod={pod} testId="open-in-graph"
      filtered={query.trim() || type !== '*' || status !== '*' ? { query, type, status, uris: new Set(matches.map(r => r.uri)) } : undefined} />
  const more = METRIC_DEFS.filter(m => !primary.includes(m.id))
  const controls = (
    <div className="ks-health__actions">
      <div className="ks-scope">
        <ScopeSwitcher />
      </div>
      <Popover open={viewOpen} onOpenChange={setViewOpen}>
        <PopoverTrigger asChild><Button variant="secondary" data-testid="health-view">
          <span className="ks-dim">View</span> {VIEWS.find(v => v.id === view)?.label} <ChevronDown aria-hidden size={12} />
        </Button></PopoverTrigger>
        <PopoverContent className="ks-filter-fields" aria-label="View">
          {VIEWS.map(v => <Button key={v.id} variant="secondary" aria-pressed={v.id === view} data-testid={'health-view-' + v.id}
            onClick={() => { setUrl({ view: v.id }); setViewOpen(false) }}>{v.label}</Button>)}
        </PopoverContent>
      </Popover>
      {!narrow && mapAction}
    </div>
  )
  const collection = bases.status === 'ready' ? bases.data.bases.find(b => b.slug === pod) : undefined
  const emptyQueue = pod ? `Nothing in ${collection?.title ?? pod}.` : 'Queue is clear.'
  const compact = !narrow && !pod && !hidden && view === 'table' && selection.rows !== null &&
    primary.includes(metric.id) && !(metric.id === 'broken-links' && url.view === 'table')
  const partialTable = view === 'table' && !hidden && matches.length > limit
  const pending = selection.rows === null && graph.status === 'loading'
  const showTotal = !guarded && !pending
  const information = (
    <div className="ks-health__bar" data-view={view}>
      {showTotal && <p className="ks-health__meta">
        <strong title={selection.metric.description}>{selection.metric.label}{!pod && view === 'list' && selection.rows !== null && ` · ${matches.length} document${matches.length === 1 ? '' : 's'}`}</strong>{' '}
        {(pod || view !== 'list') && <span className="ks-dim">
          {selection.rows === null ? 'Unavailable' : `${rows.length.toLocaleString()} of ${scoped.length.toLocaleString()} documents${filtered ? ' before filters' : ''}`}
        </span>}
      </p>}
      {partialTable && <span className="ks-health__sort">Sorts the loaded rows</span>}
    </div>
  )
  const help = guide && view === 'table' && !hidden && !!matches.length && graph.status !== 'error' && (
    <Disclosure className="ks-health__fix" data-testid="how-to-fix" summary="How to fix">
      {metric.id === 'broken-links' ? <p>Open the flagged line, fix the link and send the change for review.</p> :
        <ol>{guide.steps.map(step => <li key={step}>{step}</li>)}</ol>}
    </Disclosure>
  )
  const extended = extraColumns || (!compact && metric.id === 'broken-links') || hidden
  const columns: DataTableColumn<KbDocIndexRow>[] = [
    {
      id: 'title',
      label: 'Document',
      phone: 'primary',
      cell: (r) => <div className="ks-health__title">
        <a title={r.document.title} {...anchor(docPath(r.uri))}>{r.document.title}</a>
        {!extended && <LifecycleChip lifecycle={r.document.lifecycle} />}
      </div>,
      sort: (a, b) => a.document.title.localeCompare(b.document.title),
    },
    { id: 'reason', label: 'What is wrong', phone: 'secondary', cell: (r) => selection.metric.reason(r) },
    { id: 'pod', label: 'Collection', cell: (r) => labels.get(podOf(r.uri)) ?? podOf(r.uri) },
    ...(extended ? [
    { id: 'status', label: 'Status', phone: 'state', cell: (r) => narrow && metric.id === 'broken-links' && r.document.lifecycle === 'active' ? null : <LifecycleChip lifecycle={r.document.lifecycle} /> },
    { id: 'type', label: 'Type', cell: (r) => r.document.type },
    { id: 'size', label: 'Size', cell: (r) => `${Math.round(r.size_bytes / 102.4) / 10} KiB`, sort: (a, b) => a.size_bytes - b.size_bytes },
    ] satisfies DataTableColumn<KbDocIndexRow>[] : []),
    { id: 'date', label: 'Changed', cell: (r) => shortDate(r.updated_at), sort: (a, b) => a.updated_at.localeCompare(b.updated_at) },
  ]
  return (
    <div className="ks-page ks-health" data-queue={metric.id}>
      <h1 className="ks-page__title">Health</h1>
      <div className="ks-health__toolbar" data-compact={compact}
        data-testid="queue-meta"
        data-queue={selection.metric.id}
        data-rows={selection.rows === null ? '' : rows.length}
        data-filter-ms={selection.filterMs.toFixed(3)}
      >
        <div className="ks-health__queues" data-testid="health-summary">
          <UnderlineTabs
            label={`Queues in ${pod ? labels.get(pod) ?? pod : 'all collections'}`}
            value={selection.metric.id}
            onChange={choose}
            tabs={primary.map(metricDef).map(m => ({
              id: m.id,
              testId: 'queue-' + m.id,
              label: m.id === 'orphans' ? graph.status === 'error' ? 'Not linked Unavailable' : 'Not linked' : m.label,
              ...(m.id === 'orphans' && graph.status === 'error' ? {} : { count: counts.get(m.id) ?? null }),
            }))}
          />
          <Disclosure ref={queues} className="ks-more-queues" onKeyDown={event => {
            if (event.key !== 'Escape' || !event.currentTarget.open || event.defaultPrevented) return
            event.currentTarget.open = false
            event.currentTarget.querySelector('summary')?.focus()
          }} summary={<>More{!primary.includes(metric.id) && ' · ' + metric.label}</>}>
            <div className="ks-card ks-filter-fields">
              {narrow && mapAction}
              {compact && <>{controls}{!partialTable && information}{help}</>}
              {view === 'table' && (compact || metric.id !== 'broken-links') && !hidden && <label>
                <input type="checkbox" checked={extraColumns} onChange={e => setExtraColumns(e.target.checked)} />
                Show status, type and size
              </label>}
              {more.map(m => <button key={m.id} className="ks-btn" data-testid={'queue-' + m.id} aria-pressed={metric.id === m.id}
                onClick={e => {
                  const menu = e.currentTarget.closest('details')
                  if (menu) { menu.open = false; menu.querySelector('summary')?.focus() }
                  choose(m.id)
                }}>{m.label} · {counts.get(m.id) ?? (graph.status === 'loading' ? '···' : 'Unavailable')}</button>)}
            </div>
          </Disclosure>
        </div>

        <ListControls
          label="Search this queue"
          placeholder="Search documents"
          query={query}
          onSearch={setQuery}
          filters={
            <div className="ks-filter-fields">
              <label>
                Status
                <SelectField options={options('lifecycle')} value={status} onValueChange={setStatus} />
              </label>
              <label>
                Type
                <SelectField options={options('type')} value={type} onValueChange={setType} />
              </label>
            </div>
          }
        >
          {!compact && controls}
        </ListControls>
        {!compact && help}
        {(partialTable || (!compact && showTotal)) && information}
      </div>

      {graph.status === 'error' && <ErrorState title="Could not load link analysis" detail={metric.id === 'broken-links' ? 'You can still work through the broken links below.' : undefined} error={graph.error} onRetry={graph.reload} />}
      {pending && <Loading rows={3} onRetry={graph.reload} label="Loading the link graph…" />}

      {guarded ? (
        <div className="ks-notice ks-health__guard" data-tone="warning" role="status" data-testid="source-level-guard">
          <span>
            <strong>{rows.length} of {scoped.length} documents match this check</strong> <span className="ks-muted">Check the source or the rule first.</span>
          </span>
          <button type="button" className="ks-btn" aria-pressed={showAll} onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Hide rows' : 'Show all anyway'}
          </button>
        </div>
      ) : null}

      {view === 'table' && (hidden || (rows.length > 0 && !matches.length)) && (
        <div className="ks-table-wrap">
          <table className="ks-table ks-health__empty" aria-label={selection.metric.label}>
            <thead><tr>{columns.map(column => <th key={column.id}>{column.label}</th>)}</tr></thead>
            <tbody><tr><td colSpan={columns.length}>{hidden ? 'Rows hidden' : 'No documents match the filters.'}</td></tr></tbody>
          </table>
        </div>
      )}
      {selection.rows !== null && !hidden ? (
        <>
          {narrow && !rows.length && metric.id === 'broken-links' ? (
            <p className="ks-card" role="status">No broken links.</p>
          ) : (matches.length > 0 || !rows.length) && (view === 'table' ? (
            <div className="ks-health__table" data-compact={compact}>
              <DataTable
                label={selection.metric.label}
                rows={matches.slice(0, limit)}
                columns={columns}
                rowId={(r) => r.uri}
                total={matches.length}
                onShowMore={() => setLimit((n) => n + 25)}
                rowLabel={(r) => r.document.title}
                state={matches.length ? 'ready' : rows.length ? 'nothing' : 'empty'}
                message={!matches.length ? (rows.length ? 'No documents match these filters.' : emptyQueue) : undefined}
                rowActions={(r) => (
                  <a className="ks-btn" {...anchor(editPath(r.uri))} data-testid="health-edit">
                    Edit
                  </a>
                )}
              />
            </div>
          ) : !rows.length ? (
            <p className="ks-dim">{emptyQueue}</p>
          ) : view === 'list' ? (
            <HealthList key={selection.metric.id} rows={matches} labels={labels} metric={selection.metric} docPath={docPath} editPath={editPath} />
          ) : (
            <HealthTimeline key={selection.metric.id} rows={matches} labels={labels} metric={selection.metric} docPath={docPath} editPath={editPath} />
          ))}
          {rows.length > 0 && !matches.length && (
            <p className="ks-health__clear" role="status">
              {view !== 'table' && 'No documents match these filters. '}
              <button className="ks-btn" type="button" onClick={() => {
                setQuery('')
                setStatus('*')
                setType('*')
              }}>Clear filters</button>
            </p>
          )}
        </>
      ) : null}
      {metric.id === 'broken-links' && !hidden && matches.length > 0 && (view === 'table' ?
        <LinksBreakdown rows={matches} graph={graph} /> : <LinkTotals rows={matches} />)}
    </div>
  )
}

function LinkTotals({ rows }: { rows: readonly KbDocIndexRow[] }) {
  const unresolved = rows.reduce((total, row) => total + row.broken_links, 0)
  const malformed = rows.reduce((total, row) => total + row.unnormalized_edges, 0)
  return <p className="ks-muted">{[
    unresolved && `${unresolved} unresolved link${unresolved === 1 ? '' : 's'}`,
    malformed && `${malformed} address${malformed === 1 ? '' : 'es'} to fix`,
  ].filter(Boolean).join(' · ')}</p>
}

function LinksBreakdown({
  rows,
  graph,
}: {
  rows: readonly KbDocIndexRow[]
  graph: ReturnType<typeof useAsync<{ unresolved?: KbUnresolvedLink[]; unresolved_truncated?: boolean }>>
}) {
  const anchor = useStudioAnchor()
  if (graph.status !== 'ready') return null
  const b = linkBreakdown(rows, graph.data.unresolved)
  // The server returns at most 500 unresolved links; say so rather than present a partial count as the total.
  const capped = graph.data.unresolved_truncated === true
  const limit = capped ? 'Showing the first 500 unresolved links.' : 'Up to 500 unresolved links checked.'
  const cells: [string, number][] = b.operator
    ? [
        ['Missing', b.dangling],
        ['Hidden', b.hidden],
        ['Held back', b.notLoaded],
        ['Incorrectly formatted', b.unnormalized],
      ]
    : [
        ['Unresolved', b.unresolved],
        ['Incorrectly formatted', b.unnormalized],
      ]
  const sources = new Map(rows.map(row => [row.uri, row.document.title]))
  const held = new Map<string, Set<string>>()
  for (const link of graph.data.unresolved ?? []) {
    if (link.reason !== 'not_loaded' || !sources.has(link.src_uri)) continue
    const from = held.get(link.dst_uri) ?? new Set<string>()
    from.add(link.src_uri)
    held.set(link.dst_uri, from)
  }
  return <>
    {held.size > 0 ? <section>
      <h3>Held-back destinations in broken links</h3>
      <div className="ks-table-wrap ks-health__held">
        <table className="ks-table" aria-label="Linked files held back">
          <thead><tr><th>Document</th><th>Linked from</th><th>Reason</th></tr></thead>
          <tbody>
            {[...held].map(([uri, from]) => (
              <tr key={uri}>
                <td>{documentName(uri)}</td>
                <td>{[...from].map(src => (
                  <div key={src}><a {...anchor(`/doc/${uriSegments(src).join('/')}`)}>{sources.get(src)}</a></div>
                ))}</td>
                <td>Held back</td>
              </tr>
            ))}
          </tbody>
          <tfoot><tr><td className="ks-muted" colSpan={3}>{limit}</td></tr></tfoot>
        </table>
      </div>
    </section> : <p className="ks-muted">{limit}</p>}
      <h3 id="links-breakdown-title">
        Links breakdown
        {capped ? (
          <span className="ks-dim ks-health__capped" data-testid="links-breakdown-capped">
            {' '}
            Showing first 500 unresolved links (capped).
          </span>
        ) : null}
      </h3>
    <div className="ks-table-wrap ks-health__totals">
    <p className="ks-link-counts ks-muted">{cells.map(([label, n]) => label + ' ' + n.toLocaleString()).join(' · ')}</p>
    <table aria-labelledby="links-breakdown-title" className="ks-health__breakdown" data-testid="links-breakdown" data-operator={b.operator ? 'true' : 'false'} data-capped={capped ? 'true' : 'false'}>
      <thead>
        <tr>
          {cells.map(([label]) => (
            <th key={label} scope="col">
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        <tr>
          {cells.map(([label, n]) => (
            <td key={label} className="ks-health__num" data-metric>
              {n.toLocaleString()}
            </td>
          ))}
        </tr>
      </tbody>
    </table>
    </div>
    <Disclosure summary="For developers">
      {[...held.keys()].map(uri => <p key={uri}>{documentName(uri)} · <code>{uri}</code></p>)}
      <p>Write frontmatter edges as [[pod://…]].</p>
    </Disclosure>
  </>
}

const LIST_PAGE = 30

function RowActions({ uri, docPath, editPath }: { uri: string; docPath: (u: string) => string; editPath: (u: string) => string }) {
  return (
    <span className="ks-doccard__actions">
      <StudioLink className="ks-btn" href={docPath(uri)}>Open</StudioLink>
      <StudioLink className="ks-btn" href={editPath(uri)} data-testid="health-edit">
        Edit
      </StudioLink>
    </span>
  )
}

function HealthList({
  rows,
  labels,
  metric,
  docPath,
  editPath,
}: {
  rows: KbDocIndexRow[]
  labels: Map<string, string>
  metric: MetricDef
  docPath: (u: string) => string
  editPath: (u: string) => string
}) {
  const [shown, setShown] = useState(LIST_PAGE)
  return (
    <ul className="ks-health__list" aria-label={`${metric.label} queue`} data-testid="health-list">
      {rows.slice(0, shown).map((r) => (
        <li key={r.uri} className="ks-doccard">
          <StudioLink href={docPath(r.uri)} className="ks-doccard__title">
            {r.document.title}
          </StudioLink>
          <span className="ks-doccard__meta">
            <LifecycleChip lifecycle={r.document.lifecycle} />
            <span className="ks-dim">{metric.reason(r)} · {labels.get(podOf(r.uri)) ?? 'Collection'} · {shortDate(r.updated_at)}</span>
          </span>
          <RowActions uri={r.uri} docPath={docPath} editPath={editPath} />
        </li>
      ))}
      {rows.length > shown ? (
        <li>
          <button type="button" className="ks-btn" onClick={() => setShown((n) => n + LIST_PAGE)}>
            Show more ({(rows.length - shown).toLocaleString()} left)
          </button>
        </li>
      ) : null}
    </ul>
  )
}

const TIMELINE_PAGE = 200

function HealthTimeline({
  rows,
  labels,
  metric,
  docPath,
  editPath,
}: {
  rows: KbDocIndexRow[]
  labels: Map<string, string>
  metric: MetricDef
  docPath: (u: string) => string
  editPath: (u: string) => string
}) {
  const [shown, setShown] = useState(TIMELINE_PAGE)
  const groups = useMemo(() => timelineGroups(rows.slice(0, shown)), [rows, shown])
  return (
    <div className="ks-timeline" data-testid="health-timeline">
      {groups.map((g) => (
        <section key={g.month} className="ks-timeline__month">
          <h3 className="ks-timeline__head">
            {monthLabel(g.month)}
            <span className="ks-dim" data-metric>
              {' · ' + g.rows.length.toLocaleString()} document{g.rows.length !== 1 && 's'}
            </span>
          </h3>
          <ol className="ks-timeline__rows">
            {g.rows.map((r) => (
              <li key={r.uri} className="ks-card ks-timeline__row">
                <StudioLink title={r.document.title} href={docPath(r.uri)}>{r.document.title}</StudioLink>
                <span className="ks-dim ks-timeline__why">
                  {metric.reason(r)} · {labels.get(podOf(r.uri)) ?? 'Collection'} · <time dateTime={r.updated_at}>{shortDate(r.updated_at)}</time>
                </span>
                <RowActions uri={r.uri} docPath={docPath} editPath={editPath} />
              </li>
            ))}
          </ol>
        </section>
      ))}
      {rows.length > shown ? (
        <button type="button" className="ks-btn" onClick={() => setShown((n) => n + TIMELINE_PAGE)}>
          Show more ({(rows.length - shown).toLocaleString()} left)
        </button>
      ) : null}
    </div>
  )
}
