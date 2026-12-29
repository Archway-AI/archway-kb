import { CalendarDays, Clock } from 'lucide-react'
import type { ComponentProps } from 'react'

export function calendarDate(iso: string, year = true) {
  const date = new Date(iso)
  return Number.isFinite(date.valueOf()) ? date.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: year ? 'numeric' : undefined, timeZone: 'UTC',
  }) : 'Not known'
}

export function DateField({ value, clock, placeholder = 'Choose a date', ...props }: ComponentProps<'input'> & { value: string; clock?: boolean }) {
  const Icon = clock ? Clock : CalendarDays
  return <span className="ks-date-field ks-input">
    <Icon size={14} aria-hidden />
    <span aria-hidden>{value ? calendarDate(value) : placeholder}</span>
    <input {...props} value={value} type="date" />
  </span>
}
