'use client'

import { LockKeyhole } from 'lucide-react'
import { classifyActor } from '../kb/actors.ts'
import { Disclosure, EmptyState } from '@archwayai/ui/ui'
import { SidePanel } from '@archwayai/ui/ui'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { z } from 'zod'
import type { KbRetrievalTelemetry } from '@archwayai/kb-contract'
import { ScopeSwitcher, ToolbarSelect } from '../components/StudioShell.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { MetricStrip } from '@archwayai/ui/ui'
import { GAP_ROUTE_MISSING, KbHttpError } from '../kb/client.ts'
import { StudioLink, useAsync, useKb } from '../kb/context.tsx'
import {
  DEADWOOD_HEALTH_HREF,
  TELEMETRY_TOOLS,
  TELEMETRY_WINDOWS,
  docHref,
  orDash,
  resolvedNote,
  telemetrySince,
  zeroHitRate,
  type TelemetryWindow,
} from '../kb/telemetry.ts'

type Telemetry = z.infer<typeof KbRetrievalTelemetry>
const toolNames: Record<string, string> = { kb_search: 'Search', kb_context: 'Context', kb_read: 'Read', debug_search: 'Search test' }
type ReplayEvent = Telemetry['recent_events'][number]

function TelemetryTime({ iso, showToday = false }: { iso: string; showToday?: boolean }) {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return <>Not known</>
  const now = new Date()
  const utc = date.toISOString()
  const label = showToday && utc.slice(0, 10) === now.toISOString().slice(0, 10)
    ? `Today at ${utc.slice(11, 16)}`
    : date.toLocaleString('en-GB', {
        timeZone: 'UTC', day: 'numeric', month: 'short',
        year: date.getUTCFullYear() === now.getUTCFullYear() ? undefined : 'numeric',
        hour: '2-digit', minute: '2-digit',
      })
  return <time dateTime={iso} title={utc}>{label}</time>
}

export function TelemetryPanel({
  window,
  tool,
  pod,
  onWindow,
  onTool,
  onTry,
}: {
  window: TelemetryWindow
  tool: string
  pod: string | null
  onWindow: (w: TelemetryWindow) => void
  onTool: (t: string) => void
  onTry: (question: string) => void
}) {
  const { client,setQuestions,setWritingQuestion } = useKb()
  const [now] = useState(() => Date.now())
  const since = telemetrySince(window, now)
  const data = useAsync(() => client.retrievalTelemetry({ since, pod, tool }), JSON.stringify({ since, pod, tool }))

  // Only expose history that this operator has already loaded, while the authorized view is mounted.
  const report=data.data
  useEffect(()=>{
    if(!report)return
    setQuestions([...new Set(report.recent_events.filter(e=>e.tool!=='kb_read'&&e.query).map(e=>e.query))])
    return ()=>setQuestions([])
  },[report,setQuestions])
  const controls = (
    <div className="ks-telemetry__controls">
      <div className="ks-segmented" role="group" aria-label="Time window">
        {TELEMETRY_WINDOWS.map((w) => (
          <button key={w.id} type="button" aria-pressed={window === w.id} onClick={() => onWindow(w.id)} data-testid={`telemetry-window-${w.id}`}>
            {w.id === '24h' ? '24 hours' : w.days + ' days'}
          </button>
        ))}
      </div>
      <div className="ks-controls"><ScopeSwitcher /></div>
      <label className="ks-telemetry__tool">

        <ToolbarSelect aria-label="Tool" value={tool || '*'} onValueChange={v => onTool(v === '*' ? '' : v)} options={[{value:'*', label:'All ways of asking'}, ...TELEMETRY_TOOLS.map(value => ({ value, label:toolNames[value] ?? value }))]} data-testid="telemetry-tool" />
      </label>

    </div>
  )

  if (data.status === 'error' && data.error instanceof KbHttpError && (data.error.status === 403 || data.error.code === GAP_ROUTE_MISSING)) {
    const forbidden = data.error.status === 403
    if (forbidden) return <EmptyState icon={<LockKeyhole />} data-testid="telemetry-forbidden"
      title="An operator can view past questions" description="This report covers everyone who uses this Knowledge server." />
    return <EmptyState title="Retrieval telemetry" data-testid="telemetry-missing"
      description="This server predates retrieval telemetry. Upgrade archway-kb to see zero-hit queries, hot documents and event replay."
      secondaryLabel="Try again" onSecondary={data.reload} />
  }

  const t = data.status === 'ready' ? data.data : null
  return (
    <div className="ks-telemetry" data-testid="telemetry">
      {controls}
      {data.status === 'error' && <ErrorState title="Could not load past questions" error={data.error} onRetry={data.reload} />}
      <Stats t={t} onRetry={data.status === 'error' ? data.reload : undefined} />
      {data.status === 'loading' ? <Loading onRetry={data.reload} label="Reading the retrieval log…" /> : null}
      {data.status === 'error' && <Replay events={[]} unavailable />}
      {t ? <TelemetryBlocks tWindow={window} onTry={onTry} onWrite={setWritingQuestion} t={t} /> : null}
    </div>
  )
}

/** Questions with no answer, hot docs, deadwood and event replay for one telemetry response. */
export function TelemetryBlocks({ t, onWrite, onTry, tWindow = '7d' }: { tWindow?: TelemetryWindow; t: Telemetry; onTry?: (q: string) => void; onWrite?: (q: string) => void }) {
  return (
    <div className="ks-telemetry__grid">
      <ZeroHits onWrite={onWrite} rows={t.zero_hit_queries} />
      <HotDocs rows={t.hot_docs} />
      <Deadwood tWindow={tWindow} rows={t.deadwood} />
      <Replay onTry={onTry} events={t.recent_events} />
      <p className="ks-dim ks-report-note">Operators see questions across the organization. Only sections you can read are shown. Counts include document reads. Times are in UTC.</p>
    </div>
  )
}

export function Stats({ t, onRetry }: { t: Telemetry | null; onRetry: (() => void) | undefined }) {
  const tot = t?.totals
  const sample = tot?.events ? tot : undefined
  const loading = !t && !onRetry
  const metric = (n: number | null | undefined, unit = '') => loading ? '···' : orDash(n, unit)
  const placeholder = <span className="ks-skeleton" aria-label="Loading">···</span>
  return (
    <div data-testid="telemetry-stats">
      <MetricStrip label="Past questions" aria-busy={loading} items={[
        { label: 'Questions', value: metric(tot?.events) },
        { label: 'Asked by', value: metric(tot?.principals), caption: sample ? <span className="ks-metric-caption">People and agents</span> : null },
        { label: 'No answer', value: metric(tot?.zero_hit), caption: sample ? <span className="ks-metric-caption">{zeroHitRate(sample)} of questions</span> : loading ? placeholder : null },
        { label: 'Typical time', value: metric(sample?.p50_ms, ' ms'), caption: sample ? <span className="ks-metric-caption" title="95th percentile">Slow ones {orDash(sample.p95_ms, ' ms')}</span> : loading ? placeholder : null },
        { label: 'Typical answer', value: metric(sample?.avg_pack_tokens), caption: sample ? <span className="ks-metric-caption" title="Average answer in tokens">Tokens</span> : null },
      ]} />
    </div>
  )
}

function ZeroHits({ rows, onWrite }: { onWrite?: ((q: string) => void) | undefined; rows: Telemetry['zero_hit_queries'] }) {
  const [shown, setShown] = useState(4)
  return (
    <section className="ks-telemetry__block ks-telemetry__unanswered" aria-label="Questions with no answer" data-testid="telemetry-zero-hits">
      <h2>Questions with no answer</h2>

        <div className="ks-table-wrap">
          <table className="ks-table ks-stacked">
            <thead>
              <tr>
                <th scope="col">Question</th>
                <th scope="col" className="ks-num">
                  Times
                </th>
                <th scope="col" className="ks-num">
                  Asked by
                </th>
                <th scope="col">Last asked</th>
                <th scope="col" aria-label="Action" />
              </tr>
            </thead>
            <tbody>
              {!rows.length && <tr><td colSpan={5}>No unanswered questions in this window.</td></tr>}
              {rows.slice(0, shown).map((r, i) => (
                <tr key={`${i}:${r.query}`} data-testid="zero-hit-row">
                  <td>{r.query}</td>
                  <td data-label="Times" className="ks-num">{r.count.toLocaleString()}</td>
                  <td data-label="Asked by" className="ks-num">{r.principals.toLocaleString()}</td>
                  <td data-label="Last asked" className="ks-dim"><TelemetryTime iso={r.last_at} /></td>
                  <td>
                    <StudioLink href="/new?question=1" onClick={() => onWrite?.(r.query)} className="ks-btn" data-testid="telemetry-new-doc">
                      Write answer
                    </StudioLink>
                  </td>
                </tr>
              ))}
            </tbody>
            {shown < rows.length && <tfoot><tr><td colSpan={5}>
              <div className="ks-telemetry__blockhead">
                <span className="ks-dim">{shown} of {rows.length} questions</span>
                <button type="button" className="ks-btn" onClick={() => setShown(n => n + 4)}>Show more</button>
              </div>
            </td></tr></tfoot>}
          </table>
        </div>
    </section>
  )
}

function HotDocs({ rows }: { rows: Telemetry['hot_docs'] }) {
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Read most" data-testid="telemetry-hot-docs">
      <h2>Read most</h2>
      {rows.length === 0 ? <p className="ks-dim">No document was read in this window.</p> : null}
      <ol className="ks-telemetry__list">
        {rows.map((d) => (
          <li key={d.uri}>
            <StudioLink href={docHref(d.uri)} data-testid="hot-doc">
              {d.title}
            </StudioLink>
            <span className="ks-num">{d.hits.toLocaleString()} {d.hits === 1 ? 'time' : 'times'}</span>
          </li>
        ))}
      </ol>

    </section>
  )
}

function Deadwood({ rows, tWindow }: { tWindow: TelemetryWindow; rows: Telemetry['deadwood'] }) {
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Deadwood" data-testid="telemetry-deadwood">
      <div className="ks-telemetry__blockhead">
        <h2>
          Not read in {TELEMETRY_WINDOWS.find(w => w.id === tWindow)?.days ?? 7} days
        </h2>
        <StudioLink href={DEADWOOD_HEALTH_HREF} className="ks-btn" data-testid="deadwood-health">
          See in Health
        </StudioLink>
      </div>
      {!rows.length && <p className="ks-dim">No records in this window.</p>}
      <ol className="ks-telemetry__list">
        {rows.slice(0, 12).map((d) => (
          <li key={d.uri}>
            <StudioLink href={docHref(d.uri)} data-testid="deadwood-doc">
              {d.title}
            </StudioLink>
            <span className="ks-dim">Changed <TelemetryTime iso={d.updated_at} /></span>
          </li>
        ))}
      </ol>
      {rows.length > 12 ? <p className="ks-dim">and {(rows.length - 12).toLocaleString()} more</p> : null}
    </section>
  )
}

function Replay({ events, onTry, unavailable }: { unavailable?: boolean; onTry?: ((q: string) => void) | undefined; events: Telemetry['recent_events'] }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [shown, setShown] = useState(7)
  const event = events.find((e) => e.id === selected) ?? null
  const eventId = event?.id
  const opener = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    // Opening the panel moves Recent events above the other reports. Closing restores their order.
    opener.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
    if (!eventId) opener.current = null
  }, [eventId])
  return (
    <section className="ks-telemetry__block ks-telemetry__events" aria-label="Recent questions" data-testid="telemetry-replay">
      {!unavailable && <h2>Recent events</h2>}
        <div className="ks-table-wrap">
          <table className="ks-table ks-stacked">
            <thead><tr>{['Question or document','Asked by','When','Tool','Results','Time'].map(h => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>
              {!events.length && <tr><td colSpan={6}>{unavailable ? 'Recent events unavailable' : 'No events in this window.'}</td></tr>}
              {events.slice(0, shown).map((e) => (
                <tr key={e.id} aria-selected={e.id === selected} data-testid="telemetry-event-row">
                  <td>
                    <button type="button" className="ks-linkbtn" onClick={(click) => {
                      opener.current = click.currentTarget
                      setSelected(e.id === selected ? null : e.id)
                    }} data-testid="telemetry-event">
                      {e.query || 'Not known'}
                    </button>
                  </td>
                  <td data-label="Asked by">{classifyActor(e.principal).name}</td>
              <td data-label="When" className="ks-dim"><TelemetryTime iso={e.at} /></td>
                  <td data-label="Tool">{toolNames[e.tool] ?? e.tool}</td>
                  <td data-label="Results" title="Visible sections"  className="ks-num">{e.sections.length.toLocaleString()}</td>
                  <td data-label="Time" className="ks-num">{e.latency_ms.toLocaleString()} ms</td>
                </tr>
              ))}
            </tbody>
            {shown < events.length && <tfoot><tr><td colSpan={6}>
              <div className="ks-telemetry__blockhead">
                <span className="ks-dim">{shown} of {events.length} events</span>
                <button type="button" className="ks-btn" onClick={() => setShown(n => n + 7)}>Show more</button>
              </div>
            </td></tr></tfoot>}
          </table>
        </div>
      {event ? <SidePanel recordKey={event.id} title={`What ${classifyActor(event.principal).name} got`}
        footer={onTry && event.tool !== 'kb_read' && event.query.trim() ? (
          <StudioLink className="ks-btn ks-btn--primary" href="/retrieval" onFollow={() => onTry(event.query)}>Try this question</StudioLink>
        ) : null}
        onClose={() => setSelected(null)}>
        <ReplayPanel event={event} />
      </SidePanel> : null}
    </section>
  )
}

export function ReplayPanel({ event, onClose }: { event: ReplayEvent; onClose?: () => void }) {
  const note = resolvedNote(event)
  const extra = event.sections.length - 5
  const renderSections = (sections: ReplayEvent['sections']) => (
    <ol className="ks-replay__sections">
      {sections.map((s, i) => (
        <li key={`${s.uri}#${s.anchor}#${i}`}>
          <StudioLink href={docHref(s.uri, s.anchor)} data-testid="replay-section">{s.title}</StudioLink>
          {s.breadcrumb && s.breadcrumb !== s.title && <div className="ks-dim">{s.breadcrumb.split(' > ').slice(-1)}</div>}
        </li>
      ))}
    </ol>
  )
  return (
    <div className="ks-replay" data-testid="replay-panel" role="region" aria-label="Event replay">
      <div className="ks-telemetry__blockhead">
        <h3 className="ks-replay__title">
          {event.query || 'Not known'}
        </h3>
        {onClose ? (
          <button type="button" className="ks-linkbtn" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
      {event.hit_count ? <>
        <p className="ks-dim">
          <TelemetryTime iso={event.at} showToday /> UTC, {event.hit_count} {event.hit_count === 1 ? 'section' : 'sections'} in {event.latency_ms} ms
        </p>
        {event.sections.length > 0 && renderSections(event.sections.slice(0, 5))}
        {extra > 0 && <p className="ks-dim">And {extra} more section{extra === 1 ? '' : 's'}.</p>}
        {note && <p className="ks-muted" data-testid="replay-note">{note}</p>}
      </> : <>
        <p className="ks-dim">{classifyActor(event.principal).name} · <TelemetryTime iso={event.at} /> UTC · {toolNames[event.tool] ?? event.tool}</p>
        <dl><dt>Sections</dt><dd>{event.hit_count ?? 'Not known'}</dd><dt>Time</dt><dd>{event.latency_ms} ms</dd></dl>
        {event.hit_count === 0 && <p className="ks-dim">No sections were returned for this question.</p>}
      </>}
      <Disclosure summary="For developers">{event.tool} · {event.principal} · {event.intent}
        {extra > 0 && renderSections(event.sections.slice(5))}
        <p>Hits returned by the server · {event.hit_count?.toLocaleString() ?? 'Not known'}</p>
      </Disclosure>
    </div>
  )
}
