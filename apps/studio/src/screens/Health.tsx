'use client'

import { useMemo, useState } from 'react'
import { DsDataTable, type DsDataTableColumn } from '@archwayai/docs-ui/data-table'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, usePodScope, useStudioNavigate, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { METRIC_DEFS, metricDef, sourceLevelGuard, type MetricDef } from '../kb/metrics.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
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
  const [url, setUrl] = useUrlState({ queue: METRIC_DEFS[0]?.id ?? '' })
  const [now] = useState(Date.now)
  // Local first, URL second: the tab answers on the click, and the URL follows for reload and sharing.
  const [picked, setPicked] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const graph = useAsync(() => client.vaultGraph(), 'vault-graph')
  const orphanUris = useMemo(
    () => (graph.status === 'ready' ? new Set(graph.data.nodes.filter((n) => n.inbound_count + n.outbound_count === 0).map((n) => n.uri)) : undefined),
    [graph],
  )
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const scoped = useMemo(() => (pod ? index.rows.filter((r) => podOf(r.uri) === pod) : index.rows), [index, pod])
  const counts = useMemo(() => new Map(METRIC_DEFS.map((m) => [m.id, m.rows(scoped, now, { orphanUris })?.length ?? null])), [scoped, now, orphanUris])
  const metric = metricDef(picked ?? url.queue)
  const selection = useMemo(() => select(scoped, metric, now, orphanUris), [scoped, metric, now, orphanUris])

  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
  const rows = selection.rows ?? []
  const guarded = selection.rows !== null && sourceLevelGuard(rows.length, scoped.length)
  const hidden = guarded && !showAll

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

      <UnderlineTabs
        label="Hygiene queues"
        tabs={METRIC_DEFS.map((m) => ({ id: m.id, label: m.label, count: counts.get(m.id) ?? null, testId: `queue-${m.id}` }))}
        value={metric.id}
        onChange={(id) => {
          setPicked(id)
          setShowAll(false)
          setUrl({ queue: id })
        }}
      />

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
        <>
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
                { id: 'edit', label: 'Edit', onSelect: () => navigate(`/edit/${uriSegments(r.uri).join('/')}`) },
              ]}
              empty={{ title: 'Queue is clear', description: 'No document matches this rule.' }}
            />
          </div>
          <HealthList rows={rows} metric={selection.metric} docPath={docPath} />
        </>
      ) : null}
    </div>
  )
}

const LIST_PAGE = 30

function HealthList({ rows, metric, docPath }: { rows: KbDocIndexRow[]; metric: MetricDef; docPath: (u: string) => string }) {
  const [shown, setShown] = useState(LIST_PAGE)
  return (
    <ul className="ks-health__list" aria-label={`${metric.label} queue`}>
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
