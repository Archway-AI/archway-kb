'use client'

import { useMemo, useState } from 'react'
import { DsDataTable, type DsDataTableColumn } from '@archwayai/docs-ui/data-table'
import { LifecycleChip } from '../components/Chips.tsx'
import { OpenInGraph } from '../components/OpenInGraph.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, usePodScope, useStudioNavigate, type DocIndex } from '../kb/context.tsx'
import { FIX_GUIDE, editHrefFor } from '../kb/fix-guide.ts'
import type { KbDocIndexRow, KbUnresolvedLink } from '../kb/gaps.ts'
import { NARROW_QUERY, useMediaQuery } from '../kb/media.ts'
import { METRIC_DEFS, metricDef, sourceLevelGuard, type MetricDef } from '../kb/metrics.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { monthLabel, timelineGroups } from '../kb/timeline.ts'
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
  const out: LinkBreakdown = { operator: false, dangling: 0, hidden: 0, notLoaded: 0, unresolved: 0, unnormalized: rows.reduce((s, r) => s + r.unnormalized_edges, 0) }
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
  if (index.status === 'loading') return <Loading label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  return <Health index={index.data} />
}

function Health({ index }: { index: DocIndex }) {
  const { client } = useKb()
  const navigate = useStudioNavigate()
  const bases = useBases()
  const { podScope } = usePodScope()
  const narrow = useMediaQuery(NARROW_QUERY)
  const [url, setUrl] = useUrlState({ queue: METRIC_DEFS[0]?.id ?? '', view: '' })
  const [now] = useState(Date.now)
  // Local first, URL second: the tab answers on the click, and the URL follows for reload and sharing.
  const [picked, setPicked] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const graph = useAsync(() => client.vaultGraph({ includeUnresolved: true }), 'vault-graph:unresolved')
  const orphanUris = useMemo(
    () => (graph.status === 'ready' ? new Set(graph.data.nodes.filter((n) => n.inbound_count + n.outbound_count === 0).map((n) => n.uri)) : undefined),
    [graph],
  )
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const scoped = useMemo(() => (pod ? index.rows.filter((r) => podOf(r.uri) === pod) : index.rows), [index, pod])
  const counts = useMemo(() => new Map(METRIC_DEFS.map((m) => [m.id, m.rows(scoped, now, { orphanUris })?.length ?? null])), [scoped, now, orphanUris])
  const metric = metricDef(picked ?? url.queue)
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
    setShowAll(false)
    setUrl({ queue: id })
  }

  const columns: DsDataTableColumn<KbDocIndexRow>[] = [
    { id: 'title', header: 'Document', rowHeader: true, accessor: (r) => r.document.title, cell: (r) => <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink> },
    { id: 'reason', header: 'Why it is here', accessor: (r) => selection.metric.reason(r), sortable: false },
    { id: 'pod', header: 'Pod', accessor: (r) => labels.get(podOf(r.uri)) ?? podOf(r.uri) },
    { id: 'lifecycle', header: 'Status', accessor: (r) => r.document.lifecycle, cell: (r) => <LifecycleChip lifecycle={r.document.lifecycle} />, facet: { label: 'Status' } },
    { id: 'type', header: 'Type', accessor: (r) => r.document.type, facet: { label: 'Type' } },
    { id: 'size', header: 'Size', unit: 'KB', numeric: true, accessor: (r) => Math.round(r.size_bytes / 102.4) / 10 },
    { id: 'updated', header: 'Updated', accessor: (r) => r.updated_at.slice(0, 10) },
  ]

  return (
    <div className="ks-page ks-health">
      <h1 className="ks-page__title">Health</h1>
      <p className="ks-page__dek">Saved hygiene queues over every document you can see{pod ? ` in ${labels.get(pod) ?? pod}` : ''}. Each tab is one rule; fix the rows and the queue empties.</p>

      <SummaryTable counts={counts} current={selection.metric.id} scopeLabel={pod ? (labels.get(pod) ?? pod) : 'All pods'} onPick={choose} />

      <UnderlineTabs
        label="Hygiene queues"
        tabs={METRIC_DEFS.map((m) => ({ id: m.id, label: m.label, count: counts.get(m.id) ?? null, testId: `queue-${m.id}` }))}
        value={metric.id}
        onChange={choose}
      />

      <div className="ks-health__bar">
        <p
          className="ks-health__meta"
          data-testid="queue-meta"
          data-queue={selection.metric.id}
          data-rows={selection.rows === null ? '' : rows.length}
          data-filter-ms={selection.filterMs.toFixed(3)}
        >
          <strong>{selection.metric.label}</strong> <span className="ks-muted">{selection.metric.description}</span>{' '}
          <span className="ks-dim">
            {selection.rows === null ? '—' : rows.length.toLocaleString()} of {scoped.length.toLocaleString()} documents
          </span>
        </p>
        <div className="ks-health__actions">
          <Segmented label="View" value={view} onChange={(v) => setUrl({ view: v })} options={VIEWS} testId="health-view" />
          <OpenInGraph set={{ source: 'queue', queue: selection.metric.id }} pod={pod} testId="open-in-graph" />
        </div>
      </div>

      {guide ? (
        <details className="ks-health__fix" data-testid="how-to-fix">
          <summary>How to fix</summary>
          <ol>
            {guide.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </details>
      ) : null}

      {selection.metric.id === 'broken-links' ? <LinksBreakdown rows={rows} graph={graph} /> : null}

      {selection.rows === null ? (
        graph.status === 'error' ? (
          <ErrorState error={graph.error} onRetry={graph.reload} />
        ) : (
          <Loading label="Loading the link graph…" />
        )
      ) : null}

      {guarded ? (
        <div className="ks-notice ks-health__guard" role="status" data-testid="source-level-guard">
          <span>
            This rule matches {Math.round((rows.length / Math.max(1, scoped.length)) * 100)}% of documents. That usually means the source or the rule needs fixing, not each page.
          </span>
          <button type="button" className="ks-btn" aria-pressed={showAll} onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Hide rows' : 'Show all anyway'}
          </button>
        </div>
      ) : null}

      {selection.rows !== null && !hidden ? (
        view === 'table' ? (
          <div className="ks-health__table">
            <DsDataTable<KbDocIndexRow>
              key={`${selection.metric.id}:${pod ?? ''}`}
              caption={`${selection.metric.label} queue`}
              data={rows}
              columns={columns}
              getRowId={(r) => r.uri}
              getRowName={(r) => r.document.title}
              search={{ label: 'Search this queue', placeholder: 'Filter by title, pod, type…' }}
              pageSize={25}
              rowActions={(r) => [
                { id: 'open', label: 'Open', onSelect: () => navigate(docPath(r.uri)) },
                { id: 'edit', label: 'Edit', onSelect: () => navigate(editPath(r.uri)) },
              ]}
              empty={{ title: 'Queue is clear', description: 'No document matches this rule.' }}
            />
          </div>
        ) : view === 'list' ? (
          <HealthList key={selection.metric.id} rows={rows} metric={selection.metric} docPath={docPath} editPath={editPath} />
        ) : (
          <HealthTimeline key={selection.metric.id} rows={rows} metric={selection.metric} docPath={docPath} editPath={editPath} />
        )
      ) : null}
    </div>
  )
}

function SummaryTable({ counts, current, scopeLabel, onPick }: { counts: ReadonlyMap<string, number | null>; current: string; scopeLabel: string; onPick: (id: string) => void }) {
  return (
    <div className="ks-health__summary-wrap">
      <table className="ks-health__summary" data-testid="health-summary">
        <caption className="ks-visually-hidden">Every hygiene metric in this scope</caption>
        <thead>
          <tr>
            <th scope="col">Metric</th>
            <th scope="col" className="ks-health__num">
              In this scope <span className="ks-dim">({scopeLabel})</span>
            </th>
            <th scope="col">Definition</th>
          </tr>
        </thead>
        <tbody>
          {METRIC_DEFS.map((m) => {
            const c = counts.get(m.id) ?? null
            return (
              <tr key={m.id} aria-current={m.id === current ? 'true' : undefined}>
                <th scope="row">
                  <button type="button" className="ks-health__metric" onClick={() => onPick(m.id)} data-testid={`summary-${m.id}`}>
                    {m.label}
                  </button>
                </th>
                <td className="ks-health__num" data-metric>
                  {c === null ? '—' : c.toLocaleString()}
                </td>
                <td className="ks-muted">
                  <span className="ks-health__def" title={m.description}>
                    <span aria-hidden="true">ⓘ</span> {m.description}
                  </span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function LinksBreakdown({ rows, graph }: { rows: readonly KbDocIndexRow[]; graph: ReturnType<typeof useAsync<{ unresolved?: KbUnresolvedLink[]; unresolved_truncated?: boolean }>> }) {
  if (graph.status !== 'ready') return null
  const b = linkBreakdown(rows, graph.data.unresolved)
  // The server returns at most 500 unresolved links; say so rather than present a partial count as the total.
  const capped = graph.data.unresolved_truncated === true
  const cells: [string, number][] = b.operator
    ? [
        ['Missing (dangling)', b.dangling],
        ['Hidden', b.hidden],
        ['Not loaded (quarantined)', b.notLoaded],
        ['Unnormalized', b.unnormalized],
      ]
    : [
        ['Unresolved', b.unresolved],
        ['Unnormalized', b.unnormalized],
      ]
  return (
    <table className="ks-health__breakdown" data-testid="links-breakdown" data-operator={b.operator ? 'true' : 'false'} data-capped={capped ? 'true' : 'false'}>
      <caption>
        Links breakdown
        {capped ? (
          <span className="ks-dim ks-health__capped" data-testid="links-breakdown-capped">
            {' '}
            Showing first 500 unresolved links (capped).
          </span>
        ) : null}
      </caption>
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
  )
}

const LIST_PAGE = 30

function RowActions({ uri, docPath, editPath }: { uri: string; docPath: (u: string) => string; editPath: (u: string) => string }) {
  return (
    <span className="ks-doccard__actions">
      <StudioLink href={docPath(uri)}>Open</StudioLink>
      <StudioLink href={editPath(uri)} data-testid="health-edit">
        Edit
      </StudioLink>
    </span>
  )
}

function HealthList({ rows, metric, docPath, editPath }: { rows: KbDocIndexRow[]; metric: MetricDef; docPath: (u: string) => string; editPath: (u: string) => string }) {
  const [shown, setShown] = useState(LIST_PAGE)
  return (
    <ul className="ks-health__list" aria-label={`${metric.label} queue`} data-testid="health-list">
      {rows.length === 0 ? <li className="ks-dim">Queue is clear.</li> : null}
      {rows.slice(0, shown).map((r) => (
        <li key={r.uri} className="ks-doccard">
          <StudioLink href={docPath(r.uri)} className="ks-doccard__title">
            {r.document.title}
          </StudioLink>
          <span className="ks-doccard__meta">
            <LifecycleChip lifecycle={r.document.lifecycle} />
            <span className="ks-dim">{metric.reason(r)}</span>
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

function HealthTimeline({ rows, metric, docPath, editPath }: { rows: KbDocIndexRow[]; metric: MetricDef; docPath: (u: string) => string; editPath: (u: string) => string }) {
  const [shown, setShown] = useState(TIMELINE_PAGE)
  const groups = useMemo(() => timelineGroups(rows.slice(0, shown)), [rows, shown])
  if (rows.length === 0) return <p className="ks-dim">Queue is clear.</p>
  return (
    <div className="ks-timeline" data-testid="health-timeline">
      {groups.map((g) => (
        <section key={g.month} className="ks-timeline__month">
          <h3 className="ks-timeline__head">
            {monthLabel(g.month)} <span className="ks-dim" data-metric>
              {g.rows.length.toLocaleString()}
            </span>
          </h3>
          <ol className="ks-timeline__rows">
            {g.rows.map((r) => (
              <li key={r.uri} className="ks-timeline__row">
                <time className="ks-timeline__day ks-mono ks-dim" dateTime={r.updated_at}>
                  {r.updated_at.slice(5, 10)}
                </time>
                <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink>
                <span className="ks-dim ks-timeline__why">{metric.reason(r)}</span>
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
