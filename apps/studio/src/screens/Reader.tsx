'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import { DocsReadingLayout } from '@archwayai/docs-ui/reading'
import { DsBreadcrumb, DsSidebarNav, DsToc } from '@archwayai/docs-ui/navigation'
import { Chip, ClearanceChip, LifecycleChip } from '../components/Chips.tsx'
import { DocBody } from '../components/DocBody.tsx'
import { EdgesRail } from '../components/EdgesRail.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { useAsync, useDocIndex, useKb, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { podOf, uriFromSegments, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import './reader.css'

type Href = (p: string) => string

const docHref = (href: Href, uri: string) => href(`/doc/${uriSegments(uri).join('/')}`)

function navGroups(rows: readonly KbDocIndexRow[], href: Href) {
  const groups = new Map<string, { title: string; slug: string; href: string }[]>()
  for (const r of rows) {
    const [pod = '', lane = '', dir = ''] = uriSegments(r.uri)
    const label = `${pod} · ${lane}/${dir}`
    const items = groups.get(label) ?? []
    items.push({ title: r.document.title, slug: r.uri, href: docHref(href, r.uri) })
    groups.set(label, items)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, items]) => ({ label, items: items.sort((a, b) => a.title.localeCompare(b.title)) }))
}

function DocFinder({ index, href, autoFocus = false }: { index: DocIndex; href: Href; autoFocus?: boolean }) {
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const matches = needle ? index.rows.filter((r) => r.document.title.toLowerCase().includes(needle) || r.uri.includes(needle)).slice(0, 40) : []
  return (
    <div className="ks-finder">
      <label className="ks-visually-hidden" htmlFor="ks-finder-input">
        Find a document
      </label>
      <input
        id="ks-finder-input"
        className="ks-input ks-finder__input"
        type="search"
        placeholder={`Find in ${index.rows.length.toLocaleString()} documents`}
        value={q}
        autoFocus={autoFocus}
        onChange={(e) => setQ(e.target.value)}
      />
      {needle ? (
        <ul className="ks-finder__results" aria-label="Matching documents">
          {matches.length === 0 ? <li className="ks-dim">No match</li> : null}
          {matches.map((r) => (
            <li key={r.uri}>
              <Link href={docHref(href, r.uri)}>{r.document.title}</Link>
              <span className="ks-dim ks-mono">{podOf(r.uri)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function Sidebar({ index, href, current }: { index: DocIndex; href: Href; current?: string }) {
  const groups = useMemo(() => navGroups(index.rows, href), [index, href])
  return (
    <div className="ks-sidebar">
      <DocFinder index={index} href={href} />
      <DsSidebarNav groups={groups} currentSlug={current} showCounts />
    </div>
  )
}

export function ReaderScreen({ segments }: { segments: string[] }) {
  const index = useDocIndex()
  const { href } = useKb()
  if (index.status === 'loading') return <Loading label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  if (segments.length === 0) return <Home index={index.data} href={href} />
  const uri = uriFromSegments(segments)
  const row = uri ? index.data.byUri.get(uri) : undefined
  if (!uri || !row) {
    return (
      <DocsReadingLayout
        nav={<Sidebar index={index.data} href={href} />}
        renderer={
          <div className="ks-state" role="alert">
            <strong>No document at {uri ?? segments.join('/')}</strong>
            <Link href={href('/')}>Back to the reader</Link>
          </div>
        }
      />
    )
  }
  return <DocView key={row.document.id} row={row} index={index.data} href={href} />
}

function Home({ index, href }: { index: DocIndex; href: Href }) {
  const { client } = useKb()
  const bases = useAsync(() => client.listBases(), 'bases')
  const recent = useMemo(() => [...index.rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 8), [index])
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const r of index.rows) c[r.document.lifecycle] = (c[r.document.lifecycle] ?? 0) + 1
    return c
  }, [index])
  return (
    <DocsReadingLayout
      nav={<Sidebar index={index} href={href} />}
      header={
        <header className="ks-doc-header">
          <h1 className="ks-page__title">Knowledge</h1>
          <p className="ks-page__dek">
            {index.rows.length.toLocaleString()} documents across {bases.status === 'ready' ? bases.data.bases.length : '…'} pods. Pick one from the sidebar or find it by name.
          </p>
        </header>
      }
      renderer={
        <div className="ks-home">
          <DocFinder index={index} href={href} />
          <section className="ks-home__pods" aria-label="Pods">
            {bases.status === 'ready'
              ? bases.data.bases.map((b) => (
                  <div key={b.id} className="ks-card ks-pod" data-testid="pod-card" data-kind={b.kind}>
                    <span className="ks-pod__kind ks-dim">{b.kind}</span>
                    <strong>{podLabel(b)}</strong>
                    {b.description ? <span className="ks-pod__description ks-dim">{b.description}</span> : null}
                    <span className="ks-mono ks-dim">{b.slug}</span>
                    <span className="ks-pod__count" data-metric>
                      {b.document_count.toLocaleString()}
                    </span>
                  </div>
                ))
              : null}
            {bases.status === 'error' ? <ErrorState error={bases.error} onRetry={bases.reload} /> : null}
          </section>
          <div className="ks-chips" aria-label="Lifecycle counts">
            {Object.entries(counts).map(([k, v]) => (
              <Chip key={k} label={k} value={v.toLocaleString()} />
            ))}
          </div>
          <section aria-label="Recently updated">
            <h2 className="ks-card__title">Recently updated</h2>
            <ul className="ks-recent">
              {recent.map((r) => (
                <li key={r.uri}>
                  <Link href={docHref(href, r.uri)}>{r.document.title}</Link>
                  <LifecycleChip lifecycle={r.document.lifecycle} />
                  <span className="ks-dim ks-mono">{podOf(r.uri)}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      }
    />
  )
}

function DocView({ row, index, href }: { row: KbDocIndexRow; index: DocIndex; href: Href }) {
  const { client } = useKb()
  const router = useRouter()
  const id = row.document.id
  const read = useAsync(() => client.readDocument(id), `read:${id}`)
  const graph = useAsync(() => client.documentGraph(id, 1), `graph:${id}`)
  const segments = uriSegments(row.uri)
  const [pod = '', lane = '', ...rest] = segments

  const nav = <Sidebar index={index} href={href} current={row.uri} />
  if (read.status === 'loading') return <DocsReadingLayout nav={nav} renderer={<Loading label="Reading…" />} />
  if (read.status === 'error') return <DocsReadingLayout nav={nav} renderer={<ErrorState error={read.error} onRetry={read.reload} />} />

  const doc = read.data.document
  const successor = doc.superseded_by ? index.byId.get(doc.superseded_by) : undefined
  const predecessor = doc.supersedes ? index.byId.get(doc.supersedes) : undefined
  const tocItems = read.data.sections
    .filter((s) => s.breadcrumb.includes(' > '))
    .map((s) => ({ title: s.breadcrumb.split(' > ').pop() ?? s.anchor, url: `#${s.anchor}` }))
  const edges =
    graph.status === 'ready' ? (
      <EdgesRail graph={graph.data} uri={row.uri} href={href} navigate={router.push} />
    ) : graph.status === 'error' ? (
      <ErrorState error={graph.error} onRetry={graph.reload} />
    ) : (
      <Loading label="Loading edges…" />
    )

  return (
    <DocsReadingLayout
      nav={nav}
      toc={
        <div className="ks-rail">
          {edges}
          <DsToc items={tocItems} />
        </div>
      }
      header={
        <header className="ks-doc-header">
          <DsBreadcrumb
            items={[
              { label: pod, href: href('/') },
              { label: lane },
              ...rest.slice(0, -1).map((s) => ({ label: s })),
              { label: doc.title },
            ]}
          />
          <h1 className="ks-page__title">{doc.title}</h1>
          {doc.tldr ? <p className="ks-page__dek">{doc.tldr}</p> : <p className="ks-page__dek ks-dim">No tldr yet.</p>}
          <div className="ks-chips" data-testid="meta-chips" aria-label="Typed frontmatter">
            <Chip label="pod" value={pod} tone="accent" />
            <LifecycleChip lifecycle={doc.lifecycle} withLabel />
            <Chip label="lane" value={doc.lane} />
            <Chip label="authority" value={doc.authority} />
            <ClearanceChip clearance={doc.clearance} withLabel />
            <Chip label="type" value={doc.type} />
            <Chip label="scope" value={doc.scope} />
            <Chip label="valid until" value={doc.valid_until ? doc.valid_until.slice(0, 10) : 'open'} />
          </div>
        </header>
      }
      actions={
        <div className="ks-doc-actions">
          {doc.lifecycle === 'superseded' ? (
            <div className="ks-banner ks-supersession" role="status" data-testid="supersession-banner">
              <strong>Superseded.</strong>
              <span>
                Agents no longer retrieve this page.{' '}
                {successor ? (
                  <>
                    The current version is <em>{successor.document.title}</em>.
                  </>
                ) : (
                  'Its successor is outside your view.'
                )}
              </span>
              {successor ? (
                <Link className="ks-btn ks-btn--primary" href={docHref(href, successor.uri)} data-testid="supersession-jump">
                  Open current version
                </Link>
              ) : null}
            </div>
          ) : null}
          {predecessor ? (
            <p className="ks-muted ks-supersedes">
              Supersedes <Link href={docHref(href, predecessor.uri)}>{predecessor.document.title}</Link>
            </p>
          ) : null}
          <div className="ks-doc-actions__row">
            <Link className="ks-btn" href={href(`/edit/${segments.join('/')}`)} data-testid="edit-link">
              Edit or rename
            </Link>
            <span className="ks-mono ks-dim ks-doc-uri">{row.uri}</span>
          </div>
          <div className="ks-edges-inline">{edges}</div>
        </div>
      }
      renderer={<DocBody sections={read.data.sections} title={doc.title} tldr={doc.tldr} knownUris={index.knownUris} href={href} />}
    />
  )
}
