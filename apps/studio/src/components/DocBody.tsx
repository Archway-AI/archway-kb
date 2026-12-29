'use client'

import { Disclosure } from '@archwayai/ui/ui'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { z } from 'zod'
import type { KbSection } from '@archwayai/kb-contract'
import { StudioLink } from '../kb/navigation.tsx'
import { WIKILINK_RE, findWikilinks, uriSegments } from '../kb/paths.ts'

type Section = z.infer<typeof KbSection>

const BROKEN = '#broken:'

/** Turns [[pod://…|Label]] into Markdown links: Studio-relative `/doc/…` routes, or a broken marker. */
function linkify(body: string, knownUris: ReadonlySet<string>): string {
  return body.replace(WIKILINK_RE, (_m, rawTarget: string, rawLabel?: string) => {
    const target = rawTarget.trim()
    const label = (rawLabel?.trim() || target).replace(/[[\]]/g, '')
    if (target.startsWith('pod://') && knownUris.has(target)) return `[${label}](/doc/${uriSegments(target).join('/')})`
    return `[${label}](${BROKEN}${encodeURIComponent(target)})`
  })
}

const components: Components = {
  a({ href = '', children, id, 'aria-label':label }) {
    if (href.startsWith(BROKEN)) {
      return (
        <span className="ks-broken-link" title={`Broken link: ${decodeURIComponent(href.slice(BROKEN.length))}`}>
          {children} (broken link)
        </span>
      )
    }
    // react-markdown empties unsafe URLs such as javascript:. A `//` URL is another host.
    if (!href) return <span>{children}</span>
    if (href.startsWith('#')) return <a href={href} id={id} aria-label={label}>{children}</a>
    // A same-origin path is a Studio route: StudioLink adds the link base and, embedded, calls the host.
    if (href.startsWith('/') && !href.startsWith('//')) return <StudioLink href={href}>{children}</StudioLink>
    return (
      <a href={href} rel="noreferrer noopener" target="_blank">
        {children}
      </a>
    )
  },
}

const RELATED_HEADING = /^(related|links|see also)$/i

/** True when a "Related" style section only repeats links the Connections rail already lists. */
export function isRedundantRelated(heading: string | undefined, body: string, connected: ReadonlySet<string> | undefined): boolean {
  if (!connected || !heading || !RELATED_HEADING.test(heading.trim())) return false
  const links = findWikilinks(body)
  return links.length > 0 && links.every((l) => connected.has(l.target))
}

/**
 * Renders a document's sections under their own headings. The H1 section is the title already shown
 * in the header, so only its body renders, and not at all when that body is just the tldr. An
 * authored Related section whose links all appear in Connections folds into a closed disclosure.
 */
export function DocBody({
  sections,
  title,
  tldr,
  knownUris,
  connected,
}: {
  sections: readonly Section[]
  title: string
  tldr: string
  knownUris: ReadonlySet<string>
  /** URIs already listed in the Connections rail. */
  connected?: ReadonlySet<string>
}) {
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
          if (showHeading && isRedundantRelated(heading, s.body, connected)) {
            return (
              <section key={s.chunk_id} id={s.anchor} className="ks-doc-section" data-chunk-id={s.chunk_id}>
                <Disclosure className="ks-doc-related" data-testid="related-collapsed" summary={<>{heading} <span className="ks-dim">· already in Connections</span></>}>
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
                    {linkify(s.body, knownUris)}
                  </ReactMarkdown>
                </Disclosure>
              </section>
            )
          }
          return (
            <section key={s.chunk_id} id={s.anchor} className="ks-doc-section" data-chunk-id={s.chunk_id}>
              {showHeading ? <H>{heading}</H> : null}
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
                {linkify(s.body, knownUris)}
              </ReactMarkdown>
            </section>
          )
        })}
    </div>
  )
}

/**
 * The editor's Preview pane: the draft's body (frontmatter dropped) through the same wikilink and link
 * rules as the reader. It stays on the app surface, so it reads in Instrument Sans, not the docs serif.
 */
export function MarkdownPreview({ body, knownUris }: { body: string; knownUris: ReadonlySet<string> }) {
  return (
    <div className="ks-doc-body ds-prose ks-md-preview" data-testid="editor-preview">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {linkify(body, knownUris)}
      </ReactMarkdown>
    </div>
  )
}
