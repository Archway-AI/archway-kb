import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LifecycleChip, LockChip } from '../src/components/Chips.tsx'

describe('chips', () => {
  it('renders no lock for general clearance', () => {
    expect(renderToStaticMarkup(createElement(LockChip, { clearance: 'general' }))).toBe('')
  })

  it('keeps the clearance lock monochrome: no tone, no color', () => {
    for (const clearance of ['confidential', 'restricted'] as const) {
      const html = renderToStaticMarkup(createElement(LockChip, { clearance }))
      expect(html).toContain('ks-lock')
      expect(html).toContain(clearance)
      expect(html).not.toMatch(/data-tone|ks-chip|style="[^"]*color/)
    }
  })

  it('shows lifecycle as a dot plus text', () => {
    const html = renderToStaticMarkup(createElement(LifecycleChip, { lifecycle: 'superseded' }))
    expect(html).toContain('data-dot="warning"')
    expect(html).toContain('superseded')
  })
})
