'use client'

import { Disclosure } from '@archwayai/ui/ui'
import { BookOpen, ListFilter, Search } from 'lucide-react'
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { useStudioNavigation } from '../kb/navigation.tsx'
import { visibility } from '../kb/document-facts.ts'
import { Browse, ToolbarSelect } from '../components/StudioShell.tsx'
import { Badge, Button, DataTable, EmptyState, FilterChips, ListControls, Popover, PopoverTrigger, PopoverContent, SelectField, SidePanel, type DataTableColumn } from '@archwayai/ui/ui'
import { LifecycleChip, LockChip } from '../components/Chips.tsx'
import { OpenInGraph, useMapSelection } from '../components/OpenInGraph.tsx'
import { ErrorState, IndexLoading } from '../components/States.tsx'
import { StudioLink, useBases, useDocIndex, useKb, usePodScope, useStudioNavigate, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import type { HighlightSet } from '../kb/graph-views.ts'
import { NARROW_QUERY, useMediaQuery } from '../kb/media.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { monthLabel, timelineGroups } from '../kb/timeline.ts'
import { useUrlState } from '../kb/url-state.ts'
import './library.css'

export const LIFECYCLE_TABS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'draft', label: 'Draft' },
  { id: 'superseded', label: 'Replaced' },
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
  folder?: string
  lane: string
  type: string
  sort: string
}

export function filterLibrary(rows: readonly KbDocIndexRow[], f: LibraryFilter): KbDocIndexRow[] {
  const out = rows.filter(
    (r) =>
      (!f.folder ||
        uriSegments(r.uri)
          .slice(2, -1)
          .join('/')
          .concat('/')
          .startsWith(f.folder + '/')) &&
      (!f.pod || podOf(r.uri) === f.pod) &&
      (!f.lane || r.document.lane === f.lane) &&
      (!f.type || r.document.type === f.type)
  )
  return out.sort(
    f.sort === 'title'
      ? (a, b) => a.document.title.localeCompare(b.document.title)
      : (a, b) => b.updated_at.localeCompare(a.updated_at) || a.uri.localeCompare(b.uri)
  )
}

export type LibraryView = 'table' | 'list' | 'timeline'
const VIEWS: readonly { id: LibraryView; label: string }[] = [
  { id: 'table', label: 'Table' },
  { id: 'list', label: 'List' },
  { id: 'timeline', label: 'Timeline' },
]

export type LibraryGroup = 'none' | 'pod' | 'type' | 'lane'
const GROUPS: readonly { id: LibraryGroup; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'pod', label: 'Collection' },
  { id: 'type', label: 'Type' },
  { id: 'lane', label: 'Kind' },
]

/** Rows split by pod, type or lane, groups in key order; one unnamed group when `by` is none. */
export function groupRows(rows: readonly KbDocIndexRow[], by: LibraryGroup): { key: string; rows: KbDocIndexRow[] }[] {
  if (by === 'none') return [{ key: '', rows: [...rows] }]
  const keyOf = (r: KbDocIndexRow) => (by === 'pod' ? podOf(r.uri) : by === 'type' ? r.document.type : r.document.lane)
  const map = new Map<string, KbDocIndexRow[]>()
  for (const r of rows) {
    const k = keyOf(r)
    const list = map.get(k)
    if (list) list.push(r)
    else map.set(k, [r])
  }
  return [...map].sort(([a], [b]) => a.localeCompare(b)).map(([key, list]) => ({ key, rows: list }))
}

/** List and Timeline render at most this many rows at once; the rest come a window at a time. */
export const LIBRARY_WINDOW = 500

export interface Degrees {
  inbound: number
  outbound: number
}

export function LibraryScreen() {
  const index = useDocIndex()
  if (index.status === 'loading')
    return <>
      <div className="ks-loading-tabs" aria-hidden="true"><strong>Active</strong><span>Draft</span><span>Replaced</span></div>
      <IndexLoading rows={6} onRetry={index.reload} label="Loading the library…" />
    </>
  if (index.status === 'error') return <div className="ks-library-failure"><ErrorState title="The library did not load" error={index.error} onRetry={index.reload} home /></div>
  return <Library index={index.data} />
}

function Library({ index }: { index: DocIndex }) {
  const { client, setUi } = useKb()
  const navigate = useStudioNavigate()
  const bases = useBases()
  const [filterOpen, setFilterOpen] = useState(false)
  const [tableLimit, setTableLimit] = useState(25)
  const embedded = useStudioNavigation().mode === 'host'
  const restored = useMapSelection()
  const [query, setQuery] = useState(restored?.query ?? '')
  const { podScope, setPodScope } = usePodScope()
  const narrow = useMediaQuery(NARROW_QUERY)
  const [q, setQ] = useUrlState({ pod: '', folder: '', lifecycle: 'all', lane: '', type: '', sort: 'updated', view: '', group: 'none' })
  const [windowEnd, setWindowEnd] = useState(LIBRARY_WINDOW)
  const [now] = useState(() => Date.now())
  const [preview, setPreview] = useState<string | null>(null)
  // Link counts come from the vault graph, fetched the first time someone opens a preview.
  const [degrees, setDegrees] = useState<ReadonlyMap<string, Degrees> | 'loading' | 'error' | null>(null)
  const labels = useMemo(() => (bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()), [bases])
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const view: LibraryView = q.view === 'table' || q.view === 'list' || q.view === 'timeline' ? q.view : narrow && !embedded ? 'list' : 'table'
  const group: LibraryGroup = GROUPS.some((g) => g.id === q.group) ? (q.group as LibraryGroup) : 'none'

  const scoped = useMemo(
    () => filterLibrary(index.rows, { pod, folder: q.folder, lane: q.lane, type: q.type, sort: q.sort }),
    [index, pod, q.folder, q.lane, q.type, q.sort]
  )
  const counts = useMemo(() => Object.fromEntries(LIFECYCLE_TABS.map((t) => [t.id, scoped.filter((r) => inLifecycleTab(r, t.id)).length])), [scoped])
  const rows = useMemo(
    () =>
      scoped.filter(
        (r) => inLifecycleTab(r, q.lifecycle) && [r.document.title, r.uri, r.document.tldr].some((v) => v?.toLowerCase().includes(query.trim().toLowerCase()))
      ),
    [scoped, q.lifecycle, query]
  )
  const groups = useMemo(() => groupRows(rows, group), [rows, group])
  const byUri = useMemo(() => new Map(index.rows.map((r) => [r.uri, r])), [index])
  const types = useMemo(() => [...new Set(index.rows.filter((r) => !pod || podOf(r.uri) === pod).map((r) => r.document.type))].sort(), [index, pod])
  const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

  const label = (slug: string) => labels.get(slug) ?? slug
  const groupLabel = (key: string) => (group === 'pod' ? label(key) : key)
  const graphSet: HighlightSet = {
    source: 'library',
    filters: {
      ...(pod ? { pod } : {}),
      ...(q.folder ? { folder: q.folder } : {}),
      ...(q.lane ? { lane: q.lane } : {}),
      ...(q.type ? { type: q.type } : {}),
      ...(q.lifecycle !== 'all' ? { lifecycle: q.lifecycle } : {}),
    },
  }

  const openPreview = (uri: string) => {
    setPreview(uri)
    setUi({ treeDocument: uri })
    if (degrees === null || degrees === 'error') {
      setDegrees('loading')
      client.vaultGraph().then(
        (g) => setDegrees(new Map(g.nodes.map((n) => [n.uri, { inbound: n.inbound_count, outbound: n.outbound_count }]))),
        () => setDegrees('error')
      )
    }
  }

  // Space or `p` on a focused row (its title link or any control in it) previews that row.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key !== ' ' && e.key !== 'p') return
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const target = e.target as HTMLElement
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (e.key === ' ' && target.tagName === 'BUTTON') return
    const row = target.closest('tr, li')
    const button = row?.querySelector<HTMLElement>('[data-preview-uri]')
    const uri = button?.dataset.previewUri
    if (!uri || !button) return
    e.preventDefault()
    openPreview(uri)
  }

  const titleLink = (r: KbDocIndexRow) => (
    <StudioLink href={docPath(r.uri)} title={r.document.title} data-preview-uri={r.uri} data-testid="library-preview" aria-keyshortcuts="Space p">
      {r.document.title}
    </StudioLink>
  )
  const rowContent = (r: KbDocIndexRow) => (
    <>
      <div className="ks-doccard__title">
        {titleLink(r)} <LockChip clearance={r.document.clearance} />
        <small>{r.document.tldr}</small>
      </div>
      <span className="ks-row-state"><LifecycleChip lifecycle={r.document.lifecycle} /></span>
      <span className="ks-row-kind" title={r.document.type}>
        <Badge>{r.document.lane === 'law' ? 'Rule' : 'Evidence'}</Badge>
      </span>
      <span className="ks-row-collection">
        {label(podOf(r.uri))}<span className="ks-row-kind-inline">, {r.document.lane === 'law' ? 'Rule' : 'Evidence'}</span>
      </span>
      <time dateTime={r.updated_at}>{shortDate(r.updated_at)}</time>
    </>
  )
  useEffect(() => {
    if (!preview) return
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest('.aui-side-panel')) setPreview(null)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [preview])

  const columns: DataTableColumn<KbDocIndexRow>[] = [
    {
      id: 'title',
      label: 'Document',
      phone: 'primary',
      sort: (a, b) => a.document.title.localeCompare(b.document.title),
      cell: (r) => (
        <span className="ks-library__title-cell">
          {titleLink(r)}
          <LockChip clearance={r.document.clearance} />
        </span>
      ),
    },
    { id: 'pod', label: 'Collection', phone: 'secondary', cell: (r) => label(podOf(r.uri)) + (narrow ? r.document.lane === 'law' ? ', Rule' : ', Evidence' : '') },
    { id: 'lane', label: 'Kind', cell: (r) => <span title={r.document.type}>{r.document.lane === 'law' ? 'Rule' : 'Evidence'}</span> },
    { id: 'status', label: 'Status', phone: 'state', cell: (r) => <LifecycleChip lifecycle={r.document.lifecycle} /> },
    {
      id: 'updated',
      label: 'Changed',
      phone: 'value',
      sort: (a, b) => a.updated_at.localeCompare(b.updated_at),
      cell: (r) => <time dateTime={r.updated_at}>{shortDate(r.updated_at)}</time>,
    },
  ]

  const resetWindow = () => setWindowEnd(LIBRARY_WINDOW)
  const previewRow = preview ? byUri.get(preview) : undefined

  if (!index.rows.length)
    return (
      <EmptyState
        icon={<BookOpen />}
        title="No knowledge yet"
        description={<span className="ks-empty-guidance">Add the documents your team and your agents work from. It takes five steps.</span>}
        secondaryLabel="New document"
        onSecondary={() => navigate('/new')}
        primaryLabel="Set up Knowledge"
        onPrimary={() => navigate('/pods/setup')}
      />
    )
  return (
    <div className="ks-page ks-library" data-view={view} data-preview={!!previewRow}>
      <h1 className="ks-page__title">Library</h1>
      <ListControls
        label="Search documents"
        placeholder="Search documents"
        query={query}
        onSearch={setQuery}
        appliedFilters={[
          ...(q.folder ? [{ id: 'folder', label: q.folder, onRemove: () => setQ({ folder: '' }) }] : []),
          ...(pod ? [{ id: 'pod', label: label(pod), onRemove: () => setPodScope(null) }] : []),
          ...(['lane', 'type'] as const)
            .filter((k) => q[k])
            .map((k) => ({ id: k, label: q[k] === 'law' ? 'Rule' : q[k].charAt(0).toUpperCase() + q[k].slice(1), onRemove: () => setQ({ [k]: '' }) })),
        ]}
      >
        <FilterChips
          label="Status"
          options={LIFECYCLE_TABS.map((t) => ({ value: t.id, label: t.label, count: counts[t.id] ?? 0 }))}
          value={q.lifecycle}
          onValueChange={(lifecycle) => {
            resetWindow()
            setQ({ lifecycle })
          }}
        />
        <Popover open={filterOpen} onOpenChange={setFilterOpen}>
          <PopoverTrigger asChild><Button className="ks-library-filter" variant="secondary"><ListFilter size={14} aria-hidden /> Filter</Button></PopoverTrigger>
          <PopoverContent align="end" alignOffset={narrow ? 0 : -129} aria-label="Filter documents" className="ks-library-options">
            <div className="ks-filter-fields">
              <label>
                Kind
                <SelectField
                  aria-label="Kind"
                  value={q.lane || '*'}
                  options={[
                    { value: '*', label: 'All kinds' },
                    { value: 'law', label: 'Rule' },
                    { value: 'evidence', label: 'Evidence' },
                  ]}
                  onValueChange={(v) => setQ({ lane: v === '*' ? '' : v })}
                />
              </label>
              <label>
                Type
                <SelectField
                  aria-label="Type"
                  value={q.type || '*'}
                  options={[{ value: '*', label: 'All types' }, ...types.map((t) => ({ value: t, label: t }))]}
                  onValueChange={(v) => setQ({ type: v === '*' ? '' : v })}
                />
              </label>
              <label>
                Sort
                <SelectField
                  aria-label="Sort"
                  value={q.sort}
                  options={[
                    { value: 'updated', label: 'Recently changed' },
                    { value: 'title', label: 'Title A to Z' },
                  ]}
                  onValueChange={(sort) => setQ({ sort })}
                />
                <small>Or sort by title.</small>
              </label>
              <label>
                Group by
                <SelectField
                  aria-label="Group by"
                  value={group}
                  options={GROUPS.map((g) => ({ value: g.id, label: g.label }))}
                  onValueChange={(group) => setQ({ group })}
                />
                <small>{group === 'pod' ? 'Other choices are None, Type and Kind.' : 'Choose None, Collection, Type or Kind.'}</small>
              </label>
              <div className="ks-library-filter-actions">
              <button type="button" className="ks-btn" onClick={() => {
                setQuery('')
                setPodScope(null)
                setQ({ folder: '', pod: '', lifecycle: 'all', lane: '', type: '', group: 'none', sort: 'updated' })
                resetWindow()
              }}>Clear filters</button>
              <OpenInGraph set={graphSet} pod={pod} testId="library-open-in-graph"
                filtered={query.trim() ? { query, type: '*', status: '*', uris: new Set(rows.map(r => r.uri)) } : undefined} />
              <Button variant="secondary" onClick={() => setFilterOpen(false)}>Done</Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
        <div className="ks-library-tools">
          <ToolbarSelect
            aria-label="Collection"
            value={pod ?? '*'}
            options={[{ value: '*', label: 'All collections' }, ...(bases.data?.bases ?? []).map((b) => ({ value: b.slug, label: label(b.slug) }))]}
            onValueChange={(v) => setPodScope(v === '*' ? null : v)}
          />
          <Browse />
        </div>
        <div className="ks-library-view">
          <ToolbarSelect
            aria-label="View"
            value={view}
            options={VIEWS.map((v) => ({ value: v.id, label: embedded ? v.label : 'View · ' + v.label }))}
            onValueChange={(view) => {
              resetWindow()
              setQ({ view })
            }}
          />
        </div>
      </ListControls>
      <span className="ks-visually-hidden" data-testid="library-count" data-count={rows.length}>
        {rows.length} documents
      </span>
      {!rows.length && (
        <EmptyState
          icon={<Search />}
          title="No documents found"
          description={`No ${q.lifecycle === 'active' ? 'active ' : ''}document matches your search. Try fewer words or another collection.`}
          secondaryLabel="Clear search and filters"
          onSecondary={() => {
            setQuery('')
            setPodScope(null)
            setQ({ folder: '', pod: '', lane: '', type: '', lifecycle: 'all' })
          }}
        />
      )}
      <div
        className="ks-library__body"
        onKeyDown={onKeyDown}
        onClick={(e) => {
          const el = e.target
          if (!(el instanceof Element) || el.closest('a,button,input')) return
          const link = el.closest('tr,li')?.querySelector<HTMLElement>('[data-preview-uri]')
          if (link?.dataset.previewUri) {
            link.focus({ preventScroll: true })
            openPreview(link.dataset.previewUri)
          }
        }}
      >
        {!rows.length ? null : view === 'table' ? (
          groups.map((g) => (
            <section key={g.key || 'all'} className="ks-library__group" data-testid="library-group-section">
              {group !== 'none' ? (
                <h2 className="ks-library__group-head">
                  {groupLabel(g.key)}{' '}
                  <span className="ks-dim" data-metric>
                    {g.rows.length.toLocaleString()}
                  </span>
                </h2>
              ) : null}
              {g.rows.length > tableLimit && <p className="ks-sort-note">Sorts the loaded rows</p>}
              <div className="ks-library__table" data-complete={g.rows.length <= tableLimit}>
                <DataTable
                  label={group === 'none' ? 'Documents' : groupLabel(g.key)}
                  rows={g.rows.slice(0, tableLimit)}
                  columns={columns}
                  compactColumns={['title', 'pod', 'status', 'updated']}
                  rowId={(r) => r.uri}
                  rowLabel={(r) => r.document.title}
                  currentId={preview ?? undefined}
                  total={g.rows.length}
                  onShowMore={() => setTableLimit((n) => n + 25)}
                />
              </div>
            </section>
          ))
        ) : (
          <WindowedGroups
            groups={groups}
            grouped={group !== 'none'}
            groupLabel={groupLabel}
            windowEnd={windowEnd}
            onMore={() => setWindowEnd((n) => n + LIBRARY_WINDOW)}
            render={(list, all) =>
              view === 'list' ? (
                <ul className="ks-library__list" aria-label="Documents">
                  {list.map((r) => (
                    <li key={r.uri} className="ks-doccard" data-testid="library-card">
                      {rowContent(r)}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="ks-timeline" data-testid="library-timeline">
                  {timelineGroups(list, all).map((m) => (
                    <section key={m.month} className="ks-timeline__month">
                      <h3 className="ks-timeline__head">
                        {monthLabel(m.month).replace(new RegExp(' ' + new Date(now).getUTCFullYear() + '$'), '')}{' '}
                        <span className="ks-dim" data-metric>
                          {m.total.toLocaleString()} {m.total === 1 ? 'document' : 'documents'}
                        </span>
                      </h3>
                      <ol className="ks-timeline__rows">
                        {m.rows.map((r) => (
                          <li key={r.uri} className="ks-timeline__row">
                            {rowContent(r)}
                          </li>
                        ))}
                      </ol>
                    </section>
                  ))}
                </div>
              )
            }
          />
        )}
      </div>

      {preview && previewRow ? (
        <PreviewPopover
          key={preview}
          onRetry={() => openPreview(preview)}
          row={previewRow}
          podLabel={label(podOf(previewRow.uri))}
          degrees={degrees instanceof Map ? (degrees.get(previewRow.uri) ?? null) : degrees === 'error' ? 'error' : 'loading'}
          href={docPath(previewRow.uri)}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  )
}

/** Renders groups in order but never more than `windowEnd` rows in total; the rest wait behind one button. */
function WindowedGroups({
  groups,
  grouped,
  groupLabel,
  windowEnd,
  onMore,
  render,
}: {
  groups: { key: string; rows: KbDocIndexRow[] }[]
  grouped: boolean
  groupLabel: (key: string) => string
  windowEnd: number
  onMore: () => void
  render: (rows: KbDocIndexRow[], all: KbDocIndexRow[]) => ReactNode
}) {
  const total = groups.reduce((s, g) => s + g.rows.length, 0)
  let budget = windowEnd
  const visible: { key: string; rows: KbDocIndexRow[]; all: KbDocIndexRow[] }[] = []
  for (const g of groups) {
    if (budget <= 0) break
    visible.push({ key: g.key, rows: g.rows.slice(0, budget), all: g.rows })
    budget -= g.rows.length
  }
  if (total === 0) return <p className="ks-dim">No document matches these filters.</p>
  const shown = Math.min(total, windowEnd)
  return (
    <div className="ks-library__windowed" data-testid="library-windowed" data-shown={shown} data-total={total}>
      {visible.map((g) => (
        <section key={g.key || 'all'} className="ks-library__group" data-testid="library-group-section">
          {grouped ? (
            <h2 className="ks-library__group-head">
              {groupLabel(g.key)}{' '}
              <span className="ks-dim" data-metric>
                {g.all.length.toLocaleString()}
              </span>
            </h2>
          ) : null}
          {render(g.rows, g.all)}
        </section>
      ))}
      {total > shown ? (
        <p className="ks-library__more">
          <span className="ks-dim">
            Showing {shown.toLocaleString()} of {total.toLocaleString()}.
          </span>{' '}
          <button type="button" className="ks-btn" onClick={onMore} data-testid="library-more">
            Show more ({Math.min(LIBRARY_WINDOW, total - shown).toLocaleString()})
          </button>
        </p>
      ) : null}
    </div>
  )
}

export function PreviewPopover({
  row,
  podLabel,
  degrees,
  onRetry,
  href,
  onClose,
}: {
  row: KbDocIndexRow
  podLabel: string
  onRetry?: () => void
  degrees: Degrees | null | 'loading' | 'error'
  href: string
  onClose: () => void
}) {
  const navigation = useStudioNavigation()
  const [feedback, setFeedback] = useState('')
  const copy = async (address: boolean) => {
    try {
      const value = address ? row.uri : new URL(navigation.href(href), window.location.href).href
      await navigator.clipboard.writeText(value)
      setFeedback(address ? 'Agent address copied' : 'Link copied')
    } catch {
      setFeedback('Copy failed')
    }
  }
  const d = row.document
  const unavailable = degrees === 'error' || degrees === null
  const count = (pick: (x: Degrees) => number) => (degrees === 'loading' ? '…' : unavailable ? 'Unavailable' : pick(degrees).toLocaleString() + (pick(degrees) === 1 ? ' document' : ' documents'))

  const narrow = useMediaQuery(NARROW_QUERY)
  const actions = (
    <div className="ks-preview__actions">
      {feedback && <span role="status">{feedback}</span>}
      <StudioLink className="ks-btn ks-btn--primary" href={href} data-testid="preview-open">Open</StudioLink>
      <button type="button" className="ks-btn" onClick={() => copy(false)} data-testid="preview-copy">Copy link</button>
      <StudioLink className="ks-btn" href={'/edit/' + uriSegments(row.uri).join('/')}>Edit</StudioLink>
      <StudioLink className="ks-btn" href={'/graph?focus=' + encodeURIComponent(row.uri)}>Map</StudioLink>
    </div>
  )
  return (
    <SidePanel
      title={d.title}
      subtitle={podLabel}
      recordKey={row.uri}
      onClose={onClose}
      footer={narrow ? null : actions}
    >
      <div data-testid="library-preview-popover">
        {d.tldr ? <p className="ks-preview__tldr">{d.tldr}</p> : <p className="ks-preview__tldr ks-dim">No summary yet.</p>}
        <dl className="ks-preview__props">
          <dt>Status</dt>
          <dd>
            <LifecycleChip lifecycle={d.lifecycle} />
          </dd>

          <dt>Kind</dt>
          <dd>{d.lane === 'law' ? 'Rule' : 'Evidence'}</dd>
          {narrow && <><dt>Type</dt><dd>{d.type}</dd></>}
          <dt>Who sees it</dt>
          <dd>{visibility(d, podLabel)}</dd>
          <dt>Changed</dt>
          <dd>{shortDate(row.updated_at)}</dd>
          <dt>Linked from</dt>
          <dd data-metric data-testid="preview-inbound">
            {count((x) => x.inbound)}
          </dd>
        </dl>
        <dl className="ks-preview__props">
          {!narrow && <><dt>Type</dt><dd>{d.type}</dd></>}
          <dt>Links out</dt>
          <dd data-metric data-testid="preview-outbound" data-unavailable={unavailable || undefined}>
            {count((x) => x.outbound)}
          </dd>
        </dl>
        {degrees === 'error' && <p className="ks-notice ks-preview__error" data-tone="danger" role="alert">Could not load links <button className="ks-btn" onClick={onRetry}>Try again</button></p>}
        {narrow && actions}
        <Disclosure summary="For developers">
          <p className="ks-preview__uri ks-mono ks-dim">{row.uri} · {d.scope} · {d.clearance}</p>
          <button className="ks-btn" onClick={() => copy(true)}>Copy agent address</button>
        </Disclosure>
      </div>
    </SidePanel>
  )
}

export function shortDate(date: string) {
  return new Date(date).toLocaleDateString('en-GB', {
    year: new Date(date).getUTCFullYear() === new Date().getUTCFullYear() ? undefined : 'numeric',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })
}
