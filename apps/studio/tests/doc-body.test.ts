import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DocBody } from '../src/components/DocBody.tsx'

function render(body: string): string {
  const sections = [{ chunk_id: '019b4a2e-0000-7000-8000-000000000001', ord: 0, breadcrumb: 'Doc > Links', anchor: 'links', body }]
  return renderToStaticMarkup(createElement(DocBody, { sections, title: 'Doc', tldr: '', knownUris: new Set<string>(), href: (p: string) => p }))
}

describe('DocBody links', () => {
  it('keeps same-origin paths in the app', () => {
    expect(render('[next](/doc/archway/law/a.md)')).toContain('<a href="/doc/archway/law/a.md">next</a>')
  })

  it('treats a protocol-relative URL as external, never an in-app route', () => {
    const html = render('[x](//evil.example/x)')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noreferrer noopener"')
  })

  it('renders a link whose URL was stripped as unsafe as inert text', () => {
    const html = render('[click](javascript:alert(1))')
    expect(html).not.toContain('<a')
    expect(html).toContain('>click</span>')
  })
})
