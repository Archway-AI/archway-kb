'use client'

import { useMemo, useState } from 'react'
import { BookOpen, ClipboardList, FileText, Gavel, NotebookPen, ScrollText, Ticket, Wrench } from 'lucide-react'
import { LifecycleChip } from '../components/Chips.tsx'
import { ErrorState } from '../components/States.tsx'
import { StudioLink, useBases, useDocIndex, useLiveStatus, useProposals, type DocIndex } from '../kb/context.tsx'
import { burstLabel, collapseBursts } from '../kb/bursts.ts'
import { HOME_METRIC_IDS, metricCounts, metricDef } from '../kb/metrics.ts'
import { podOf, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import { openCount } from '../kb/proposal-pages.ts'
import { relativeTime } from '../kb/time.ts'
import './home.css'

const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

const TYPE_ICON: Record<string, typeof FileText> = {
  policy: Gavel,
  runbook: Wrench,
  decision: ScrollText,
  spec: ClipboardList,
  meeting: NotebookPen,
  ticket: Ticket,
  report: BookOpen,
}

export function TypeTile({ type, count }: { type: string; count: number }) {
  const Icon = TYPE_ICON[type] ?? FileText
  return (
    <StudioLink href={`/library?type=${encodeURIComponent(type)}`} className="ks-typetile" data-testid="type-tile" data-type={type}>
      <span className="ks-typetile__icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <span className="ks-typetile__label">{type}</span>
      <span className="ks-typetile__count">{count.toLocaleString()}</span>
    </StudioLink>
  )
}

/** The empty-hub call to action on Home, pointing at the Day-0 setup guide. */
export function Day0Cta() {
  return (
    <div className="ks-day0" data-testid="day0">
      <strong>No knowledge yet.</strong>
      <span className="ks-muted">Five steps take this hub from empty to an agent that recalls it:</span>
      <ol className="ks-day0__steps">
        <li>Start: attach a Markdown or Obsidian folder, or create a pod</li>
        <li>Index it</li>
        <li>Connect an agent</li>
        <li>Run a first recall check</li>
      </ol>
      <StudioLink href="/pods/setup" className="ks-btn ks-btn--primary" data-testid="day0-setup-link">
        Open the Day-0 setup guide
      </StudioLink>
    </div>
  )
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

  const dek =
    data && podCount !== null ? (
      <>
        <span data-metric>{data.rows.length.toLocaleString()}</span> documents across <span data-metric>{podCount.toLocaleString()}</span> pod{podCount === 1 ? '' : 's'} ·{' '}
        {lastIndexedAt !== null ? `indexed ${relativeTime(lastIndexedAt, now)}` : lastChange ? `last change ${relativeTime(lastChange, now)}` : 'not indexed yet'}
      </>
    ) : (
      <span className="ks-skeleton" aria-label="Loading">—</span>
    )

  return (
    <div className="ks-page ks-home">
      <header className="ks-home__intro" data-ds-surface="docs">
        <p className="ks-eyebrow">Knowledge</p>
        <h1 className="ks-display">Knowledge</h1>
        <p className="ks-home__dek" data-testid="home-dek">
          {dek}
        </p>
      </header>

      {index.status === 'error' ? <ErrorState error={index.error} onRetry={index.reload} /> : null}

      <Attention data={data} open={openCount(proposals.data)} />

      <section className="ks-home__section" aria-labelledby="ks-home-pods">
        <h2 id="ks-home-pods" className="ks-home__section-title" data-ds-surface="docs">
          Your pods
        </h2>
        {bases.status === 'error' ? <ErrorState error={bases.error} onRetry={bases.reload} /> : null}
        {bases.status === 'loading' ? <p className="ks-dim">—</p> : null}
        {bases.status === 'ready' && (bases.data.bases.length === 0 || (data && data.rows.length === 0)) ? (
          <Day0Cta />
        ) : null}
        {bases.status === 'ready' && bases.data.bases.length > 0 && !(data && data.rows.length === 0) ? (
          <div className="ks-podgrid">
            {bases.data.bases.map((b) => {
              const rows = data?.rows.filter((r) => podOf(r.uri) === b.slug)
              const law = rows?.filter((r) => r.document.lane === 'law').length
              const evidence = rows?.filter((r) => r.document.lane === 'evidence').length
              return (
                <StudioLink key={b.id} href={`/library?pod=${encodeURIComponent(b.slug)}`} className="ks-podcell" data-testid="pod-card" data-kind={b.kind}>
                  <span className="ks-eyebrow ks-eyebrow--quiet">{b.kind}</span>
                  <span className="ks-podcell__title">{podLabel(b)}</span>
                  {b.description ? <span className="ks-podcell__desc">{b.description}</span> : null}
                  <span className="ks-podcell__counts">
                    <span className="ks-podcell__count" data-metric>
                      {(rows?.length ?? b.document_count).toLocaleString()}
                    </span>{' '}
                    <span className="ks-dim">docs</span>
                    <span className="ks-dim">
                      {' '}
                      · {law === undefined ? '—' : law.toLocaleString()} law · {evidence === undefined ? '—' : evidence.toLocaleString()} evidence
                    </span>
                  </span>
                </StudioLink>
              )
            })}
          </div>
        ) : null}
      </section>

      <Health data={data} now={now} />
      <Recent data={data} now={now} />
      <Types data={data} />
    </div>
  )
}

function Attention({ data, open }: { data: DocIndex | null; open: number | null }) {
  const broken = data ? data.rows.filter((r) => r.broken_links > 0).length : 0
  const items = [
    open ? { href: '/proposals', text: `${open.toLocaleString()} open proposal${open === 1 ? '' : 's'} waiting for a decision`, testId: 'attention-proposals' } : null,
    broken ? { href: '/health?queue=broken-links', text: `${broken.toLocaleString()} document${broken === 1 ? '' : 's'} with broken links`, testId: 'attention-broken' } : null,
  ].filter((x) => x !== null)
  if (items.length === 0) return null
  return (
    <section className="ks-attention" data-ds-surface="app" aria-label="Needs attention">
      {items.slice(0, 2).map((i) => (
        <StudioLink key={i.href} href={i.href} className="ks-attention__item" data-testid={i.testId}>
          <span className="ks-attention__dot" aria-hidden="true" />
          {i.text}
          <span className="ks-dim" aria-hidden="true">
            →
          </span>
        </StudioLink>
      ))}
    </section>
  )
}

function Health({ data, now }: { data: DocIndex | null; now: number }) {
  const counts = useMemo(() => metricCounts(data?.rows ?? null, now), [data, now])
  return (
    <section className="ks-home__section" aria-labelledby="ks-home-health">
      <h2 id="ks-home-health" className="ks-home__section-title" data-ds-surface="docs">
        Knowledge health
      </h2>
      <div className="ks-tiles">
        {HOME_METRIC_IDS.map((id) => {
          const m = metricDef(id)
          const n = counts.get(id) ?? null
          return (
            <div key={id} className="ks-tile" data-testid={`health-tile-${id}`}>
              <StudioLink href={`/health?queue=${id}`} className="ks-tile__link">
                <span className="ks-tile__label">{m.label}</span>
                <span className="ks-tile__value" data-metric data-count={n ?? ''}>
                  {n === null ? '—' : n.toLocaleString()}
                </span>
              </StudioLink>
              <details className="ks-tile__info">
                <summary aria-label={`What ${m.label} means`}>ⓘ</summary>
                <p>{m.description}</p>
              </details>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function Recent({ data, now }: { data: DocIndex | null; now: number }) {
  const entries = useMemo(() => {
    if (!data) return null
    const recent = [...data.rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 160)
    return collapseBursts(recent).slice(0, 8)
  }, [data])
  return (
    <section className="ks-home__section" aria-labelledby="ks-home-recent">
      <h2 id="ks-home-recent" className="ks-home__section-title" data-ds-surface="docs">
        Changed recently
      </h2>
      {entries === null ? <p className="ks-dim">—</p> : null}
      {entries ? (
        <ul className="ks-changes">
          {entries.map((e) =>
            e.kind === 'single' ? (
              <li key={e.row.uri} className="ks-change">
                <StudioLink href={docPath(e.row.uri)}>{e.row.document.title}</StudioLink>
                <LifecycleChip lifecycle={e.row.document.lifecycle} />
                <span className="ks-dim ks-change__when">{relativeTime(e.row.updated_at, now)}</span>
              </li>
            ) : (
              <li key={`burst:${e.at}:${e.rows[0]?.uri}`} className="ks-change ks-change--burst">
                <details data-testid="burst">
                  <summary>
                    <span>{burstLabel(e)}</span>
                    <span className="ks-dim ks-change__when">{relativeTime(e.at, now)}</span>
                  </summary>
                  <ul>
                    {e.rows.map((r) => (
                      <li key={r.uri}>
                        <StudioLink href={docPath(r.uri)}>{r.document.title}</StudioLink>
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            ),
          )}
        </ul>
      ) : null}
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
      <h2 id="ks-home-types" className="ks-home__section-title" data-ds-surface="docs">
        Browse by type
      </h2>
      {types === null ? <p className="ks-dim">—</p> : null}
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
