'use client'
import { calendarDate, DateField } from '../components/DateField.tsx'
import { Disclosure, EmptyState, SidePanel } from '@archwayai/ui/ui'
import { useStudioNavigation } from '../kb/navigation.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui'
import { Browse } from '../components/StudioShell.tsx'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Search, X } from 'lucide-react'
import { PageActions } from '@archwayai/ui/frame'
import { shortDate } from './Library.tsx'
import { visibility, validity } from '../kb/document-facts.ts'
import { LifecycleChip } from '../components/Chips.tsx'
import { DocBody } from '../components/DocBody.tsx'
import { EdgesRail, edgeLists } from '../components/EdgesRail.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { copyText } from '../kb/clipboard.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { loadEditorSource } from '../kb/markdown.ts'
import { WIKILINK_RE, readablePath, uriFromSegments, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import { DAY_MS } from '../kb/time.ts'
import { asOfIso, notValidText } from '../kb/time-travel.ts'
import { useUrlState } from '../kb/url-state.ts'
import './reader.css'

const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

export function DocScreen({ segments }: { segments: string[] }) {
  const index = useDocIndex()
  const collections = useBases()
  const collection = collections.data?.bases.find(b => b.slug === segments[0])
  if (index.status === 'loading') return <Loading onRetry={index.reload} label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  const uri = uriFromSegments(segments)
  const row = uri ? index.data.byUri.get(uri) : undefined
  if (!uri || !row) {
    return (
      <div className="ks-page">
        <PageActions title={segments.at(-1)?.replace(/\.md$/, '').replaceAll('-', ' ') || 'Document'} back={{ label: 'Library', href: '/library' }} />
        <EmptyState role="alert" icon={<Search />} title="No document at this address"
          description={uri ? (collection ? podLabel(collection) : segments[0]) + ' / ' + readablePath(uri).replaceAll('-', ' ') : segments.join(' / ')}
          primaryLabel="Back to Library" primaryHref="/library" LinkComponent={StudioLink}>
          <Disclosure summary="For developers">{uri ?? segments.join('/')}</Disclosure>
        </EmptyState>
      </div>
    )
  }
  return <DocView key={row.document.id} row={row} index={index.data} indexVersion={index.version} />
}

type Meta = KbDocIndexRow['document']

/** A plain-word trust label from the document's own facts. Never a numeric score. */
export function trustLabel(doc: Meta, inbound: { kind: string }[]): string {
  if (doc.lifecycle === 'draft' || doc.lifecycle === 'proposed') return 'Draft'
  if (doc.lane === 'law' && doc.lifecycle === 'active' && inbound.some((e) => e.kind === 'governs')) return 'Rule'
  const cites = inbound.filter((e) => e.kind === 'cites').length
  if (cites > 0) return `Cited by ${cites}`
  if (doc.evidence_refs.length > 0 || inbound.some((e) => e.kind === 'evidence')) return 'Has evidence'
  if (doc.lane === 'law' && doc.lifecycle === 'active') return 'Rule'
  return 'Not known'
}

/** Freshness: when it last changed, plus an expiry or overdue note from valid_until. */
export function freshness(updatedAt: string, validUntil: string | null, now: number): { text: string; note: string | null } {
  const text = shortDate(updatedAt)
  if (!validUntil) return { text, note: null }
  const left = Date.parse(validUntil) - now
  if (left < 0) return { text, note: `overdue since ${shortDate(validUntil)}` }
  if (left < 30 * DAY_MS) return { text, note: `expires in ${Math.max(1, Math.ceil(left / DAY_MS))} days` }
  return { text, note: null }
}

export interface DocCrumb {
  label: string
  /** A Studio-relative path. */
  href?: string
}

/**
 * docs-ui's DsBreadcrumb markup, with linked crumbs rendered as StudioLink so an embedding host's
 * navigate sees the click. The last crumb is the current page and never links.
 */
export function DocBreadcrumb({ items }: { items: readonly DocCrumb[] }) {
  if (items.length === 0) return null
  return (
    <nav className="ds-breadcrumb" aria-label="Breadcrumb">
      <ol className="ds-breadcrumb__list">
        {items.map((item, i) => {
          const isLast = i === items.length - 1
          return (
            <li key={`${item.label}-${i}`}>
              {item.href && !isLast ? (
                <StudioLink href={item.href} className="ds-unstyled" data-testid="doc-crumb-link">
                  {item.label}
                </StudioLink>
              ) : (
                <span aria-current={isLast ? 'page' : undefined}>{item.label}</span>
              )}
              {!isLast ? (
                <span className="ds-breadcrumb__sep" aria-hidden="true">
                  /
                </span>
              ) : null}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

function Contents({ items }: { items: { title: string; url: string }[] }) {
  const [active, setActive] = useState(items[0]?.url)
  useEffect(() => {
    const sync = () => {
      const passed = items.filter((item) => (document.getElementById(item.url.slice(1))?.getBoundingClientRect().top ?? Infinity) <= 128)
      setActive(passed.at(-1)?.url ?? items[0]?.url)
    }
    sync()
    document.addEventListener('scroll', sync, true)
    return () => document.removeEventListener('scroll', sync, true)
  }, [items])
  return (
    <>
      {items.map((item) => (
        <a key={item.url} href={item.url} onClick={() => setActive(item.url)} aria-current={active === item.url ? 'location' : undefined}>
          {item.title}
        </a>
      ))}
    </>
  )
}

function useIsWide(query: string) {
  const [wide, setWide] = useState(true)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const sync = () => setWide(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [query])
  return wide
}

function AgentMenu({ children, onPack, onSearch, debugHref }: { children: (close: () => void) => React.ReactNode; onPack: () => void; onSearch: () => void; debugHref: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('.ks-date-panel')) return
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  return (
    <div className="ks-menu" ref={ref} onKeyDown={event => {
      if (!open || event.defaultPrevented) return
      if (event.key === 'Escape') {
        setOpen(false)
        event.currentTarget.querySelector('button')?.focus()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.ks-menu__pop :is(button:not(:disabled), a, summary)'))
          .filter(item => item.getClientRects().length)
        const index = items.findIndex(item => item === document.activeElement)
        const next = event.key === 'ArrowDown' ? index + 1 : index < 1 ? items.length - 1 : index - 1
        event.preventDefault()
        items[next % items.length]?.focus()
      }
    }}>
      <button type="button" className="ks-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="doc-agent-menu">
        More <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div className="ks-menu__pop ks-menu__pop--right" role="menu">
          {children(() => setOpen(false))}
          <button type="button" role="menuitem" className="ks-menu__item" onClick={() => (setOpen(false), onPack())}>
            Preview for an agent
          </button>
          <StudioLink href={debugHref} role="menuitem" className="ks-menu__item" onClick={() => { setOpen(false); onSearch() }}>
            Open in Search tests
          </StudioLink>
        </div>
      ) : null}
    </div>
  )
}

/** `View as of`: a date picker that sets `?as_of=`. */
function AsOfPicker({ value, onChange, open, setOpen }: {
  value: string
  onChange: (date: string | null) => void
  open: boolean
  setOpen: (open: boolean) => void
}) {
  const [date, setDate] = useState(value.slice(0, 10))
  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); setDate(value.slice(0, 10)) }}>
      <PopoverTrigger className="ks-btn" data-testid="doc-as-of-open">{value ? 'As of ' + calendarDate(value, false) : 'View as of'} <ChevronDown size={14} aria-hidden /></PopoverTrigger>
      <PopoverContent collisionPadding={16} align="start" className="ks-date-panel" aria-label="View as of">
        <form className="ks-filter-fields" onSubmit={e => { e.preventDefault(); onChange(date || null); setOpen(false) }}>
          <label>View as of<DateField clock value={date} onChange={e => setDate(e.target.value)} data-testid="doc-as-of" /></label>
          <div className="ks-date-actions">
            <button data-testid="doc-as-of-back" type="button" className="ks-btn" onClick={() => { onChange(null); setOpen(false) }}>Back to current</button>
            <button className="ks-btn ks-btn--primary">Apply date</button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}

/** The as-of banner: what the date means, or why the document is not valid then. */
export function AsOfBanner({ doc, asOf }: { doc: { valid_from: string | null; valid_until: string | null }; asOf: string }) {
  const invalid = notValidText(doc, asOf)
  return (
    <div className="ks-notice ks-pods__row ks-asof-banner" data-tone="warning" role="status" data-testid="doc-as-of-banner" data-valid={invalid ? 'false' : 'true'} data-ds-surface="app">
      {invalid ? <strong title={invalid}>This version was not in force on {calendarDate(asOf, false)}</strong> : <strong>Viewing as of {calendarDate(asOf)}</strong>}
      <span className="ks-muted">This check uses the current text.</span>
    </div>
  )
}

function DocView({ row, index, indexVersion }: { row: KbDocIndexRow; index: DocIndex; indexVersion: number }) {
  const navigation = useStudioNavigation()
  const { client, agent, setUi, setQuestion, showToast } = useKb()
  const bases = useBases()
  const id = row.document.id
  const [url, setUrl] = useUrlState({ as_of: '' })
  const asOf = asOfIso(url.as_of)
  // The index version changes on every live re-index, so an accepted proposal shows up here.
  const read = useAsync(() => client.readDocument(id, asOf ? { as_of: asOf } : {}), `read:${id}:${indexVersion}:${asOf ?? ''}`, { keep: true })
  const links = useAsync(() => client.documentGraph(id, 1), `graph:${id}:${indexVersion}`, { keep: true })
  const wide = useIsWide('(min-width: 1024px)')
  const [dateOpen, setDateOpen] = useState(false)
  const [railOpen, setRailOpen] = useState<boolean | 'preview' | null>(null)
  const [now] = useState(() => Date.now())
  const segments = uriSegments(row.uri)
  const [pod = ''] = segments
  const setAgentDoc = agent.setDoc

  useEffect(() => {
    setAgentDoc({ uri: row.uri, title: row.document.title })
    return () => setAgentDoc(null)
  }, [row.uri, row.document.title, setAgentDoc])

  const base = bases.status === 'ready' ? bases.data.bases.find((b) => b.slug === pod) : undefined
  const successorId = read.data?.document.superseded_by ?? row.document.superseded_by
  const outside = successorId && !index.byId.has(successorId)
  const successorUri = links.data?.nodes.find(n => n.id === successorId)?.uri
  const visible = useCallback((uri: string) =>
    !outside || (successorUri ? uri !== successorUri : index.knownUris.has(uri)),
  [outside, successorUri, index.knownUris])
  const graph = useMemo(() => {
    if (links.status !== 'ready' || !outside) return links
    return {
      ...links,
      data: {
        ...links.data,
        nodes: links.data.nodes.filter(n => visible(n.uri)),
        edges: links.data.edges.filter(e => visible(e.src_uri) && visible(e.dst_uri)),
      },
    }
  }, [links, outside, visible])
  const podTitle = base ? podLabel(base) : pod
  const edges = useMemo(() => (graph.status === 'ready' ? edgeLists(graph.data, row.uri) : null), [graph, row.uri])
  const connected = useMemo(() => (edges ? new Set([...edges.inbound, ...edges.outbound].map((e) => e.uri)) : undefined), [edges])

  if (read.status === 'loading') return <Loading onRetry={read.reload} label="Reading…" />
  const doc = read.status === 'ready' ? read.data.document : row.document
  const dates = validity(doc.valid_from, doc.valid_until, now)
  const debugHref = `/retrieval?focus=${encodeURIComponent(row.uri)}`

  const copyUri = async () => showToast((await copyText(row.uri)) ? 'Copied the agent address.' : "Couldn't reach the clipboard.")
  const copyForAgent = async () => {
    try {
      const source = await loadEditorSource(client, id)
      const ok = await copyText(source.markdown)
      showToast(
        ok
          ? source.origin === 'raw'
            ? 'Copied the source for an agent.'
            : 'Copied text rebuilt from indexed sections'
          : "Couldn't reach the clipboard."
      )
    } catch {
      showToast("Couldn't read the document source.")
    }
  }

  const picker = <AsOfPicker open={dateOpen} setOpen={setDateOpen} value={url.as_of} onChange={d => setUrl({ as_of: d })} />
  const tocItems = read.status !== 'ready' ? [] : read.data.sections
    .filter((s) => s.breadcrumb.includes(' > '))
    .map((s) => ({ title: s.breadcrumb.split(' > ').pop() ?? s.anchor, url: `#${s.anchor}` }))
  const metadata = <Disclosure summary="For developers">
    {!wide && <p>Type · {doc.type} · Classification · {edges ? trustLabel(doc, edges.inbound) : graph.status === 'loading' ? 'Loading…' : 'Unavailable'}</p>}
    <p>archway.kb.v1 · KbDocumentMeta</p>
    <pre className="ks-full-proposal">{JSON.stringify(doc, null, 2)}</pre>
  </Disclosure>
  const more = (
    <AgentMenu onPack={() => setUi({ agent: true })} onSearch={() => setQuestion(doc.title)} debugHref={debugHref}>
      {close => <>
        {!wide && <><button type="button" className="ks-menu__item" role="menuitem" data-testid="browse-button"
          onClick={() => { close(); setUi({ tree: true }) }}>Folders</button>{!url.as_of && <button type="button" role="menuitem" className="ks-menu__item" data-testid="doc-as-of-open"
          onClick={() => { close(); setDateOpen(true) }}>View as of</button>}</>}
        {!wide && read.status === 'ready' && graph.status === 'ready' && (
          <button type="button" role="menuitem" className="ks-menu__item" onClick={() => { close(); setRailOpen('preview') }}>
            Preview connections
          </button>
        )}
        <button type="button" role="menuitem" className="ks-menu__item" onClick={copyUri} data-testid="copy-uri">Copy agent address</button>
      </>}
    </AgentMenu>
  )
  const copy = <button className="ks-btn ks-copy-agent" type="button" disabled={read.status !== 'ready'} onClick={copyForAgent}>Copy for an agent</button>
  const actions = wide ? <>{picker}{more}{copy}</> : <>{copy}{(dateOpen || url.as_of) && picker}{more}</>
  const showDetails = railOpen ?? navigation.mode === 'next'
  const header = (
    <PageActions title={doc.title} back={{ label: 'Library', href: '/library' }} titleBadge={wide && read.status === 'ready' && <LifecycleChip lifecycle={doc.lifecycle} />}>
      <div className="ks-doctop__actions">
        {wide && navigation.mode === 'next' && <><Browse />{actions}</>}
        {wide && !showDetails && <button className="ks-btn" onClick={() => setRailOpen(true)}>Details</button>}
        <StudioLink className={wide || navigation.mode === 'host' ? 'ks-btn' : 'ks-btn ks-btn--primary'} href={`/edit/${segments.join('/')}`} data-testid="edit-link">Edit</StudioLink>
        {wide && navigation.mode === 'host' && <Browse embedded />}
      </div>
    </PageActions>
  )
  const phoneActions = !wide && <>
    <LifecycleChip lifecycle={doc.lifecycle} />
    <p className="ks-muted">{podTitle}</p>
    <div className="ks-doctop__actions">{actions}</div>
  </>
  const detailsTitle = <div className="ks-details__head">
    <div>
      {wide && <h2>Details</h2>}
      <p className="ks-muted">{wide ? (doc.lane === 'law' ? 'Rule in' : 'Evidence in') : doc.title + ' ·'} {podTitle}</p>
    </div>
    {wide && <button aria-label="Close details" onClick={() => setRailOpen(false)}><X size={15} /></button>}
  </div>

  if (read.status === 'error') {
    const previous = doc.supersedes && index.byId.get(doc.supersedes)
    return (
      <div className="ks-page ks-docpage">
        {header}
        <div className="ks-reading">
          <div>{phoneActions}<ErrorState title="Could not load the text" detail="The document details are still available." error={read.error} onRetry={read.reload} /></div>
          {(!wide || showDetails) && <aside className="ks-details">
            {detailsTitle}
            {wide && navigation.mode === 'host' && <div className="ks-doctop__actions">{actions}</div>}
            <dl className="ks-props">
              <div><dt>Status</dt><dd><LifecycleChip lifecycle={doc.lifecycle} /></dd></div>
              <div><dt>{dates.start}</dt><dd>{doc.valid_from ? shortDate(doc.valid_from) : 'No start date'} {dates.note}</dd></div>
              {doc.valid_until && <div><dt>{dates.end}</dt><dd>{shortDate(doc.valid_until)}</dd></div>}
              {doc.supersedes && <div><dt>Replaces</dt><dd>{previous ? previous.document.title : 'Outside your view'}</dd></div>}
              <div><dt>Who sees it</dt><dd>{visibility(doc, podTitle)}</dd></div>
              <div><dt>Changed</dt><dd>{shortDate(row.updated_at)}</dd></div>
            </dl>
            {graph.status === 'ready' && <EdgesRail collection={podTitle} graph={graph.data} uri={row.uri} />}
            {graph.status === 'error' && <><h3>Connections</h3><ErrorState title="Could not load links" error={graph.error} onRetry={graph.reload} /></>}
          </aside>}
        </div>
      </div>
    )
  }

  const successor = doc.superseded_by ? index.byId.get(doc.superseded_by) : undefined
  const predecessor = doc.supersedes ? index.byId.get(doc.supersedes) : undefined
  const [slug, lane, ...path] = uriSegments(row.uri)
  const collection = '/library?pod=' + encodeURIComponent(slug ?? '')
  const kind = collection + '&lane=' + lane
  const fresh = freshness(row.updated_at, doc.valid_until, now)
  const sections = outside && read.status === 'ready'
    ? read.data.sections.map(section => ({
        ...section,
        body: section.body.replace(WIKILINK_RE, (link, target: string) =>
          visible(target.trim()) ? link : 'Document outside your view'),
      }))
    : read.data?.sections
  const validityEnded = doc.valid_until !== null && Date.parse(doc.valid_until) < now && doc.lifecycle !== 'superseded'
  const rail = (
    <div className="ks-docrail" data-testid="doc-rail">
      {graph.status === 'ready' ? <EdgesRail preview={!wide && railOpen === 'preview'} collection={podTitle} graph={graph.data} uri={row.uri} />
        : graph.status === 'loading' && <Loading onRetry={graph.reload} label="Loading connections…" />}
      {wide && tocItems.length > 0 ? (
        <nav className="ks-docrail__toc" aria-label="On this page">
          <h2 className="ks-section-label">On this page</h2>
          <Contents items={tocItems} />
        </nav>
      ) : null}
    </div>
  )

  const details = (
        <aside className="ks-details">
          {detailsTitle}
          <dl className="ks-props" data-ds-surface="app" data-testid="meta-chips" aria-label="Document properties">
            {!wide && <div><dt>Kind</dt><dd>{doc.lane === 'law' ? 'Rule' : 'Evidence'}</dd></div>}
            <div>
              <dt>Status</dt>
              <dd>
                <LifecycleChip lifecycle={doc.lifecycle} />
              </dd>
            </div>
            <div>
              <dt>Owner</dt>
              <dd>{doc.authority}</dd>
            </div>
            <div>
              <dt>{dates.start}</dt>
              <dd>
                {doc.valid_from ? shortDate(doc.valid_from) : 'No start date'}
                {dates.note && <p>{dates.note}</p>}
              </dd>
            </div>
            <div>
              <dt>{dates.end}</dt>
              <dd>{doc.valid_until ? shortDate(doc.valid_until) : 'No end date'}</dd>
            </div>
            {doc.supersedes && <div><dt>Replaces</dt><dd>{predecessor
              ? <StudioLink href={docPath(predecessor.uri)}>{predecessor.document.title}</StudioLink>
              : 'Outside your view'}</dd></div>}
            <div>
              <dt>Who sees it</dt>
              <dd>{visibility(doc, podTitle)}</dd>
            </div>
            <div>
              <dt>Changed</dt>
              <dd>
                {fresh.text}
                {fresh.note ? <span className="ks-props__note"> · {fresh.note}</span> : null}
              </dd>
            </div>
            {wide && <>
            <div>
              <dt>Collection</dt>
              <dd>{podTitle}</dd>
            </div>
            <div>
              <dt>Type</dt>
              <dd>{doc.type}</dd>
            </div>
            <div>
              <dt>Classification</dt>
              <dd data-testid="trust">{edges ? trustLabel(doc, edges.inbound) : graph.status === 'loading' ? 'Loading…' : 'Unavailable'}</dd>
            </div>
            </>}
          </dl>

          {wide && navigation.mode === 'host' && <div className="ks-doctop__actions">{actions}</div>}
          {graph.status !== 'error' && rail}
          {!wide && tocItems.length > 0 && <Disclosure summary="On this page">
          <nav className="ks-docrail__toc" aria-label="On this page">
            <Contents items={tocItems} />
          </nav>
        </Disclosure>}
          {metadata}
          {graph.status === 'error' && <><h3>Connections</h3><ErrorState title="Could not load links" error={graph.error} onRetry={graph.reload} /></>}
        </aside>
  )
  return (
    <div className="ks-page ks-docpage">
      {header}

      <article className="ks-reading" data-testid="reading">
        <header className="ks-reading__head">
          {asOf ? <AsOfBanner doc={doc} asOf={asOf} /> : null}
          {doc.lifecycle === 'superseded' ? (
            <div className="ks-notice ks-pods__row ks-supersession" data-tone="warning" role="status" data-testid="supersession-banner" data-ds-surface="app">
              <strong>This version was replaced{successor && doc.valid_until ? ' on ' + calendarDate(doc.valid_until, false) : ''}</strong>
              <span className="ks-muted">Agents no longer retrieve this page. {successor ? `Open the current version before using this ${doc.type.replaceAll('_', ' ')}.` : 'The current version is outside your access.'}</span>
              {successor ? (
                <StudioLink className="ks-btn" href={docPath(successor.uri)} data-testid="supersession-jump">
                  Open current version
                </StudioLink>
              ) : null}
            </div>
          ) : null}

          {validityEnded ? (
            <div className="ks-notice ks-pods__row" data-tone="warning" role="status" data-testid="validity-banner" data-ds-surface="app">
              <strong>This {doc.type.replaceAll('_', ' ')} ended on {calendarDate(doc.valid_until ?? '', false)}</strong>
              <span>Check for newer dates before relying on this page.</span>
            </div>
          ) : null}
          {phoneActions}
          {!wide && <button type="button" className="ks-phone-details" onClick={() => setRailOpen(true)}><ChevronRight size={14} />Details</button>}
          {!wide && graph.status === 'error' && <p role="status">Could not load links. Open Details to try again.</p>}
          <DocBreadcrumb
            items={[
              { label: podTitle, href: collection },
              { label: lane === 'law' ? 'Rule' : 'Evidence', href: kind },
              ...path.slice(0, -1).map((label, i) => ({ label, href: kind + '&folder=' + encodeURIComponent(path.slice(0, i + 1).join('/')) })),
              { label: doc.type.charAt(0).toUpperCase() + doc.type.slice(1) + (doc.lane === 'law' ? ', Rule' : ', Evidence') },
            ]}
          />

          <h1 className="ks-page__title">{doc.title}</h1>
          {doc.tldr.trim() ? <p className="ks-reading__dek">{doc.tldr}</p> : null}
        </header>

        {wide ? showDetails && details : railOpen && <SidePanel title="Details" recordKey={row.uri} onClose={() => setRailOpen(false)}>{details}</SidePanel>}

        <div className="ks-reading__body">
          <DocBody sections={sections ?? read.data.sections} title={doc.title} tldr={doc.tldr} knownUris={index.knownUris} connected={connected} />
        </div>
      </article>
    </div>
  )
}
