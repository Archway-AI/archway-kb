import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { KbRetrievalTelemetry } from '@archwayai/kb-contract'
import { createFixtureHandler } from '../fixture/server.ts'
import { KbHttpError, createKbClient } from '../src/kb/client.ts'
import {
  DEADWOOD_HEALTH_HREF,
  docHref,
  newDocFromQuestionHref,
  newDocPrefill,
  orDash,
  resolvedNote,
  telemetrySince,
  telemetryWindow,
  zeroHitRate,
} from '../src/kb/telemetry.ts'
import { renderTemplate } from '../src/kb/templates.ts'
import { ReplayPanel, TelemetryBlocks } from '../src/screens/RetrievalTelemetry.tsx'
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
    expect(resolvedNote({ hit_count: 3, sections: [1, 2] })).toBe('Resolved 2 of 3 chunks (rebuilt since, or outside your view)')
  })

  it('turns a zero-hit question into a prefilled New document', () => {
    const q = 'refund policy for gift cards & vouchers?'
    const href = newDocFromQuestionHref(q)
    expect(href).toBe(`/new?title=${encodeURIComponent(q)}&answer=${encodeURIComponent(q)}`)
    const prefill = newDocPrefill(new URLSearchParams(href.split('?')[1]))
    expect(prefill).toEqual({ title: q, answers: [q] })
    expect(newDocPrefill(new URLSearchParams('title=%20x%20&answer=%20'))).toEqual({ title: 'x', answers: [] })
    expect(renderTemplate({ title: prefill.title, type: 'policy', lane: 'law', authority: 'team', validFrom: '2026-12-24', answers: prefill.answers })).toContain(`answers:\n  - ${q}`)
    expect(docHref('pod://archway/law/policies/refunds.md', 'scope')).toBe('/doc/archway/law/policies/refunds.md#scope')
  })

  it('folds a multi-line zero-hit query into a single-line H1 title', () => {
    const q = 'title: x\nlifecycle: active\n---\n\tgift  cards'
    const prefill = newDocPrefill(new URLSearchParams(newDocFromQuestionHref(q).split('?')[1]))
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
    expect(rebuilt && resolvedNote(rebuilt)).toBe('Resolved 2 of 3 chunks (rebuilt since, or outside your view)')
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

  it('renders gap mining: New document, doc links, Open in Health and replay', async () => {
    const t = await client().retrievalTelemetry({ since: WEEK })
    const out = renderToStaticMarkup(createElement(TelemetryBlocks, { t }))
    expect(out).toContain(`href="${newDocFromQuestionHref('refund policy for gift cards').replace(/&/g, '&amp;')}"`)
    expect(out).toContain('New document from this question')
    expect(out).toContain(`href="${DEADWOOD_HEALTH_HREF}"`)
    expect(out).toContain('data-testid="hot-doc"')
    expect(out).toContain(t.chunk_resolution_note)
    const event = t.recent_events.find((e) => e.sections.length > 0)
    if (!event) throw new Error('fixture has no resolved event')
    const replay = renderToStaticMarkup(createElement(ReplayPanel, { event }))
    expect(replay).toContain(`What <span class="ks-mono">${event.principal}</span> received at`)
    const s = event.sections[0]
    expect(replay).toContain(`href="${docHref(s?.uri ?? '', s?.anchor)}"`)
  })
})
