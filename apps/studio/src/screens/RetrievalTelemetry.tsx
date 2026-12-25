'use client'

import { useState } from 'react'
import type { z } from 'zod'
import type { KbRetrievalTelemetry } from '@archwayai/kb-contract'
import { ErrorState, Loading } from '../components/States.tsx'
import { GAP_ROUTE_MISSING, KbHttpError } from '../kb/client.ts'
import { StudioLink, useAsync, useKb } from '../kb/context.tsx'
import {
  DEADWOOD_HEALTH_HREF,
  TELEMETRY_TOOLS,
  TELEMETRY_WINDOWS,
  docHref,
  newDocFromQuestionHref,
  orDash,
  resolvedNote,
  telemetrySince,
  zeroHitRate,
  type TelemetryWindow,
} from '../kb/telemetry.ts'

type Telemetry = z.infer<typeof KbRetrievalTelemetry>
type ReplayEvent = Telemetry['recent_events'][number]

/** `2026-12-24 12:05 UTC`: telemetry times are instants, shown in UTC so two operators agree. */
const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`

export function TelemetryPanel({
  window,
  tool,
  pod,
  onWindow,
  onTool,
}: {
  window: TelemetryWindow
  tool: string
  pod: string | null
  onWindow: (w: TelemetryWindow) => void
  onTool: (t: string) => void
}) {
  const { client } = useKb()
  const [now] = useState(() => Date.now())
  const since = telemetrySince(window, now)
  const data = useAsync(() => client.retrievalTelemetry({ since, pod, tool }), JSON.stringify({ since, pod, tool }))

  const controls = (
    <div className="ks-telemetry__controls">
      <div className="ks-segmented" role="group" aria-label="Time window">
        {TELEMETRY_WINDOWS.map((w) => (
          <button key={w.id} type="button" aria-pressed={window === w.id} onClick={() => onWindow(w.id)} data-testid={`telemetry-window-${w.id}`}>
            {w.label}
          </button>
        ))}
      </div>
      <label className="ks-telemetry__tool">
        <span className="ks-dim">Tool</span>
        <select className="ks-select" value={tool} onChange={(e) => onTool(e.target.value)} data-testid="telemetry-tool">
          <option value="">All tools</option>
          {TELEMETRY_TOOLS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>
      {pod ? <span className="ks-dim">Pod scope: <span className="ks-mono">{pod}</span></span> : null}
    </div>
  )

  if (data.status === 'error' && data.error instanceof KbHttpError && (data.error.status === 403 || data.error.code === GAP_ROUTE_MISSING)) {
    const forbidden = data.error.status === 403
    return (
      <section className="ks-card ks-telemetry__calm" data-testid={forbidden ? 'telemetry-forbidden' : 'telemetry-missing'} aria-label="Retrieval telemetry">
        <h2 className="ks-section-label">Retrieval telemetry</h2>
        <p>
          {forbidden
            ? 'Telemetry is shown to operators: it covers every principal’s queries. Ask an operator, or sign in as one.'
            : 'This server predates retrieval telemetry. Upgrade archway-kb to see zero-hit queries, hot documents and event replay.'}
        </p>
      </section>
    )
  }

  const t = data.status === 'ready' ? data.data : null
  return (
    <div className="ks-telemetry" data-testid="telemetry">
      {controls}
      <Stats t={t} onRetry={data.status === 'error' ? data.reload : undefined} />
      {data.status === 'loading' ? <Loading label="Reading the retrieval log…" /> : null}
      {data.status === 'error' ? <ErrorState error={data.error} onRetry={data.reload} /> : null}
      {t ? <TelemetryBlocks t={t} /> : null}
    </div>
  )
}

/** Zero-hit queries, hot docs, deadwood and event replay for one telemetry response. */
export function TelemetryBlocks({ t }: { t: Telemetry }) {
  return (
    <div className="ks-telemetry__grid">
      <ZeroHits rows={t.zero_hit_queries} />
      <HotDocs rows={t.hot_docs} note={t.chunk_resolution_note} />
      <Deadwood rows={t.deadwood} />
      <Replay events={t.recent_events} />
    </div>
  )
}

function Stats({ t, onRetry }: { t: Telemetry | null; onRetry: (() => void) | undefined }) {
  const tot = t?.totals
  const stats: [string, string, string][] = [
    ['Events', orDash(tot?.events), 'events'],
    ['Principals', orDash(tot?.principals), 'principals'],
    ['Zero-hit rate', tot ? zeroHitRate(tot) : '—', 'zero-hit'],
    ['p50 / p95 latency', tot ? `${orDash(tot.p50_ms, ' ms')} / ${orDash(tot.p95_ms, ' ms')}` : '— / —', 'latency'],
    ['Avg pack tokens', orDash(tot?.avg_pack_tokens), 'pack'],
  ]
  return (
    <dl className="ks-kpis ks-telemetry__stats" data-testid="telemetry-stats">
      {stats.map(([label, value, id]) => (
        <div key={id} className="ks-kpi" data-testid={`telemetry-stat-${id}`}>
          <dt className="ks-kpi__label">{label}</dt>
          <dd className="ks-kpi__value">{value}</dd>
        </div>
      ))}
      {onRetry ? (
        <button type="button" className="ks-btn" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </dl>
  )
}

function ZeroHits({ rows }: { rows: Telemetry['zero_hit_queries'] }) {
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Zero-hit queries" data-testid="telemetry-zero-hits">
      <h2 className="ks-section-label">
        Zero-hit queries <span className="ks-dim">· {rows.length}</span>
      </h2>
      <p className="ks-dim">Questions agents asked that returned nothing: the gaps worth writing down.</p>
      {rows.length === 0 ? (
        <p className="ks-dim">None in this window.</p>
      ) : (
        <div className="ks-table-wrap">
          <table className="ks-table">
            <thead>
              <tr>
                <th scope="col">Query</th>
                <th scope="col" className="ks-num">
                  Count
                </th>
                <th scope="col" className="ks-num">
                  Principals
                </th>
                <th scope="col">Last seen</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${i}:${r.query}`} data-testid="zero-hit-row">
                  <td>{r.query}</td>
                  <td className="ks-num">{r.count.toLocaleString()}</td>
                  <td className="ks-num">{r.principals.toLocaleString()}</td>
                  <td className="ks-dim">{utc(r.last_at)}</td>
                  <td>
                    <StudioLink href={newDocFromQuestionHref(r.query)} className="ks-linkbtn" data-testid="telemetry-new-doc">
                      New document from this question
                    </StudioLink>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function HotDocs({ rows, note }: { rows: Telemetry['hot_docs']; note: string }) {
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Hot documents" data-testid="telemetry-hot-docs">
      <h2 className="ks-section-label">
        Hot docs <span className="ks-dim">· {rows.length}</span>
      </h2>
      {rows.length === 0 ? <p className="ks-dim">No document was retrieved in this window.</p> : null}
      <ol className="ks-telemetry__list">
        {rows.map((d) => (
          <li key={d.uri}>
            <StudioLink href={docHref(d.uri)} data-testid="hot-doc">
              {d.title}
            </StudioLink>
            <span className="ks-num">{d.hits.toLocaleString()} hits</span>
          </li>
        ))}
      </ol>
      <p className="ks-dim ks-telemetry__note">{note}</p>
    </section>
  )
}

function Deadwood({ rows }: { rows: Telemetry['deadwood'] }) {
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Deadwood" data-testid="telemetry-deadwood">
      <div className="ks-telemetry__blockhead">
        <h2 className="ks-section-label">
          Deadwood <span className="ks-dim">· {rows.length}</span>
        </h2>
        <StudioLink href={DEADWOOD_HEALTH_HREF} className="ks-linkbtn" data-testid="deadwood-health">
          Open in Health
        </StudioLink>
      </div>
      <p className="ks-dim">Active documents in your view no agent retrieved in this window, oldest first.</p>
      <ol className="ks-telemetry__list">
        {rows.slice(0, 12).map((d) => (
          <li key={d.uri}>
            <StudioLink href={docHref(d.uri)} data-testid="deadwood-doc">
              {d.title}
            </StudioLink>
            <span className="ks-dim">updated {d.updated_at.slice(0, 10)}</span>
          </li>
        ))}
      </ol>
      {rows.length > 12 ? <p className="ks-dim">and {(rows.length - 12).toLocaleString()} more</p> : null}
    </section>
  )
}

function Replay({ events }: { events: Telemetry['recent_events'] }) {
  const [selected, setSelected] = useState<string | null>(null)
  const event = events.find((e) => e.id === selected) ?? null
  return (
    <section className="ks-card ks-telemetry__block" aria-label="Retrieval event replay" data-testid="telemetry-replay">
      <h2 className="ks-section-label">
        Retrieval event replay <span className="ks-dim">· {events.length}</span>
      </h2>
      {events.length === 0 ? <p className="ks-dim">No events in this window.</p> : null}
      {events.length > 0 ? (
        <div className="ks-table-wrap">
          <table className="ks-table">
            <thead>
              <tr>
                <th scope="col">At</th>
                <th scope="col">Principal</th>
                <th scope="col">Tool</th>
                <th scope="col">Query</th>
                <th scope="col" className="ks-num">
                  Hits
                </th>
                <th scope="col" className="ks-num">
                  Latency
                </th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id} aria-selected={e.id === selected} data-testid="telemetry-event-row">
                  <td className="ks-dim">{utc(e.at)}</td>
                  <td className="ks-mono">{e.principal}</td>
                  <td className="ks-mono">{e.tool}</td>
                  <td>
                    <button type="button" className="ks-linkbtn" onClick={() => setSelected(e.id === selected ? null : e.id)} data-testid="telemetry-event">
                      {e.query || '—'}
                    </button>
                  </td>
                  <td className="ks-num">{e.hit_count.toLocaleString()}</td>
                  <td className="ks-num">{e.latency_ms.toLocaleString()} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {event ? <ReplayPanel event={event} onClose={() => setSelected(null)} /> : null}
    </section>
  )
}

export function ReplayPanel({ event, onClose }: { event: ReplayEvent; onClose?: () => void }) {
  const note = resolvedNote(event)
  return (
    <div className="ks-replay" data-testid="replay-panel" role="region" aria-label="Event replay">
      <div className="ks-telemetry__blockhead">
        <h3 className="ks-replay__title">
          What <span className="ks-mono">{event.principal}</span> received at {utc(event.at)}
        </h3>
        {onClose ? (
          <button type="button" className="ks-linkbtn" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
      <p className="ks-dim">
        <span className="ks-mono">{event.tool}</span> · {event.query ? `“${event.query}”` : '—'} · {event.intent}
      </p>
      {event.sections.length === 0 && event.hit_count === 0 ? <p className="ks-dim">Nothing: this call returned no sections.</p> : null}
      <ol className="ks-replay__sections">
        {event.sections.map((s, i) => (
          <li key={`${s.uri}#${s.anchor}#${i}`}>
            <StudioLink href={docHref(s.uri, s.anchor)} data-testid="replay-section">
              {s.title}
            </StudioLink>
            {s.breadcrumb ? <span className="ks-dim"> › {s.breadcrumb}</span> : null}
          </li>
        ))}
      </ol>
      {note ? (
        <p className="ks-notice" data-testid="replay-note">
          {note}
        </p>
      ) : null}
    </div>
  )
}
