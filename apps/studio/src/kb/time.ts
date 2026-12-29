const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** `just now`, `5 min ago`, `3 h ago`, `2 days ago`, then the date. */
export function relativeTime(at: number | string, now: number = Date.now()): string {
  const t = typeof at === 'string' ? Date.parse(at) : at
  if (!Number.isFinite(t)) return 'Unknown'
  const d = now - t
  if (d < 0) return 'just now'
  if (d < MINUTE) return 'just now'
  if (d < HOUR) return `${Math.floor(d / MINUTE)} min ago`
  if (d < DAY) return `${Math.floor(d / HOUR)} h ago`
  if (d < 30 * DAY) {
    const days = Math.floor(d / DAY)
    return `${days} day${days === 1 ? '' : 's'} ago`
  }
  return new Date(t).toISOString().slice(0, 10)
}

export const DAY_MS = DAY
