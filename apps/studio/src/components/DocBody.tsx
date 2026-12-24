'use client'

import Link from 'next/link'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { z } from 'zod'
import type { KbSection } from '@archwayai/kb-contract'
import { WIKILINK_RE, uriSegments } from '../kb/paths.ts'

type Section = z.infer<typeof KbSection>

const BROKEN = '#broken:'

/** Turns [[pod://…|Label]] into Markdown links: internal Studio routes, or a broken marker. */
function linkify(body: string, knownUris: ReadonlySet<string>, href: (p: string) => string): string {
  return body.replace(WIKILINK_RE, (_m, rawTarget: string, rawLabel?: string) => {
    const target = rawTarget.trim()
    const label = (rawLabel?.trim() || target).replace(/[[\]]/g, '')
    if (target.startsWith('pod://') && knownUris.has(target)) return `[${label}](${href(`/doc/${uriSegments(target).join('/')}`)})`
    return `[${label}](${BROKEN}${encodeURIComponent(target)})`
  })
}

const components: Components = {
  a({ href = '', children }) {
    if (href.startsWith(BROKEN)) {
      return (
        <span className="ks-broken-link" title={`Broken link: ${decodeURIComponent(href.slice(BROKEN.length))}`}>
          {children}
        </span>
      )
    }
    // react-markdown empties unsafe URLs such as javascript:. A `//` URL is another host.
    if (!href) return <span>{children}</span>
    if (href.startsWith('/') && !href.startsWith('//')) return <Link href={href}>{children}</Link>
    return (
      <a href={href} rel="noreferrer noopener" target="_blank">
        {children}
      </a>
    )
  },
}

/**
 * Renders a document's sections under their own headings. The H1 section is the title already shown
 * in the header, so only its body renders, and not at all when that body is just the tldr.
 */
export function DocBody({ sections, title, tldr, knownUris, href }: { sections: readonly Section[]; title: string; tldr: string; knownUris: ReadonlySet<string>; href: (p: string) => string }) {
  return (
    <div className="ks-doc-body ds-prose">
      {[...sections]
        .sort((a, b) => a.ord - b.ord)
        .map((s) => {
          const path = s.breadcrumb ? s.breadcrumb.split(' > ') : []
          const heading = path[path.length - 1]
          const depth = path.length
          const isTitle = depth === 1 && heading === title
          if (isTitle && tldr && s.body.trim() === tldr.trim()) return null
          const showHeading = heading && !isTitle
          const H = depth >= 3 ? 'h3' : 'h2'
          return (
            <section key={s.chunk_id} id={s.anchor} className="ks-doc-section" data-chunk-id={s.chunk_id}>
              {showHeading ? <H>{heading}</H> : null}
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
                {linkify(s.body, knownUris, href)}
              </ReactMarkdown>
            </section>
          )
        })}
    </div>
  )
}
