'use client'

import { useMemo, useState } from 'react'
import { DsDataTable, type DsDataTableColumn } from '@archwayai/docs-ui/data-table'
import { LifecycleChip, LockChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useBases, useDocIndex, usePodScope, useStudioNavigate, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { relativeTime } from '../kb/time.ts'
import { useUrlState } from '../kb/url-state.ts'
import './library.css'

export const LIFECYCLE_TABS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'draft', label: 'Draft' },
  { id: 'superseded', label: 'Superseded' },
  { id: 'retired', label: 'Retired' },
] as const
export type LifecycleTab = (typeof LIFECYCLE_TABS)[number]['id']

/** `draft` covers draft and proposed: both still wait for a decision. */
export function inLifecycleTab(row: KbDocIndexRow, tab: string): boolean {
  const l = row.document.lifecycle
  if (tab === 'all') return true
  if (tab === 'draft') return l === 'draft' || l === 'proposed'
  return l === tab
}

export interface LibraryFilter {
  pod: string | null
  lane: string
  type: string
  sort: string
}

export function filterLibrary(rows: readonly KbDocIndexRow[], f: LibraryFilter): KbDocIndexRow[] {
  const out = rows.filter((r) => (!f.pod || podOf(r.uri) === f.pod) && (!f.lane || r.document.lane === f.lane) && (!f.type || r.document.type === f.type))
  return out.sort(f.sort === 'title' ? (a, b) => a.document.title.localeCompare(b.document.title) : (a, b) => b.updated_at.localeCompare(a.updated_at) || a.uri.localeCompare(b.uri))
}

const LIST_PAGE = 30

export function LibraryScreen() {
  const index = useDocIndex()
  if (index.status === 'loading') return <Loading label="Loading the library…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  return <Library index={index.data} />
}

function Library({ index }: { index: DocIndex }) {
  const bases = useBases()
  const navigate = useStudioNavigate()
  const { podScope, setPodScope } = usePodScope()
  const [q, setQ] = useUrlState({ lifecycle: 'all', lane: '', type: '', sort: 'updated' })
  const [shown, setShown] = useState(LIST_PAGE)
  const [now] = useState(() => Date.now())
  const labels = useMemo(() => (bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()), [bases])
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null

  const scoped = useMemo(() => filterLibrary(index.rows, { pod, lane: q.lane, type: q.type, sort: q.sort }), [index, pod, q.lane, q.type, q.sort])
  const counts = useMemo(() => Object.fromEntries(LIFECYCLE_TABS.map((t) => [t.id, scoped.filter((r) => inLifecycleTab(r, t.id)).length])), [scoped])
  const rows = useMemo(() => scoped.filter((r) => inLifecycleTab(r, q.lifecycle)), [scoped, q.lifecycle])
  const types = useMemo(() => [...new Set(index.rows.filter((r) => !pod || podOf(r.uri) === pod).map((r) => r.document.type))].sort(), [index, pod])
  const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
  const label = (slug: string) => labels.get(slug) ?? slug

  const columns: DsDataTableColumn<KbDocIndexRow>[] = [
    { id: 'title', header: 'Document', rowHeader: true, accessor: (r) => r.document.title, cell: (r) => <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink> },
    { id: 'pod', header: 'Pod', accessor: (r) => label(podOf(r.uri)) },
    { id: 'lane', header: 'Lane', accessor: (r) => r.document.lane },
    { id: 'type', header: 'Type', accessor: (r) => r.document.type },
    { id: 'lifecycle', header: 'Status', accessor: (r) => r.document.lifecycle, cell: (r) => <LifecycleChip lifecycle={r.document.lifecycle} /> },
    { id: 'clearance', header: 'Clearance', accessor: (r) => r.document.clearance, cell: (r) => <LockChip clearance={r.document.clearance} />, sortable: false },
    { id: 'updated', header: 'Updated', accessor: (r) => r.updated_at, cell: (r) => <span className="ks-dim">{relativeTime(r.updated_at, now)}</span> },
  ]

  return (
    <div className="ks-page ks-library">
      <h1 className="ks-page__title">Library</h1>
      <p className="ks-page__dek">
        Every document you can see{pod ? ` in ${label(pod)}` : ''}. Filters live in the address bar, so a filtered view can be shared.
      </p>

      <UnderlineTabs
        label="Lifecycle"
        tabs={LIFECYCLE_TABS.map((t) => ({ id: t.id, label: t.label, count: counts[t.id] ?? 0, testId: `lifecycle-${t.id}` }))}
        value={q.lifecycle as LifecycleTab}
        onChange={(id) => {
          setShown(LIST_PAGE)
          setQ({ lifecycle: id })
        }}
      />

      <div className="ks-filterbar" role="group" aria-label="Filters">
        <label className="ks-field">
          <span>Pod</span>
          <select className="ks-select" value={pod ?? ''} onChange={(e) => setPodScope(e.target.value || null)} data-testid="library-pod">
            <option value="">All pods</option>
            {bases.status === 'ready' ? bases.data.bases.map((b) => <option key={b.slug} value={b.slug}>{label(b.slug)}</option>) : null}
          </select>
        </label>
        <label className="ks-field">
          <span>Lane</span>
          <select className="ks-select" value={q.lane} onChange={(e) => setQ({ lane: e.target.value })} data-testid="library-lane">
            <option value="">Both lanes</option>
            <option value="law">law</option>
            <option value="evidence">evidence</option>
          </select>
        </label>
        <label className="ks-field">
          <span>Type</span>
          <select className="ks-select" value={q.type} onChange={(e) => setQ({ type: e.target.value })} data-testid="library-type">
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
            {q.type && !types.includes(q.type) ? <option value={q.type}>{q.type}</option> : null}
          </select>
        </label>
        <label className="ks-field">
          <span>Sort</span>
          <select className="ks-select" value={q.sort} onChange={(e) => setQ({ sort: e.target.value })} data-testid="library-sort">
            <option value="updated">Recently updated</option>
            <option value="title">Title A–Z</option>
          </select>
        </label>
        <span className="ks-dim ks-filterbar__count" data-testid="library-count" data-count={rows.length}>
          <span data-metric>{rows.length.toLocaleString()}</span> documents
        </span>
      </div>

      <div className="ks-library__table">
        <DsDataTable<KbDocIndexRow>
          caption="Documents"
          data={rows}
          columns={columns}
          getRowId={(r) => r.uri}
          getRowName={(r) => r.document.title}
          pageSize={25}
          rowActions={(r) => [
            { id: 'open', label: 'Open', onSelect: () => navigate(docPath(r.uri)) },
            { id: 'edit', label: 'Edit', onSelect: () => navigate(`/edit/${uriSegments(r.uri).join('/')}`) },
            { id: 'graph', label: 'View in Graph', onSelect: () => navigate(`/graph?focus=${encodeURIComponent(r.uri)}`) },
          ]}
          empty={{ title: 'Nothing here', description: 'No document matches these filters.' }}
        />
      </div>

      <ul className="ks-library__list" aria-label="Documents">
        {rows.length === 0 ? <li className="ks-dim">No document matches these filters.</li> : null}
        {rows.slice(0, shown).map((r) => (
          <li key={r.uri} className="ks-doccard" data-testid="library-card">
            <StudioLink href={docPath(r.uri)} className="ks-doccard__title">
              {r.document.title}
            </StudioLink>
            <span className="ks-doccard__meta">
              <LifecycleChip lifecycle={r.document.lifecycle} />
              <span className="ks-dim">
                {label(podOf(r.uri))} · {r.document.lane} · {r.document.type}
              </span>
              <LockChip clearance={r.document.clearance} />
            </span>
            <span className="ks-doccard__actions">
              <StudioLink href={`/edit/${uriSegments(r.uri).join('/')}`}>Edit</StudioLink>
              <StudioLink href={`/graph?focus=${encodeURIComponent(r.uri)}`}>View in Graph</StudioLink>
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
    </div>
  )
}
