'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { DsToc } from '@archwayai/docs-ui/navigation'
import { LifecycleChip, LockChip } from '../components/Chips.tsx'
import { DocBody } from '../components/DocBody.tsx'
import { EdgesRail, connectionCounts, edgeLists } from '../components/EdgesRail.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { copyText } from '../kb/clipboard.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, type DocIndex } from '../kb/context.tsx'
import type { KbDocIndexRow } from '../kb/gaps.ts'
import { loadEditorSource } from '../kb/markdown.ts'
import { uriFromSegments, uriSegments } from '../kb/paths.ts'
import { podLabel } from '../kb/pods.ts'
import { DAY_MS, relativeTime } from '../kb/time.ts'
import { AS_OF_CAPTION, asOfIso, notValidText } from '../kb/time-travel.ts'
import { useUrlState } from '../kb/url-state.ts'
import './reader.css'

const docPath = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

export function DocScreen({ segments }: { segments: string[] }) {
  const index = useDocIndex()
  if (index.status === 'loading') return <Loading label="Loading the document index…" />
  if (index.status === 'error') return <ErrorState error={index.error} onRetry={index.reload} />
  const uri = uriFromSegments(segments)
  const row = uri ? index.data.byUri.get(uri) : undefined
  if (!uri || !row) {
    return (
      <div className="ks-page">
        <div className="ks-state" role="alert">
          <strong>No document at {uri ?? segments.join('/')}</strong>
          <StudioLink href="/library">Back to the library</StudioLink>
        </div>
      </div>
    )
  }
  return <DocView key={row.document.id} row={row} index={index.data} indexVersion={index.version} />
}

type Meta = KbDocIndexRow['document']

/** A plain-word trust label from the document's own facts. Never a numeric score. */
export function trustLabel(doc: Meta, inbound: { kind: string }[]): string {
  if (doc.lifecycle === 'draft' || doc.lifecycle === 'proposed') return 'Draft'
  if (doc.lane === 'law' && doc.lifecycle === 'active' && inbound.some((e) => e.kind === 'governs')) return 'Governed'
  const cites = inbound.filter((e) => e.kind === 'cites').length
  if (cites > 0) return `Cited by ${cites}`
  if (doc.evidence_refs.length > 0 || inbound.some((e) => e.kind === 'evidence')) return 'Has evidence'
  if (doc.lane === 'law' && doc.lifecycle === 'active') return 'Governed'
  return '—'
}

/** Freshness: when it last changed, plus an expiry or overdue note from valid_until. */
export function freshness(updatedAt: string, validUntil: string | null, now: number): { text: string; note: string | null } {
  const text = `updated ${relativeTime(updatedAt, now)}`
  if (!validUntil) return { text, note: null }
  const left = Date.parse(validUntil) - now
  if (left < 0) return { text, note: `overdue since ${validUntil.slice(0, 10)}` }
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

const validWindow = (from: string | null, until: string | null) => (from || until ? `${from ? from.slice(0, 10) : '…'} → ${until ? until.slice(0, 10) : 'open'}` : 'Always')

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

function AgentMenu({ onCopy, onPack, debugHref }: { onCopy: () => void; onPack: () => void; debugHref: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  return (
    <div className="ks-menu" ref={ref} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" className="ks-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} data-testid="doc-agent-menu">
        Agent <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div className="ks-menu__pop ks-menu__pop--right" role="menu">
          <button type="button" role="menuitem" className="ks-menu__item" onClick={() => (setOpen(false), onCopy())}>
            Copy for agent
          </button>
          <button type="button" role="menuitem" className="ks-menu__item" onClick={() => (setOpen(false), onPack())}>
            Preview context pack
          </button>
          <StudioLink href={debugHref} role="menuitem" className="ks-menu__item" onClick={() => setOpen(false)}>
            Debug retrieval for this doc
          </StudioLink>
        </div>
      ) : null}
    </div>
  )
}

/** `View as of…`: a date picker that sets `?as_of=`. */
function AsOfPicker({ value, onChange }: { value: string; onChange: (date: string | null) => void }) {
  const [open, setOpen] = useState(false)
  if (!open && value === '')
    return (
      <button type="button" className="ks-btn" onClick={() => setOpen(true)} data-testid="doc-as-of-open">
        View as of…
      </button>
    )
  return (
    <label className="ks-asof-pick">
      <span className="ks-visually-hidden">View as of</span>
      <input className="ks-input" type="date" value={value.slice(0, 10)} onChange={(e) => onChange(e.target.value || null)} data-testid="doc-as-of" />
    </label>
  )
}

/** The as-of banner: what the date means, or why the document is not valid then. */
export function AsOfBanner({ doc, asOf, onBack }: { doc: { valid_from: string | null; valid_until: string | null }; asOf: string; onBack: () => void }) {
  const invalid = notValidText(doc, asOf)
  return (
    <div className="ks-banner ks-asof-banner" role="status" data-testid="doc-as-of-banner" data-valid={invalid ? 'false' : 'true'} data-ds-surface="app">
      {invalid ? <strong>{invalid}.</strong> : <strong>Viewing as of {asOf.slice(0, 10)}.</strong>}
      <span className="ks-dim ks-asof-banner__caption">{AS_OF_CAPTION}</span>
      <button type="button" className="ks-linkbtn" onClick={onBack} data-testid="doc-as-of-back">
        Back to current
      </button>
    </div>
  )
}

function DocView({ row, index, indexVersion }: { row: KbDocIndexRow; index: DocIndex; indexVersion: number }) {
  const { client, agent, setUi, showToast } = useKb()
  const bases = useBases()
  const id = row.document.id
  const [url, setUrl] = useUrlState({ as_of: '' })
  const asOf = asOfIso(url.as_of)
  // The index version changes on every live re-index, so an accepted proposal shows up here.
  const read = useAsync(() => client.readDocument(id, asOf ? { as_of: asOf } : {}), `read:${id}:${indexVersion}:${asOf ?? ''}`, { keep: true })
  const graph = useAsync(() => client.documentGraph(id, 1), `graph:${id}:${indexVersion}`, { keep: true })
  const wide = useIsWide('(min-width: 1024px)')
  const [railOpen, setRailOpen] = useState<boolean | null>(null)
  const [now] = useState(() => Date.now())
  const segments = uriSegments(row.uri)
  const [pod = '', lane = '', ...rest] = segments
  const setAgentDoc = agent.setDoc

  useEffect(() => {
    setAgentDoc({ uri: row.uri, title: row.document.title })
    return () => setAgentDoc(null)
  }, [row.uri, row.document.title, setAgentDoc])

  const base = bases.status === 'ready' ? bases.data.bases.find((b) => b.slug === pod) : undefined
  const podTitle = base ? podLabel(base) : pod
  const edges = useMemo(() => (graph.status === 'ready' ? edgeLists(graph.data, row.uri) : null), [graph, row.uri])
  const connected = useMemo(() => (edges ? new Set([...edges.inbound, ...edges.outbound].map((e) => e.uri)) : undefined), [edges])

  if (read.status === 'loading') return <Loading label="Reading…" />
  if (read.status === 'error') return <ErrorState error={read.error} onRetry={read.reload} />

  const doc = read.data.document
  const successor = doc.superseded_by ? index.byId.get(doc.superseded_by) : undefined
  const predecessor = doc.supersedes ? index.byId.get(doc.supersedes) : undefined
  const tocItems = read.data.sections
    .filter((s) => s.breadcrumb.includes(' > '))
    .map((s) => ({ title: s.breadcrumb.split(' > ').pop() ?? s.anchor, url: `#${s.anchor}` }))
  const fresh = freshness(row.updated_at, doc.valid_until, now)
  const validityEnded = doc.valid_until !== null && Date.parse(doc.valid_until) < now && doc.lifecycle !== 'superseded'
  const counts = graph.status === 'ready' ? connectionCounts(graph.data, row.uri) : null
  const debugHref = `/retrieval?q=${encodeURIComponent(doc.title)}&focus=${encodeURIComponent(row.uri)}`

  const copyUri = async () => showToast((await copyText(row.uri)) ? 'Copied the pod:// URI.' : "Couldn't reach the clipboard.")
  const copyForAgent = async () => {
    try {
      const source = await loadEditorSource(client, id)
      const ok = await copyText(`Source: ${row.uri}\n\n${source.markdown}`)
      showToast(ok ? (source.origin === 'raw' ? 'Copied the source for an agent.' : 'Copied Markdown rebuilt from sections (no source route on this server).') : "Couldn't reach the clipboard.")
    } catch {
      showToast("Couldn't read the document source.")
    }
  }

  const open = railOpen ?? wide
  const rail = (
    <details
      className="ks-docrail"
      data-ds-surface="app"
      open={open || wide}
      onToggle={(e) => {
        if (!wide) setRailOpen((e.currentTarget as HTMLDetailsElement).open)
      }}
      data-testid="doc-rail"
    >
      <summary className="ks-docrail__summary">On this page &amp; connections</summary>
      {tocItems.length > 0 ? (
        <nav className="ks-docrail__toc" aria-label="On this page">
          <DsToc items={tocItems} />
        </nav>
      ) : null}
      <details className="ks-docrail__connections" open>
        <summary className="ks-section-label">
          Connections{' '}
          <span className="ks-dim" data-testid="connection-counts">
            {counts ? `${counts.inbound} in · ${counts.outbound} out` : '—'}
          </span>
        </summary>
        {graph.status === 'ready' ? (
          <EdgesRail graph={graph.data} uri={row.uri} />
        ) : graph.status === 'error' ? (
          <ErrorState error={graph.error} onRetry={graph.reload} />
        ) : (
          <Loading label="Loading connections…" />
        )}
      </details>
    </details>
  )

  return (
    <div className="ks-page ks-docpage">
      <div className="ks-doctop">
        <DocBreadcrumb
          items={[
            { label: podTitle, href: `/library?pod=${encodeURIComponent(pod)}` },
            { label: lane },
            ...rest.slice(0, -1).map((s) => ({ label: s })),
            { label: doc.title },
          ]}
        />
        <div className="ks-doctop__actions">
          <button type="button" className="ks-btn" onClick={copyUri} data-testid="copy-uri">
            Copy URI
          </button>
          <AsOfPicker value={url.as_of} onChange={(d) => setUrl({ as_of: d })} />
          <AgentMenu onCopy={copyForAgent} onPack={() => setUi({ agent: true })} debugHref={debugHref} />
          <StudioLink className="ks-btn" href={`/edit/${segments.join('/')}`} data-testid="edit-link">
            Edit
          </StudioLink>
        </div>
      </div>

      <article className="ks-reading" data-ds-surface="docs" data-testid="reading">
        <header className="ks-reading__head">
          <h1 className="ks-display ks-reading__title">{doc.title}</h1>
          {doc.tldr.trim() ? <p className="ks-reading__dek">{doc.tldr}</p> : null}
          {asOf ? <AsOfBanner doc={doc} asOf={asOf} onBack={() => setUrl({ as_of: null })} /> : null}
          {doc.lifecycle === 'superseded' ? (
            <div className="ks-banner ks-supersession" role="status" data-testid="supersession-banner" data-ds-surface="app">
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
                <StudioLink className="ks-btn ks-btn--primary" href={docPath(successor.uri)} data-testid="supersession-jump">
                  Open current version
                </StudioLink>
              ) : null}
            </div>
          ) : null}
          {validityEnded ? (
            <div className="ks-banner" role="status" data-testid="validity-banner" data-ds-surface="app">
              <strong>Validity ended.</strong>
              <span>This page was valid until {doc.valid_until?.slice(0, 10)}. Check it before you rely on it.</span>
            </div>
          ) : null}
          {predecessor ? (
            <p className="ks-muted ks-supersedes" data-ds-surface="app">
              Supersedes <StudioLink href={docPath(predecessor.uri)}>{predecessor.document.title}</StudioLink>
            </p>
          ) : null}
        </header>

        <dl className="ks-props" data-ds-surface="app" data-testid="meta-chips" aria-label="Document properties">
          <div>
            <dt>Status</dt>
            <dd>
              <LifecycleChip lifecycle={doc.lifecycle} />
            </dd>
          </div>
          <div>
            <dt>Authority</dt>
            <dd>{doc.authority}</dd>
          </div>
          <div>
            <dt>Valid window</dt>
            <dd>{validWindow(doc.valid_from, doc.valid_until)}</dd>
          </div>
          <div>
            <dt>Clearance</dt>
            <dd>{doc.clearance === 'general' ? 'General' : <LockChip clearance={doc.clearance} />}</dd>
          </div>
          <div>
            <dt>Scope</dt>
            <dd>{doc.scope}</dd>
          </div>
          <div>
            <dt>Freshness</dt>
            <dd>
              {fresh.text}
              {fresh.note ? <span className="ks-props__note"> · {fresh.note}</span> : null}
            </dd>
          </div>
          <div>
            <dt>Pod</dt>
            <dd>{podTitle}</dd>
          </div>
          <div>
            <dt>Type</dt>
            <dd>{doc.type}</dd>
          </div>
          <div>
            <dt>Lane</dt>
            <dd>{doc.lane}</dd>
          </div>
          <div>
            <dt>Trust</dt>
            <dd data-testid="trust">{edges ? trustLabel(doc, edges.inbound) : '—'}</dd>
          </div>
        </dl>

        {rail}

        <div className="ks-reading__body">
          <DocBody sections={read.data.sections} title={doc.title} tldr={doc.tldr} knownUris={index.knownUris} connected={connected} />
        </div>
      </article>
    </div>
  )
}
