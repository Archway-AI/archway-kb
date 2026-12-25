// Helpers for the Retrieval Telemetry tab over `GET /v1/kb/telemetry/retrieval`.
import { uriSegments } from './paths.ts'

export const TELEMETRY_WINDOWS = [
  { id: '24h', label: '24h', days: 1 },
  { id: '7d', label: '7d', days: 7 },
  { id: '30d', label: '30d', days: 30 },
  { id: '90d', label: '90d', days: 90 },
] as const
export type TelemetryWindow = (typeof TELEMETRY_WINDOWS)[number]['id']

export const TELEMETRY_TOOLS = ['kb_search', 'kb_read', 'kb_context', 'debug_search'] as const

export function telemetryWindow(id: string): TelemetryWindow {
  return TELEMETRY_WINDOWS.find((w) => w.id === id)?.id ?? '30d'
}

/** The `since` instant for a window ending at `now`. */
export function telemetrySince(window: TelemetryWindow, now: number): string {
  const days = TELEMETRY_WINDOWS.find((w) => w.id === window)?.days ?? 30
  return new Date(now - days * 86_400_000).toISOString()
}

/** `New document from this question`: the title and the first `answers:` entry are the question. */
export function newDocFromQuestionHref(query: string): string {
  const q = encodeURIComponent(query)
  return `/new?title=${q}&answer=${q}`
}

/** `?title=` and `?answer=` from a /new link, trimmed; an empty answer adds nothing. */
export function newDocPrefill(search: URLSearchParams): { title: string; answers: string[] } {
  const title = (search.get('title') ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  const answer = (search.get('answer') ?? '').trim().slice(0, 300)
  return { title, answers: answer ? [answer] : [] }
}

export const docHref = (uri: string, anchor?: string) => `/doc/${uriSegments(uri).join('/')}${anchor ? `#${anchor}` : ''}`

/** Deadwood opens the Health queue for documents nothing links to or retrieves. */
export const DEADWOOD_HEALTH_HREF = '/health?queue=orphans'

/** Null when every recorded chunk resolved; else the honest count. */
export function resolvedNote(event: { hit_count: number; sections: readonly unknown[] }): string | null {
  if (event.sections.length >= event.hit_count) return null
  return `Resolved ${event.sections.length} of ${event.hit_count} chunks (rebuilt since, or outside your view)`
}

/** A count or latency that may be unknown: never `0` for unknown. */
export const orDash = (n: number | null | undefined, unit = '') => (n === null || n === undefined ? '—' : `${n.toLocaleString()}${unit}`)

export function zeroHitRate(totals: { events: number; zero_hit: number }): string {
  if (totals.events === 0) return '—'
  return `${Math.round((totals.zero_hit / totals.events) * 1000) / 10}%`
}
