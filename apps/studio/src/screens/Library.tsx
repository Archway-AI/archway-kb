'use client'

import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { DsDataTable, type DsDataTableColumn } from '@archwayai/docs-ui/data-table'
import { LifecycleChip, LockChip } from '../components/Chips.tsx'
import { OpenInGraph } from '../components/OpenInGraph.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { StudioLink, useBases, useDocIndex, useKb, usePodScope, useStudioNavigate, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import type { HighlightSet } from '../kb/graph-views.ts'
import { NARROW_QUERY, useMediaQuery } from '../kb/media.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { relativeTime } from '../kb/time.ts'
import { monthLabel, timelineGroups } from '../kb/timeline.ts'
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

export type LibraryView = 'table' | 'list' | 'timeline'
const VIEWS: readonly { id: LibraryView; label: string }[] = [
  { id: 'table', label: 'Table' },
  { id: 'list', label: 'List' },
  { id: 'timeline', label: 'Timeline' },
]

export type LibraryGroup = 'none' | 'pod' | 'type' | 'lane'
const GROUPS: readonly { id: LibraryGroup; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'pod', label: 'Pod' },
  { id: 'type', label: 'Type' },
  { id: 'lane', label: 'Lane' },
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
  if (index.status === 'loading') return <Loading label="Loading the library…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  return <Library index={index.data} />
}

function Library({ index }: { index: DocIndex }) {
  const { client } = useKb()
  const bases = useBases()
  const navigate = useStudioNavigate()
  const { podScope, setPodScope } = usePodScope()
  const narrow = useMediaQuery(NARROW_QUERY)
  const [q, setQ] = useUrlState({ lifecycle: 'all', lane: '', type: '', sort: 'updated', view: '', group: 'none' })
  const [windowEnd, setWindowEnd] = useState(LIBRARY_WINDOW)
  const [now] = useState(() => Date.now())
  const [preview, setPreview] = useState<{ uri: string; trigger: HTMLElement } | null>(null)
  // Link counts come from the vault graph, fetched the first time someone opens a preview.
  const [degrees, setDegrees] = useState<ReadonlyMap<string, Degrees> | 'loading' | 'error' | null>(null)
  const labels = useMemo(() => (bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()), [bases])
  const pod = podScope && index.rows.some((r) => podOf(r.uri) === podScope) ? podScope : null
  const view: LibraryView = q.view === 'table' || q.view === 'list' || q.view === 'timeline' ? q.view : narrow ? 'list' : 'table'
  const group: LibraryGroup = GROUPS.some((g) => g.id === q.group) ? (q.group as LibraryGroup) : 'none'

  const scoped = useMemo(() => filterLibrary(index.rows, { pod, lane: q.lane, type: q.type, sort: q.sort }), [index, pod, q.lane, q.type, q.sort])
  const counts = useMemo(() => Object.fromEntries(LIFECYCLE_TABS.map((t) => [t.id, scoped.filter((r) => inLifecycleTab(r, t.id)).length])), [scoped])
  const rows = useMemo(() => scoped.filter((r) => inLifecycleTab(r, q.lifecycle)), [scoped, q.lifecycle])
  const groups = useMemo(() => groupRows(rows, group), [rows, group])
  const byUri = useMemo(() => new Map(index.rows.map((r) => [r.uri, r])), [index])
  const types = useMemo(() => [...new Set(index.rows.filter((r) => !pod || podOf(r.uri) === pod).map((r) => r.document.type))].sort(), [index, pod])
  const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`
  const editPath = (uri: string) => `/edit/${uriSegments(uri).join('/')}`
  const label = (slug: string) => labels.get(slug) ?? slug
  const groupLabel = (key: string) => (group === 'pod' ? label(key) : key)
  const graphSet: HighlightSet = { source: 'library', filters: { ...(pod ? { pod } : {}), ...(q.lane ? { lane: q.lane } : {}), ...(q.type ? { type: q.type } : {}), ...(q.lifecycle !== 'all' ? { lifecycle: q.lifecycle } : {}) } }

  const openPreview = (uri: string, trigger: HTMLElement) => {
    setPreview({ uri, trigger })
    if (degrees === null || degrees === 'error') {
      setDegrees('loading')
      client.vaultGraph().then(
        (g) => setDegrees(new Map(g.nodes.map((n) => [n.uri, { inbound: n.inbound_count, outbound: n.outbound_count }]))),
        () => setDegrees('error'),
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
    openPreview(uri, button)
  }

  const previewButton = (r: KbDocIndexRow) => (
    <button
      type="button"
      className="ks-btn ks-library__preview-btn"
      data-preview-uri={r.uri}
      data-testid="library-preview"
      aria-haspopup="dialog"
      aria-expanded={preview?.uri === r.uri}
      onClick={(e) => (preview?.uri === r.uri ? setPreview(null) : openPreview(r.uri, e.currentTarget))}
    >
      Preview
    </button>
  )

  const columns: DsDataTableColumn<KbDocIndexRow>[] = [
    {
      id: 'title',
      header: 'Document',
      rowHeader: true,
      accessor: (r) => r.document.title,
      cell: (r) => (
        <span className="ks-library__title-cell">
          <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink>
          {previewButton(r)}
        </span>
      ),
    },
    { id: 'pod', header: 'Pod', accessor: (r) => label(podOf(r.uri)) },
    { id: 'lane', header: 'Lane', accessor: (r) => r.document.lane },
    { id: 'type', header: 'Type', accessor: (r) => r.document.type },
    { id: 'lifecycle', header: 'Status', accessor: (r) => r.document.lifecycle, cell: (r) => <LifecycleChip lifecycle={r.document.lifecycle} /> },
    { id: 'clearance', header: 'Clearance', accessor: (r) => r.document.clearance, cell: (r) => <LockChip clearance={r.document.clearance} />, sortable: false },
    { id: 'updated', header: 'Updated', accessor: (r) => r.updated_at, cell: (r) => <span className="ks-dim">{relativeTime(r.updated_at, now)}</span> },
  ]

  const resetWindow = () => setWindowEnd(LIBRARY_WINDOW)
  const previewRow = preview ? byUri.get(preview.uri) : undefined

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
          resetWindow()
          setQ({ lifecycle: id })
        }}
      />

      <div className="ks-filterbar" role="group" aria-label="Filters">
        <label className="ks-field">
          <span>Pod</span>
          <select className="ks-select" value={pod ?? ''} onChange={(e) => (resetWindow(), setPodScope(e.target.value || null))} data-testid="library-pod">
            <option value="">All pods</option>
            {bases.status === 'ready' ? bases.data.bases.map((b) => <option key={b.slug} value={b.slug}>{label(b.slug)}</option>) : null}
          </select>
        </label>
        <label className="ks-field">
          <span>Lane</span>
          <select className="ks-select" value={q.lane} onChange={(e) => (resetWindow(), setQ({ lane: e.target.value }))} data-testid="library-lane">
            <option value="">Both lanes</option>
            <option value="law">law</option>
            <option value="evidence">evidence</option>
          </select>
        </label>
        <label className="ks-field">
          <span>Type</span>
          <select className="ks-select" value={q.type} onChange={(e) => (resetWindow(), setQ({ type: e.target.value }))} data-testid="library-type">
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

      <div className="ks-library__bar">
        <Segmented label="View" value={view} onChange={(v) => (resetWindow(), setQ({ view: v }))} options={VIEWS} testId="library-view" />
        <Segmented label="Group by" value={group} onChange={(g) => (resetWindow(), setQ({ group: g }))} options={GROUPS} testId="library-group" />
        <span className="ks-library__spacer" />
        <OpenInGraph set={graphSet} pod={pod} testId="library-open-in-graph" />
      </div>

      <div className="ks-library__body" onKeyDown={onKeyDown}>
        {view === 'table' ? (
          groups.map((g) => (
            <section key={g.key || 'all'} className="ks-library__group" data-testid="library-group-section">
              {group !== 'none' ? (
                <h2 className="ks-library__group-head">
                  {groupLabel(g.key)} <span className="ks-dim" data-metric>{g.rows.length.toLocaleString()}</span>
                </h2>
              ) : null}
              <div className="ks-library__table">
                <DsDataTable<KbDocIndexRow>
                  caption={group === 'none' ? 'Documents' : `Documents · ${groupLabel(g.key)}`}
                  data={g.rows}
                  columns={columns}
                  getRowId={(r) => r.uri}
                  getRowName={(r) => r.document.title}
                  pageSize={25}
                  rowActions={(r) => [
                    { id: 'open', label: 'Open', onSelect: () => navigate(docPath(r.uri)) },
                    { id: 'edit', label: 'Edit', onSelect: () => navigate(editPath(r.uri)) },
                    { id: 'graph', label: 'View in Graph', onSelect: () => navigate(`/graph?focus=${encodeURIComponent(r.uri)}`) },
                  ]}
                  empty={{ title: 'Nothing here', description: 'No document matches these filters.' }}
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
            render={(list) =>
              view === 'list' ? (
                <ul className="ks-library__list" aria-label="Documents">
                  {list.map((r) => (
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
                        {previewButton(r)}
                        <StudioLink href={editPath(r.uri)}>Edit</StudioLink>
                        <StudioLink href={`/graph?focus=${encodeURIComponent(r.uri)}`}>View in Graph</StudioLink>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="ks-timeline" data-testid="library-timeline">
                  {timelineGroups(list).map((m) => (
                    <section key={m.month} className="ks-timeline__month">
                      <h3 className="ks-timeline__head">
                        {monthLabel(m.month)} <span className="ks-dim" data-metric>{m.rows.length.toLocaleString()}</span>
                      </h3>
                      <ol className="ks-timeline__rows">
                        {m.rows.map((r) => (
                          <li key={r.uri} className="ks-timeline__row">
                            <time className="ks-timeline__day ks-mono ks-dim" dateTime={r.updated_at}>
                              {r.updated_at.slice(5, 10)}
                            </time>
                            <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink>
                            <span className="ks-dim ks-timeline__why">
                              {label(podOf(r.uri))} · {r.document.type}
                            </span>
                            {previewButton(r)}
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
          row={previewRow}
          trigger={preview.trigger}
          podLabel={label(podOf(previewRow.uri))}
          degrees={degrees instanceof Map ? (degrees.get(previewRow.uri) ?? null) : degrees === 'error' ? 'error' : 'loading'}
          href={docPath(previewRow.uri)}
          now={now}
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
  render: (rows: KbDocIndexRow[]) => ReactNode
}) {
  const total = groups.reduce((s, g) => s + g.rows.length, 0)
  let budget = windowEnd
  const visible: { key: string; rows: KbDocIndexRow[]; of: number }[] = []
  for (const g of groups) {
    if (budget <= 0) break
    visible.push({ key: g.key, rows: g.rows.slice(0, budget), of: g.rows.length })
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
              {groupLabel(g.key)} <span className="ks-dim" data-metric>{g.of.toLocaleString()}</span>
            </h2>
          ) : null}
          {render(g.rows)}
        </section>
      ))}
      {total > shown ? (
        <p className="ks-library__more">
          <span className="ks-dim">
            Showing {shown.toLocaleString()} of {total.toLocaleString()}.
          </span>{' '}
          <button type="button" className="ks-btn" onClick={onMore} data-testid="library-more">
            Show next {Math.min(LIBRARY_WINDOW, total - shown).toLocaleString()}
          </button>
        </p>
      ) : null}
    </div>
  )
}

export function PreviewPopover({
  row,
  trigger,
  podLabel,
  degrees,
  href,
  now,
  onClose,
}: {
  row: KbDocIndexRow
  trigger: HTMLElement
  podLabel: string
  degrees: Degrees | null | 'loading' | 'error'
  href: string
  now: number
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')

  useEffect(() => {
    const place = () => {
      const r = trigger.getBoundingClientRect()
      const width = Math.min(520, window.innerWidth - 16)
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
      const below = r.bottom + 6
      const height = ref.current?.offsetHeight ?? 0
      const top = below + height > window.innerHeight - 8 && r.top - height - 6 > 8 ? r.top - height - 6 : below
      setPos({ top, left })
    }
    place()
    // The first place() runs before the popover has laid out (offsetHeight 0); measure again next frame
    // so a bottom-row popover flips above its trigger on first open.
    const frame = requestAnimationFrame(place)
    ref.current?.focus()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [trigger, row.uri])

  useEffect(() => {
    const close = () => {
      onClose()
      if (trigger.isConnected) trigger.focus()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || trigger.contains(t)) return
      onClose()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [onClose, trigger])

  const copy = () => {
    const done = () => setCopied('done')
    const fail = () => setCopied('failed')
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(row.uri).then(done, fail)
    else fail()
  }
  const d = row.document
  const count = (pick: (x: Degrees) => number) => (degrees === 'loading' ? '…' : degrees === 'error' || degrees === null ? '—' : pick(degrees).toLocaleString())

  return (
    <div
      ref={ref}
      className="ks-preview"
      role="dialog"
      aria-label={`Preview: ${d.title}`}
      tabIndex={-1}
      data-testid="library-preview-popover"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden', top: 0, left: 0 }}
    >
      <p className="ks-preview__title">{d.title}</p>
      {d.tldr ? <p className="ks-preview__tldr">{d.tldr}</p> : <p className="ks-preview__tldr ks-dim">No tldr yet.</p>}
      <dl className="ks-preview__props">
        <dt>Pod</dt>
        <dd>{podLabel}</dd>
        <dt>Lane</dt>
        <dd>{d.lane}</dd>
        <dt>Type</dt>
        <dd>{d.type}</dd>
        <dt>Status</dt>
        <dd>
          <LifecycleChip lifecycle={d.lifecycle} />
        </dd>
        <dt>Clearance</dt>
        <dd>
          <LockChip clearance={d.clearance} />
        </dd>
        <dt>Scope</dt>
        <dd>{d.scope}</dd>
        <dt>Updated</dt>
        <dd>{relativeTime(row.updated_at, now)}</dd>
        <dt>Links in</dt>
        <dd data-metric data-testid="preview-inbound">
          {count((x) => x.inbound)}
        </dd>
        <dt>Links out</dt>
        <dd data-metric data-testid="preview-outbound">
          {count((x) => x.outbound)}
        </dd>
      </dl>
      <p className="ks-preview__uri ks-mono ks-dim">{row.uri}</p>
      <div className="ks-preview__actions">
        <button type="button" className="ks-btn" onClick={copy} data-testid="preview-copy">
          {copied === 'done' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy URI'}
        </button>
        <StudioLink className="ks-btn ks-btn--primary" href={href} data-testid="preview-open">
          Open
        </StudioLink>
      </div>
    </div>
  )
}
