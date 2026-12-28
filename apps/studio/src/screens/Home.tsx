'use client'

import { DataTable, Steps } from '@archwayai/ui/ui'
import { useMemo, useState } from 'react'
import { ErrorState, IndexLoading, SlowRead } from '../components/States.tsx'
import { StudioLink, useBases, useDocIndex, useLiveStatus, usePodScope, useProposals, type DocIndex } from '../kb/context.tsx'
import { collapseBursts } from '../kb/bursts.ts'
import { HOME_METRIC_IDS, metricCounts, metricDef } from '../kb/metrics.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabel, podLabels } from '../kb/pods.ts'
import { openCount } from '../kb/proposal-pages.ts'
import { calendarDate } from '../components/DateField.tsx'
import { relativeTime } from '../kb/time.ts'
import './home.css'

const queuePath = (queue: string, pod: string | null) =>
  '/health?queue=' + queue + (pod ? '&pod=' + encodeURIComponent(pod) : '')

const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

export function TypeTile({ type, count }: { type: string; count: number }) {
  return (
    <StudioLink href={`/library?type=${encodeURIComponent(type)}`} className="ks-typetile" data-testid="type-tile" data-type={type}>
      <span className="ks-typetile__label">{type}</span>
      <span className="ks-typetile__count">· {count.toLocaleString()}</span>
    </StudioLink>
  )
}

/** The empty-hub call to action on Home, pointing at the Day-0 setup guide. */
export function Day0Cta() {
  return (
    <div className="ks-day0" data-testid="day0">
      <div><strong>No knowledge yet</strong><p>Start with a folder on your Knowledge server.</p></div>
      <Steps current={1} items={['Start', 'Index', 'Connect an agent', 'First question', 'Done']} />
      <StudioLink href="/pods/setup" className="ks-btn ks-btn--primary" data-testid="day0-setup-link">
        Set up Knowledge
      </StudioLink>
    </div>
  )
}

function recentDate(at: number | string, now: number) {
  const date = new Date(at)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) return 'Today, ' + date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit' })
  today.setDate(today.getDate() - 1)
  return date.toDateString() === today.toDateString() ? 'Yesterday' : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

export function HomeScreen() {
  const index = useDocIndex()
  const bases = useBases()
  const proposals = useProposals()
  const { lastIndexedAt } = useLiveStatus()
  const [now] = useState(() => Date.now())
  const data = index.status === 'ready' ? index.data : null
  const podCount = bases.status === 'ready' ? bases.data.bases.length : null
  const lastChange = useMemo(() => (data && data.rows.length ? data.rows.reduce((m, r) => (r.updated_at > m ? r.updated_at : m), '') : null), [data])

  const { podScope } = usePodScope()
  const scopeMissing = podScope && data?.rows.length && !data.rows.some(row => podOf(row.uri) === podScope)
  const rows = useMemo(() => {
    if (!data) return null
    return podScope && !scopeMissing ? data.rows.filter(row => podOf(row.uri) === podScope) : data.rows
  }, [data, podScope, scopeMissing])
  const counts = useMemo(() => metricCounts(rows, now), [rows, now])
  const brokenNames = rows && metricDef('broken-links').rows(rows, now)?.slice(0, 2).map(row => row.document.title)
  const oldest = proposals.data?.proposals.filter(p => p.status === 'open').map(p => p.created_at).sort()[0]
  const dek =
    data && podCount !== null ? (
      <>
        <span data-metric>{data.rows.length.toLocaleString()}</span> documents across <span data-metric>{podCount.toLocaleString()}</span> collection
        {podCount === 1 ? '' : 's'} ·{' '}
        {lastIndexedAt !== null ? `indexed ${relativeTime(lastIndexedAt, now)}` : lastChange ? `last change ${relativeTime(lastChange, now)}` : 'not indexed yet'}
      </>
    ) : null

  return (
    <div className="ks-page ks-home">
      <h1 className="ks-page__title">Home</h1>
      {[proposals, index, bases].some(read => read.status === 'loading') &&
        <SlowRead onRetry={() => {
          for (const read of [proposals, index, bases]) if (read.status === 'loading') read.reload()
        }} />}
      {proposals.status === 'error' && <ErrorState error={proposals.error} onRetry={proposals.reload} />}
      {!!scopeMissing && <p role="status">No indexed documents in this collection. Health counts cover all collections.</p>}
      <Attention
        loadingIndex={index.status === 'loading'}
        loadingProposals={proposals.status === 'loading'}
        oldest={oldest}
        names={brokenNames}
        broken={rows?.length ? counts.get('broken-links') ?? null : null}
        open={openCount(proposals.data)}
        partial={!!proposals.data?.nextCursor}
      />
      {index.status === 'error' && <ErrorState title="Could not load recent changes or link counts" error={index.error} onRetry={index.reload} />}
      <section className="ks-home__section" aria-labelledby="ks-home-pods">
        <h2 id="ks-home-pods" className="ks-home__section-title">
          Collections
        </h2>
        {bases.status === 'error' ? <ErrorState error={bases.error} onRetry={bases.reload} /> : null}
        {bases.status === 'loading' ? <IndexLoading label="Loading documents" /> : null}
        {bases.status === 'ready' && (bases.data.bases.length === 0 || (data && data.rows.length === 0)) ? <Day0Cta /> : null}
        {bases.status === 'ready' && bases.data.bases.length > 0 && !(data && data.rows.length === 0) ? (
          <div className="ks-podgrid">
            {bases.data.bases.map((b) => {
              const rows = data?.rows.filter((r) => podOf(r.uri) === b.slug)
              const count = rows?.length ?? b.document_count
              const pending = '—'
              return (
                <StudioLink key={b.id} href={`/library?pod=${encodeURIComponent(b.slug)}`} className="ks-podcell" data-testid="pod-card" data-kind={b.kind}>
                  <strong className="ks-podcell__title">{podLabel(b)}</strong>
                  <span className="ks-podcell__desc">{b.description || b.kind}</span>
                  {index.status === 'loading' ? <span className="ks-podcell__counts">Documents loading…</span> : <span className="ks-podcell__counts">
                    <strong>{count.toLocaleString()} {count === 1 ? 'document' : 'documents'}</strong>
                    {' · '}Rules {rows?.filter((r) => r.document.lane === 'law').length.toLocaleString() ?? pending}
                    {' · '}Evidence {rows?.filter((r) => r.document.lane === 'evidence').length.toLocaleString() ?? pending}
                  </span>}
                </StudioLink>
              )
            })}
          </div>
        ) : null}
        {dek && data?.rows.length !== 0 && index.status !== 'error' && bases.status !== 'error' && (
          <p className="ks-home__dek" data-testid="home-dek">{dek}</p>
        )}
      </section>

      {data?.rows.length !== 0 && <Health loading={index.status === 'loading'} counts={counts} />}

      {index.status !== 'error' && <Recent data={data} now={now} />}
      {index.status !== 'error' && data?.rows.length !== 0 && <Types data={data} />}
    </div>
  )
}

function Attention({ broken, open, partial, oldest, names, loadingProposals, loadingIndex }: {
  loadingIndex: boolean
  loadingProposals: boolean
  oldest: string | undefined
  names: string[] | null | undefined
  partial: boolean; broken: number | null; open: number | null }) {
  const { podScope } = usePodScope()
  if (!open && !partial && !loadingProposals && !loadingIndex && broken === null) return null
  const examples = names?.join(', ')
  return (
    <section className="ks-attention" data-ds-surface="app" aria-label="Needs attention">
      <h2>Needs you</h2>
      {loadingProposals && <div className="ks-review-row" aria-hidden><span className="ks-types-loading" /></div>}
      {!loadingProposals && open === 0 && !partial && (
        <div className="ks-review-row" role="status"><span>No open proposals</span></div>
      )}
      {(!!open || partial) && (
        <div className="ks-review-row">
          <span>
            <strong>{partial && !open ? 'Check for more proposals' :
              `${open?.toLocaleString()}${partial ? '+' : ''} change${open === 1 && !partial ? ' waits' : 's wait'} for your answer`}</strong>
            {oldest && <small className="block ks-muted">{partial ? 'Oldest shown' : 'Oldest'} from {calendarDate(oldest)}</small>}
          </span>
          <StudioLink href="/proposals" className="ks-btn" data-testid="attention-proposals">Review</StudioLink>
        </div>
      )}
      {(loadingIndex || broken !== null) && (
        <div className="ks-review-row" role="status">
          {loadingIndex ? <span className="ks-muted">Checking links…</span> : !broken ? <span>No broken links</span> : <>
            <span className="min-w-0">
              <strong>{broken.toLocaleString()} {broken === 1 ? 'document has a broken link' : 'documents have broken links'}</strong>
              {examples && <small className="block truncate ks-muted" title={examples}>{examples}</small>}
            </span>
            <StudioLink href={queuePath('broken-links', podScope)} className="ks-btn" data-testid="attention-broken">See them</StudioLink>
          </>}
        </div>
      )}
    </section>
  )
}

function Health({ counts, loading }: { loading: boolean; counts: ReturnType<typeof metricCounts> }) {
  const { podScope } = usePodScope()
  return (
    <section className="ks-home__section" aria-labelledby="ks-home-health">
      <h2 id="ks-home-health" className="ks-home__section-title">
        Knowledge health
      </h2>
      <div className="ks-home-metrics">
        {HOME_METRIC_IDS.map(id => {
          const metric = metricDef(id)
          const label = id === 'zombie-active' ? 'Replaced but still active'
            : id === 'overdue-runbooks' ? 'Runbooks past end date' : metric.label
          const value = loading ? '…' : counts.get(id) ?? '—'
          return <StudioLink key={id} title={metric.description} aria-label={`${label} · ${loading ? 'Loading' : value}`}
            data-testid={'health-tile-' + id} href={queuePath(id, podScope)}>
            <span className="ks-muted">{label}</span>
            <strong>{value}</strong>
          </StudioLink>
        })}
      </div>
    </section>
  )
}

function Recent({ data, now }: { data: DocIndex | null; now: number }) {
  const bases = useBases()
  const labels = podLabels(bases.data?.bases ?? [])
  const entries = useMemo(() => {
    if (!data) return null
    const recent = [...data.rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 160)
    return collapseBursts(recent).slice(0, 8)
  }, [data])
  const grouped = entries?.some((entry) => entry.kind === 'burst')
  return (
    <section className="ks-home__section" aria-label="Changed recently" data-grouped={grouped || undefined}>
      {entries === null ? (
        <div className="ks-recent-loading">
          <div aria-hidden><span>Changed recently</span><span>Collection</span><span>Kind</span><span>Changed</span></div>
          <IndexLoading label="Loading recent changes" rows={4} />
        </div>
      ) : entries.length === 0 ? (
        <div className="ks-table-wrap">
          <table className="ks-table ks-recent-empty" aria-label="Changed recently">
            <thead><tr><th>Changed recently</th><th>Collection</th><th>Kind</th><th>Changed</th></tr></thead>
            <tbody><tr><td colSpan={4}>Recent changes appear here after you index documents.</td></tr></tbody>
          </table>
        </div>
      ) : (
        <>
        <div className="ks-recent-phone" aria-hidden>Changed recently</div>
        <DataTable
          label="Changed recently"
          rows={entries}
          rowId={(e) => e.kind === 'single' ? e.row.uri : e.at}
          columns={[
            { id: 'title', label: 'Changed recently', phone: 'primary', cell: (e) => e.kind === 'single' ? (
              <><StudioLink title={e.row.document.title} href={docPath(e.row.uri)}>{e.row.document.title}</StudioLink>{e.row.document.tldr && <small className="block ks-muted">{e.row.document.tldr}</small>}</>
            ) : (
              <details data-testid="burst"><summary>{e.rows.length.toLocaleString()} documents changed together<small className="block ks-dim">See group</small></summary>
                <ul>
                  {e.rows.map((r) => (
                    <li key={r.uri}>
                      <StudioLink title={r.document.title} href={docPath(r.uri)}>{r.document.title}</StudioLink>
                      <small className="block">{labels.get(podOf(r.uri)) ?? podOf(r.uri)} · {r.document.lane === 'law' ? 'Rule' : 'Evidence'}</small>
                    </li>
                  ))}
                </ul>
              </details>
            ) },
            { id: 'collection', label: 'Collection', phone: 'secondary', cell: (e) => e.kind === 'single' ? (
              <>{labels.get(podOf(e.row.uri)) ?? podOf(e.row.uri)}{grouped && <span className="ks-recent-kind"> · {e.row.document.lane === 'law' ? 'Rule' : 'Evidence'}</span>}</>
            ) : null },
            { id: 'kind', label: 'Kind', cell: (e) => e.kind === 'burst' ? null : e.row.document.lane === 'law' ? 'Rule' : 'Evidence' },
            { id: 'changed', label: 'Changed', phone: 'value', cell: (e) => (grouped ? recentDate : relativeTime)(e.kind === 'single' ? e.row.updated_at : e.at, now) },
          ]}
        />
        </>
      )}
    </section>
  )
}

function Types({ data }: { data: DocIndex | null }) {
  const types = useMemo(() => {
    if (!data) return null
    const c = new Map<string, number>()
    for (const r of data.rows) c.set(r.document.type, (c.get(r.document.type) ?? 0) + 1)
    return [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [data])
  return (
    <section className="ks-home__section" aria-labelledby="ks-home-types">
      <h2 id="ks-home-types" className="ks-home__section-title">
        Browse by type
      </h2>
      {types === null && <div className="ks-types-loading" aria-label="Loading types" />}
      {types ? (
        <div className="ks-typegrid">
          {types.map(([t, n]) => (
            <TypeTile key={t} type={t} count={n} />
          ))}
        </div>
      ) : null}
    </section>
  )
}
