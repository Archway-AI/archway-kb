'use client'

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowRight, FileText, Search, X } from 'lucide-react'
import { copyText } from '../kb/clipboard.ts'
import { useBases, useDocIndex, useKb, useKbActions, useLiveStatus, usePodScope, usePods, useProposals, useStudioLocation, useStudioNavigate } from '../kb/context.tsx'
import { uriFromSegments, uriSegments } from '../kb/paths.ts'
import { podLabels } from '../kb/pods.ts'
import { openCount } from '../kb/proposal-pages.ts'
import { parseQuery, rankDocs, removeToken } from '../kb/search-rank.ts'
import { nextThemePreference, THEME_LABEL } from '../kb/theme.ts'
import { parseStudioPath } from '../workspace/routes.ts'
import { useTheme } from '../workspace/StudioRoot.tsx'

interface Item {
  id: string
  group: 'Documents' | 'Sections' | 'Actions'
  label: ReactNode
  hint?: ReactNode
  run: () => void
  kind: 'doc' | 'section' | 'action'
}

const SECTION_DEBOUNCE_MS = 150
const FOCUSABLE = 'input, button, [href], [tabindex]:not([tabindex="-1"])'

/** The global ⌘K palette: local document ranking, server sections, and actions. */
export function KbCommandPalette() {
  const { ui, setUi } = useKb()
  if (!ui.palette) return null
  return <Palette onClose={() => setUi({ palette: false })} />
}

function Palette({ onClose }: { onClose: () => void }) {
  const { client, showToast } = useKb()
  const navigate = useStudioNavigate()
  const { pathname, search } = useStudioLocation()
  const index = useDocIndex()
  const bases = useBases()
  const pods = usePods()
  const proposals = useProposals()
  const live = useLiveStatus()
  const actions = useKbActions()
  const theme = useTheme()
  const { podScope, setPodScope } = usePodScope()
  const [raw, setRaw] = useState('')
  const [active, setActive] = useState(0)
  const [sections, setSections] = useState<{ query: string; hits: Awaited<ReturnType<typeof client.search>>['hits'] } | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const restore = useRef<Element | null>(null)
  const listId = useId()

  useEffect(() => {
    restore.current = document.activeElement
    input.current?.focus()
    return () => {
      const el = restore.current
      if (el instanceof HTMLElement && el.isConnected) el.focus()
    }
  }, [])

  const parsed = useMemo(() => parseQuery(raw), [raw])
  const text = parsed.text.trim()
  const scope = parsed.pods.length > 0 ? null : podScope

  useEffect(() => {
    if (text.length < 2) return
    let live = true
    const abort = new AbortController()
    const t = setTimeout(() => {
      const intent = parsed.lane ?? 'both'
      client
        .search(
          { query: text, intent, limit: 8, ...(parsed.pods.length ? { pods: parsed.pods } : scope ? { pods: [scope] } : {}), ...(parsed.types.length ? { types: parsed.types } : {}) },
          { signal: abort.signal },
        )
        .then(
          (r) => live && setSections({ query: raw, hits: r.hits }),
          () => live && setSections({ query: raw, hits: [] }),
        )
    }, SECTION_DEBOUNCE_MS)
    return () => {
      live = false
      clearTimeout(t)
      abort.abort()
    }
  }, [client, raw, text, parsed, scope])

  const view = parseStudioPath(pathname, search)
  const docUri = view.screen === 'doc' ? uriFromSegments(view.segments) : null
  const docRow = docUri && index.status === 'ready' ? index.data.byUri.get(docUri) : undefined
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : new Map<string, string>()
  const open = openCount(proposals.data)
  const go = (path: string) => () => {
    onClose()
    navigate(path)
  }

  const items: Item[] = []
  if (index.status === 'ready') {
    for (const r of rankDocs(index.data.rows, parsed, { podScope: scope })) {
      items.push({
        id: `doc:${r.row.uri}`,
        group: 'Documents',
        kind: 'doc',
        label: r.row.document.title,
        hint: r.via ? <span className="ks-dim">“{r.via}”</span> : <span className="ks-mono ks-dim">{uriSegments(r.row.uri).slice(0, 2).join(' / ')}</span>,
        run: go(`/doc/${uriSegments(r.row.uri).join('/')}`),
      })
    }
  }
  if (text.length >= 2 && sections && sections.query === raw) {
    for (const h of sections.hits) {
      items.push({
        id: `sec:${h.chunk_id}`,
        group: 'Sections',
        kind: 'section',
        label: h.breadcrumb || h.title,
        hint: <span className="ks-dim ks-palette__snippet">{h.snippet}</span>,
        run: go(`/doc/${uriSegments(h.uri).join('/')}#${h.anchor}`),
      })
    }
  }
  const actionList: (Item | null)[] = [
    { id: 'act:new', group: 'Actions', kind: 'action', label: 'New document', run: go('/new') },
    docRow ? { id: 'act:graph', group: 'Actions', kind: 'action', label: 'Open in Graph', run: go(`/graph?focus=${encodeURIComponent(docRow.uri)}`) } : null,
    docRow
      ? {
          id: 'act:copy',
          group: 'Actions',
          kind: 'action',
          label: 'Copy pod:// URI',
          hint: <span className="ks-mono ks-dim">{docRow.uri}</span>,
          run: () => {
            onClose()
            void copyText(docRow.uri).then((ok) => showToast(ok ? 'Copied the pod:// URI.' : "Couldn't reach the clipboard."))
          },
        }
      : null,
    text ? { id: 'act:debug', group: 'Actions', kind: 'action', label: `Debug “${text}” in Retrieval`, run: go(`/retrieval?q=${encodeURIComponent(text)}`) } : null,
    ...(bases.status === 'ready'
      ? bases.data.bases
          .filter((b) => b.slug !== podScope)
          .map((b) => ({ id: `act:pod:${b.slug}`, group: 'Actions' as const, kind: 'action' as const, label: `Switch pod → ${labels.get(b.slug) ?? b.slug}`, run: () => (onClose(), setPodScope(b.slug)) }))
      : []),
    podScope ? { id: 'act:pod:all', group: 'Actions', kind: 'action', label: 'Switch pod → All pods', run: () => (onClose(), setPodScope(null)) } : null,
    pods.status === 'ready' && pods.data.can_manage && live.status !== 'indexing'
      ? {
          id: 'act:reindex',
          group: 'Actions',
          kind: 'action',
          label: 'Re-index',
          run: () => {
            onClose()
            actions.reIndex(false).then(
              () => showToast('Re-index finished.'),
              () => showToast('Re-index failed.'),
            )
          },
        }
      : null,
    theme.controlled ? null : { id: 'act:theme', group: 'Actions', kind: 'action', label: `Toggle theme → ${THEME_LABEL[nextThemePreference(theme.preference)]}`, run: () => (onClose(), theme.setPreference(nextThemePreference(theme.preference))) },
    { id: 'act:proposals', group: 'Actions', kind: 'action', label: open === null ? 'Go to Proposals' : `Go to Proposals (${open.toLocaleString()} open)`, run: go('/proposals') },
  ]
  const needle = text.toLowerCase()
  for (const a of actionList) {
    if (!a) continue
    if (needle && a.id !== 'act:debug' && !String(a.label).toLowerCase().includes(needle)) continue
    items.push(a)
  }
  const capped = items.slice(0, 40)
  const current = Math.min(active, Math.max(0, capped.length - 1))

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive(capped.length ? (current + 1) % capped.length : 0)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive(capped.length ? (current - 1 + capped.length) % capped.length : 0)
    } else if (e.key === 'Enter') {
      const item = capped[current]
      if (item && (e.target as HTMLElement).tagName === 'INPUT') {
        e.preventDefault()
        item.run()
      }
    } else if (e.key === 'Tab') {
      const nodes = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])]
      if (nodes.length === 0) return
      const first = nodes[0] as HTMLElement
      const last = nodes[nodes.length - 1] as HTMLElement
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  const groups = (['Documents', 'Sections', 'Actions'] as const).map((g) => ({ g, rows: capped.map((item, i) => ({ item, i })).filter((x) => x.item.group === g) }))
  const optionId = (i: number) => `${listId}-opt-${i}`

  return (
    <div className="ks-overlay ks-palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} className="ks-palette" role="dialog" aria-modal="true" aria-label="Search knowledge" data-testid="command-palette" onKeyDown={onKey}>
        <div className="ks-palette__field">
          <Search aria-hidden="true" size={16} className="ks-dim" />
          <input
            ref={input}
            className="ks-palette__input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={capped.length ? optionId(current) : undefined}
            aria-label="Search knowledge"
            placeholder="Search documents, sections and actions…  pod:  type:  lane:"
            value={raw}
            onChange={(e) => {
              setRaw(e.target.value)
              setActive(0)
            }}
            data-testid="palette-input"
          />
        </div>
        {parsed.pills.length > 0 ? (
          <div className="ks-palette__pills" aria-label="Filters">
            {parsed.pills.map((p) => (
              <span key={p.token} className="ks-pill" data-testid="palette-pill" data-kind={p.kind}>
                <span className="ks-dim">{p.kind}</span> <span className="ks-mono">{p.value}</span>
                <button type="button" aria-label={`Remove ${p.kind} filter ${p.value}`} onClick={() => setRaw(removeToken(raw, p.token))}>
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="ks-palette__results" id={listId} role="listbox" aria-label="Results">
          {capped.length === 0 ? <p className="ks-dim ks-palette__empty">{index.status === 'loading' ? 'Loading the index…' : 'Type to search.'}</p> : null}
          {groups.map(({ g, rows }) =>
            rows.length === 0 ? null : (
              <div key={g} role="group" aria-label={g} className="ks-palette__group">
                <div className="ks-palette__group-title" aria-hidden="true">
                  {g}
                  {g === 'Sections' ? <span className="ks-dim"> · server</span> : null}
                </div>
                {rows.map(({ item, i }) => (
                  <div
                    key={item.id}
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === current}
                    className="ks-palette__item"
                    data-kind={item.kind}
                    data-testid="palette-item"
                    onMouseMove={() => i !== current && setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={item.run}
                  >
                    {item.kind === 'action' ? <ArrowRight aria-hidden="true" size={14} className="ks-dim" /> : <FileText aria-hidden="true" size={14} className="ks-dim" />}
                    <span className="ks-palette__label">{item.label}</span>
                    {item.hint ? <span className="ks-palette__hint">{item.hint}</span> : null}
                  </div>
                ))}
              </div>
            ),
          )}
        </div>
        <div className="ks-palette__foot ks-dim" aria-hidden="true">
          ↑↓ Navigate · ↵ Open · Esc Close
        </div>
      </div>
    </div>
  )
}
