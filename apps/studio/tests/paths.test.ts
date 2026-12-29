import { describe, expect, it } from 'vitest'
import { findWikilinks, readableWikilinks } from '../src/kb/paths.ts'

const parts = (text: string) => findWikilinks(text).map(({ target, heading, label }) => ({ target, heading, label }))

describe('findWikilinks', () => {
  it('drops the Markdown table escape before the label pipe', () => {
    expect(parts('| a | [[baseline-suppression-0562\\|scope variant 562]] |')).toEqual([
      { target: 'baseline-suppression-0562', heading: null, label: 'scope variant 562' },
    ])
  })

  it('splits a heading off the target', () => {
    expect(parts('[[booking-event-1185#Sec|Label]] and [[pod://archway/law/x.md#Rules]]')).toEqual([
      { target: 'booking-event-1185', heading: 'Sec', label: 'Label' },
      { target: 'pod://archway/law/x.md', heading: 'Rules', label: null },
    ])
  })

  it('points at the target text so a rewrite keeps the rest of the link', () => {
    const text = 'x [[ booking-event-1185\\|L]]'
    const [link] = findWikilinks(text)
    expect(link && text.slice(link.targetIndex, link.targetIndex + link.target.length)).toBe('booking-event-1185')
  })
})

it('reads link names, labels and headings in section previews', () => {
  expect(readableWikilinks('See [[rules/shipping-policy.md]] or [[pod://acme/law/a.md|Shipping abroad]].'))
    .toBe('See Shipping policy or Shipping abroad.')
  expect(readableWikilinks('[[manual.md#Damaged items]] and [[returns\\|Returns guide]]'))
    .toBe('Manual · Damaged items and Returns guide')
  expect(readableWikilinks('An unfinished [[link')).toBe('An unfinished [[link')
})
