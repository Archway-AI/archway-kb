import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { InboxTime } from '../src/components/FiledTime.tsx'
import { ErrorState } from '../src/components/States.tsx'
import { KbHttpError } from '../src/kb/client.ts'

afterEach(() => { vi.useRealTimers() })

it.each([
  [400, 'Enter a search term.'],
  [403, 'Ask an operator to enable search.'],
  [409, 'This change has already been reviewed.'],
  [422, 'Choose a different folder.'],
  [429, 'Wait a minute before trying again.'],
] as const)('keeps the correction visible for HTTP %i', (status, message) => {
  const error = new KbHttpError(status, 'request_failed', message)
  const html = renderToStaticMarkup(createElement(ErrorState, { error, title: 'Could not load collections.' }))
  const visible = html.split('<details')[0]
  expect(visible).toContain('Could not load collections.')
  expect(visible).toContain(message)
  expect(visible).not.toContain('request_failed')
})

it('distinguishes missing items from connection failures', () => {
  const error = new KbHttpError(404, 'not_found', 'Unavailable')
  const html = renderToStaticMarkup(createElement(ErrorState, { error }))
  expect(html.split('<details')[0]).toContain('This item no longer exists.')
  expect(html).not.toContain('reach the knowledge base')
})

it.each([
  [2026, 27, '9:34'],
  [2026, 21, 'Mon'],
  [2026, 20, '20 Dec'],
  [2025, 20, '20 Dec 2025'],
  [2026, 28, '28 Dec'],
] as const)('labels inbox dates from %i December %i', (year, day, expected) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 27, 23, 59))
  const iso = new Date(year, 11, day, 9, 34).toISOString()
  expect(renderToStaticMarkup(createElement(InboxTime, { iso }))).toContain('>' + expected + '</time>')
})
