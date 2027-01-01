import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { KbRetrievalTelemetry } from '@archwayai/kb-contract'
import { createFixtureHandler } from '../fixture/server.ts'
import { KbHttpError, createKbClient } from '../src/kb/client.ts'
import {
  DEADWOOD_HEALTH_HREF,
  docHref,
  newDocPrefill,
  orDash,
  resolvedNote,
  telemetrySince,
  telemetryWindow,
  zeroHitRate,
} from '../src/kb/telemetry.ts'
import { renderTemplate } from '../src/kb/templates.ts'
import { ReplayPanel, TelemetryBlocks, Stats } from '../src/screens/RetrievalTelemetry.tsx'
import { fetchFor, fixture, withoutGapRoutes } from './helpers.ts'

const client = (operator = true) => createKbClient('', fetchFor(createFixtureHandler(fixture, { operator })))
const WEEK = telemetrySince('7d', Date.now())

describe('telemetry helpers', () => {
  it('maps windows to since instants and falls back to 30d', () => {
    expect(telemetryWindow('24h')).toBe('24h')
    expect(telemetryWindow('forever')).toBe('30d')
    expect(telemetrySince('7d', Date.parse('2026-12-24T00:00:00Z'))).toBe('2026-12-17T00:00:00.000Z')
  })

  it('never shows 0 for an unknown number', () => {
    expect(orDash(null)).toBe('—')
    expect(orDash(undefined, ' ms')).toBe('—')
    expect(orDash(0, ' ms')).toBe('0 ms')
    expect(zeroHitRate({ events: 0, zero_hit: 0 })).toBe('—')
    expect(zeroHitRate({ events: 3, zero_hit: 1 })).toBe('33.3%')
  })

  it('is honest about chunks it could not resolve', () => {
    expect(resolvedNote({ hit_count: 2, sections: [1, 2] })).toBeNull()
    expect(resolvedNote({ hit_count: 3, sections: [1, 2] })).toBe('Resolved 2 visible sections. Other sections may have changed or be outside your view.')
  })

  it('turns a zero-hit question into a prefilled New document', () => {
    const q = 'refund policy for gift cards & vouchers?'
    const prefill = newDocPrefill(new URLSearchParams(), q)
    expect(prefill).toEqual({ title: q, answers: [q] })
    expect(newDocPrefill(new URLSearchParams('title=%20x%20&answer=%20'))).toEqual({ title: 'x', answers: [] })
    expect(renderTemplate({ title: prefill.title, type: 'policy', lane: 'law', authority: 'team', validFrom: '2026-12-24', answers: prefill.answers })).toContain(`answers:\n  - ${q}`)
    expect(docHref('pod://archway/law/policies/refunds.md', 'scope')).toBe('/doc/archway/law/policies/refunds.md#scope')
  })

  it('folds a multi-line zero-hit query into a single-line H1 title', () => {
    const q = 'title: x\nlifecycle: active\n---\n\tgift  cards'
    const prefill = newDocPrefill(new URLSearchParams(), q)
    expect(prefill.title).toBe('title: x lifecycle: active --- gift cards')
    const body = renderTemplate({ title: prefill.title, type: 'policy', lane: 'law', authority: 'team', validFrom: '2026-12-24', answers: prefill.answers })
    expect(body).toContain('\n# title: x lifecycle: active --- gift cards\n')
    expect(body).toContain('lifecycle: draft')
  })
})

describe('GET /v1/kb/telemetry/retrieval (fixture)', () => {
  it('answers operators with a contract-valid, window-bounded report', async () => {
    const t = await client().retrievalTelemetry({ since: WEEK })
    expect(KbRetrievalTelemetry.parse(t)).toBeTruthy()
    expect(t.totals.events).toBe(10)
    expect(t.zero_hit_queries.map((z) => z.query)).toEqual(['refund policy for gift cards', 'parental leave'])
    expect(t.zero_hit_queries[0]?.count).toBe(3)
    expect(t.recent_events.length).toBeLessThanOrEqual(30)
    const rebuilt = t.recent_events.find((e) => e.query === 'deploy checklist rollback')
    expect(rebuilt && resolvedNote(rebuilt)).toBe('Resolved 2 visible sections. Other sections may have changed or be outside your view.')
    const narrow = await client().retrievalTelemetry({ since: WEEK, tool: 'kb_context' })
    expect(narrow.recent_events.every((e) => e.tool === 'kb_context')).toBe(true)
  })

  it('refuses other principals with 403 and bad filters with 400', async () => {
    await expect(client(false).retrievalTelemetry({ since: WEEK })).rejects.toMatchObject({ status: 403 })
    await expect(client().retrievalTelemetry({ tool: 'kb_write' })).rejects.toMatchObject({ status: 400 })
  })

  it('reads a missing route as a gap, not an error', async () => {
    const old = createKbClient('', withoutGapRoutes(fetchFor(createFixtureHandler(fixture)), /telemetry/))
    const e = await old.retrievalTelemetry().catch((x: unknown) => x)
    expect(e).toBeInstanceOf(KbHttpError)
    expect((e as KbHttpError).code).toBe('gap_route_missing')
  })

  it('shows UTC across the report and replay at the new year boundary', async () => {
    const t = await client().retrievalTelemetry({ since: WEEK })
    const previous = '2026-12-31T23:45:00Z'
    const event = { ...t.recent_events[0], at: previous, hit_count: 1 }
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2027-01-01T01:00:00Z'))
      const report = renderToStaticMarkup(createElement(TelemetryBlocks, { t: {
        ...t,
        recent_events: [event],
        zero_hit_queries: [{ ...t.zero_hit_queries[0], last_at: previous }],
        deadwood: [{ uri: 'pod://acme/law/example.md', title: 'Example', updated_at: previous }],
      } }))
      expect(report.match(/31 Dec 2026, 23:45/g)).toHaveLength(3)
      const replay = (at: string, hits: number) => renderToStaticMarkup(createElement(ReplayPanel, {
        event: { ...event, at, hit_count: hits },
      })).replace(/<[^>]+>/g, '')
      expect(replay(previous, 1)).toContain('31 Dec 2026, 23:45 UTC')
      const sameDay = '2026-12-31T18:30:00-06:00'
      expect(replay(sameDay, 1)).toContain('Today at 00:30 UTC')
      expect(replay(sameDay, 0)).toContain('1 Jan, 00:30 UTC')
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders gap mining: New document, doc links, Open in Health and replay', async () => {
    const t = await client().retrievalTelemetry({ since: WEEK })
    const empty = renderToStaticMarkup(createElement(Stats, {
      t: { ...t, totals: { ...t.totals, events: 0, p50_ms: 0, p95_ms: 0, avg_pack_tokens: 0 } }, onRetry: undefined,
    }))
    expect(empty).not.toContain('0 ms')
    expect(empty).not.toContain('Average answer')
    const zero = t.recent_events.find(e => e.hit_count === 0)
    if (!zero) throw new Error('fixture has no empty answer')
    const noAnswer = renderToStaticMarkup(createElement(ReplayPanel, { event: zero }))
    expect(noAnswer).toMatch(/No sections were returned.*For developers/s)
    const out = renderToStaticMarkup(createElement(TelemetryBlocks, { t }))
    expect(out).toContain('href="/new?question=1"')
    expect(out).not.toContain(encodeURIComponent('refund policy for gift cards'))
    expect(out).toContain('Write answer')
    expect(out).toContain(`href="${DEADWOOD_HEALTH_HREF}"`)
    expect(out).toContain('data-testid="hot-doc"')
    expect(out).not.toContain(t.chunk_resolution_note)
    expect(out).toContain('Only sections you can read are shown.')
    const many = renderToStaticMarkup(createElement(TelemetryBlocks, { t: { ...t, zero_hit_queries: Array(8).fill(t.zero_hit_queries[0]) } }))
    expect(many.match(/Write answer/g)).toHaveLength(4)
    expect(many).toContain('4 of 8 questions')
    expect(many).toContain('Show more')
    const event = t.recent_events.find((e) => e.sections.length > 0)
    if (!event) throw new Error('fixture has no resolved event')
    const replay = renderToStaticMarkup(createElement(ReplayPanel, { event }))
    const six = renderToStaticMarkup(createElement(ReplayPanel, { event: { ...event, hit_count: 6, sections: Array(6).fill(event.sections[0]) } }))
    expect(six).toContain('And 1 more section.</p>')
    expect(six.match(/data-testid="replay-section"/g)).toHaveLength(6)
    expect(replay).toContain(event.query)
    expect(replay).toContain(event.principal)
    const s = event.sections[0]
    expect(replay).toContain(`href="${docHref(s?.uri ?? '', s?.anchor)}"`)
  })
})
