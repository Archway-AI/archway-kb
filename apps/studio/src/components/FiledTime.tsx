export const formatWhen = (iso: string, short = false) =>
  new Date(iso).toLocaleString('en-GB', { ...(short ? { timeZone: 'UTC' } : {}), day: 'numeric', month: 'short', ...(short && new Date(iso).getUTCFullYear() === new Date().getUTCFullYear() ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' })

export function InboxTime({ iso }: { iso: string }) {
  const date = new Date(iso)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)
  const recent = date >= weekStart && date < today
  return (
    <time dateTime={iso} title={formatWhen(iso)}>
      {date.toDateString() === today.toDateString() ? date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hourCycle: 'h23' })
        : date.toLocaleDateString('en-GB', recent ? { weekday: 'short' } : {
          day: 'numeric', month: 'short', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
        })}
    </time>
  )
}

export function FiledTime({ iso, short }: { iso: string; short?: boolean }) {
  return (
    <time dateTime={iso} title={iso}>
      {formatWhen(iso, short)}
    </time>
  )
}
