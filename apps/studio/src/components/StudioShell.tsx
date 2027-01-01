'use client'

import { KbHttpError } from '../kb/client.ts'
import { BookOpen, Search } from 'lucide-react'
import { Demo } from './Demo.tsx'
import { useContext, useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { AppFrame, type FrameIconName } from '@archwayai/ui/frame'
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, type SelectFieldProps, Dialog, DialogContent, DialogTitle } from '@archwayai/ui/ui'
import { StudioLink, useBases, useDocIndex, useKb, useLiveStatus, usePodScope, useProposals, useStudioLocation, useStudioNavigate } from '../kb/context.tsx'
import { uriFromSegments } from '../kb/paths.ts'
import { podLabel, podLabels } from '../kb/pods.ts'
import { openCount } from '../kb/proposal-pages.ts'
import { SCREEN_TITLE, activeNavId, knowledgeNav, parseStudioPath, type CanonicalView } from '../workspace/routes.ts'
import { useTheme } from '../workspace/StudioRoot.tsx'
import { KnowledgeAgentPanel } from './AgentPanel.tsx'
import { useKnowledgeSearch } from './CommandPalette.tsx'
import { LibraryTree } from './LibraryTree.tsx'

const icons: Record<string, FrameIconName> = {
  home: 'home',
  library: 'book',
  proposals: 'pencil',
  health: 'check',
  graph: 'flow',
  retrieval: 'search',
  pods: 'book',
  setup: 'chain',
}

function useCurrentView(): CanonicalView {
  const { pathname, search } = useStudioLocation()
  return parseStudioPath(pathname, search)
}

const currentDocUri = (view: CanonicalView) => (view.screen === 'doc' || view.screen === 'edit' ? uriFromSegments(view.segments) : null)

/** Folders for the current scope, wired to the shared index. */
function ScopedTree({ onNavigate }: { onNavigate?: () => void }) {
  const index = useDocIndex()
  const bases = useBases()
  const { podScope } = usePodScope()
  const view = useCurrentView()
  const { ui } = useKb()
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : null
  if (index.status !== 'ready') return <p className="ks-dim ks-tree__empty">{index.status === 'error' ? 'Index unavailable' : 'Loading…'}</p>
  const scope = podScope && index.data.rows.some((r) => r.uri.startsWith(`pod://${podScope}/`)) ? podScope : null
  return (
    <LibraryTree
      rows={index.data.rows}
      activeUri={currentDocUri(view) ?? (view.screen === 'library' ? ui.treeDocument : null)}
      podScope={scope}
      podLabel={labels ? (s) => labels.get(s) ?? s : undefined}
      onNavigate={onNavigate}
    />
  )
}

const LIVE_TEXT = { live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

export function StatusPill() {
  const { status, retry } = useLiveStatus()
  const view = useCurrentView()
  return (
    <span className="ks-status-pill" data-status={status} data-testid="live-status" role="status" aria-live="polite">
      {status === 'connecting' ? (
        <span aria-label="Connecting">…</span>
      ) : (
        <>
          {status !== 'offline' && <span className="ks-status-pill__dot" aria-hidden="true" />}
          {status === 'offline' ? view.screen === 'library' ? <span><strong>Live updates are offline</strong> <span className="ks-muted">The document list is still available.</span></span> : 'Live updates are offline. This page may be out of date.' : LIVE_TEXT[status]}
        </>
      )}
      {status === 'offline' ? (
        <button type="button" className="ks-btn" onClick={retry}>
          Try again
        </button>
      ) : null}
    </span>
  )
}

type CollectionTrigger = { triggerRef?: RefObject<HTMLButtonElement | null> }

export function ToolbarSelect({ options, value, onValueChange, className, placeholder, triggerRef, ...props }: SelectFieldProps & CollectionTrigger) {
  return (
    <div className={className ?? 'inline-flex'}>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger {...props} ref={triggerRef}><SelectValue placeholder={placeholder} /></SelectTrigger>
        <SelectContent>
          {options.map(option => (
            <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

export function ScopeSwitcher({ triggerRef }: CollectionTrigger) {
  const fallback = useRef<HTMLButtonElement>(null)
  const trigger = triggerRef ?? fallback
  const bases = useBases()
  const { podScope, setPodScope } = usePodScope()
  const options = bases.status === 'ready' ? bases.data.bases : []
  const unresolved = podScope && !options.some((b) => b.slug === podScope)
  const placeholder = bases.status === 'loading' ? 'Loading collection…' : 'Collection name unavailable'
  return (
    <>
      <ToolbarSelect
        triggerRef={trigger}
        aria-label={unresolved ? placeholder : 'Collection'}
        placeholder={placeholder}
        value={unresolved ? '' : podScope ?? '*'}
        onValueChange={(v) => setPodScope(v === '*' ? null : v)}
        options={[{ value: '*', label: 'All collections' }, ...options.map((b) => ({ value: b.slug, label: podLabel(b) }))]}
      />
      {bases.status === 'error' && <Button aria-label="Try again to load collection names" onClick={() => {
        trigger.current?.focus()
        bases.reload()
      }}>Try again</Button>}
    </>
  )
}

export function Browse({ embedded = false }: { embedded?: boolean } = {}) {
  const { ui, setUi } = useKb()
  return (
    <Button variant="secondary" onClick={() => setUi({ tree: !ui.tree })} aria-expanded={ui.tree} data-testid={embedded ? 'browse-header' : 'browse-button'}>
      {embedded ? <><BookOpen size={14} aria-hidden /> Browse</> : 'Folders'}
    </Button>
  )
}

const SHORTCUTS: [string, string][] = [
  ['⌘K', 'Search Knowledge'],
  ['/', 'Search this page or Knowledge'],
  ['g h', 'Home'],
  ['g l', 'Library'],
  ['g g', 'Map'],
  ['g p', 'Proposals'],
  ['g x', 'Health'],
  ['g r', 'Search tests'],
  ['n', 'New document'],
  ['[', 'Folders'],
  ['j / k', 'Next or previous proposal'],
  ['a', 'Focus Approve change'],
  ['d then 1 to 5', 'Choose a decline reason'],
  ['e / o', 'Edit or open the proposed target'],
  ['?', 'This list'],
]

// Keyboard shortcuts and page actions open these dialogs without a DialogTrigger.
function useDialogFocus(fromAccount = false) {
  const opener = useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus() {
      opener.current = fromAccount
        ? document.querySelector<HTMLButtonElement>('button.aui-frame__person[aria-expanded="true"]') ?? document.querySelector<HTMLButtonElement>('button.aui-frame__person')
        : document.activeElement instanceof HTMLElement ? document.activeElement : null
    },
    onCloseAutoFocus(event: Event) {
      if (!opener.current?.isConnected) return
      event.preventDefault()
      opener.current.focus()
    },
  }
}

function ShortcutsDialog() {
  const { ui, setUi } = useKb()
  const focus = useDialogFocus(ui.shortcuts === 'account')
  return (
    <Dialog open={!!ui.shortcuts} onOpenChange={shortcuts => setUi({ shortcuts })}>
      <DialogContent {...focus} className="ks-shortcuts" aria-describedby={undefined}>
        <DialogTitle>Keyboard shortcuts</DialogTitle>
        <dl className="ks-shortcuts__list">
          {SHORTCUTS.map(([key, action]) => (
            <div key={key}>
              <dt>{action}</dt>
              <dd>{(key === 'd then 1 to 5' ? ['d', '1 to 5'] : key.split(' ').filter(part => key === '/' || part !== '/')).map((part, i) =>
                <kbd className="ks-kbd" key={i}>{part.length === 1 ? part.toUpperCase() : part}</kbd>
              )}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], .cm-editor'
const GO: Record<string, string> = { h: '/', l: '/library', g: '/graph', p: '/proposals', x: '/health', r: '/retrieval' }

/** Global keys. Off while typing in a field or the editor, and while a modal is open. */
function useGlobalShortcuts(enabled: boolean) {
  const { ui, setUi } = useKb()
  const navigate = useStudioNavigate()
  const latest = useRef({ ui, setUi, navigate })
  useEffect(() => {
    latest.current = { ui, setUi, navigate }
  })
  useEffect(() => {
    if (!enabled) return
    let pendingG = 0
    const onKey = (e: KeyboardEvent) => {
      const { ui: u, setUi: set, navigate: go } = latest.current
      const target = e.target as Element | null
      if (target?.closest?.(EDITABLE)) return
      if (document.querySelector('[role="dialog"]')) return
      if (e.metaKey || e.ctrlKey || e.altKey || u.shortcuts) return
      if (pendingG && Date.now() - pendingG < 1500) {
        pendingG = 0
        const path = GO[e.key]
        if (path) {
          e.preventDefault()
          go(path)
        }
        return
      }
      pendingG = 0
      if (e.key === 'g') pendingG = Date.now()
      else if (e.key === '/') {
        e.preventDefault()
        const input = document.querySelector<HTMLElement>('input[type="search"]')
        if (input) input.focus()
        else document.querySelector<HTMLElement>('button[aria-label^="Search Knowledge"]')?.click()
      } else if (e.key === 'n') {
        e.preventDefault()
        go('/new')
      } else if (e.key === '[' && document.querySelector('[data-testid=browse-button]')) {
        e.preventDefault()
        set({ tree: !u.tree })
      } else if (e.key === '?') {
        e.preventDefault()
        set({ shortcuts: true })
      } else if (e.key === 'Escape' && u.tree) set({ tree: false })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled])
}

function TreeDrawer() {
  const focus = useDialogFocus()
  const { ui, setUi } = useKb()
  return (
    <Dialog open={ui.tree} onOpenChange={tree => setUi({ tree })}>
      <DialogContent {...focus} className="ks-tree-drawer" aria-describedby={undefined}>
        <DialogTitle>Folders</DialogTitle>
        <ScopeSwitcher />
        <ScopedTree onNavigate={() => setUi({ tree: false })} />
      </DialogContent>
    </Dialog>
  )
}

/**
 * Overlays every Studio surface shares: ⌘K, the Agent drawer, shortcuts, the tree drawer.
 * `shortcuts` turns the window-wide keys on; an embedding host usually owns those keys itself.
 */
export function StudioOverlays({ agent = true, shortcuts = true }: { agent?: boolean; shortcuts?: boolean }) {
  useGlobalShortcuts(shortcuts)
  return (
    <>
      {agent ? <KnowledgeAgentPanel /> : null}
      <ShortcutsDialog />
      <TreeDrawer />
    </>
  )
}

export function StudioShell({ children, embedded = false, agent = true }: { children: ReactNode; embedded?: boolean; agent?: boolean }) {
  const view = useCurrentView()
  const theme = useTheme()
  const demo = useContext(Demo)
  const { ui, setUi, shortcuts } = useKb()
  const index = useDocIndex()
  const proposals = useProposals()
  const { search, panel } = useKnowledgeSearch()
  const groups = knowledgeNav({ openProposals: openCount(proposals.data), docCount: index.data?.rows.length ?? null })
  const location = useStudioLocation()
  const settings = view.screen === 'pods' || view.screen === 'setup'
  const live = useLiveStatus()
  const accessError = index.status === 'error' && index.error instanceof KbHttpError ? index.error : null
  const denied = accessError?.status === 403 || accessError?.status === 401
  const libraryDenied = view.screen === 'library' && denied
  const workspaceDenied = libraryDenied && accessError.status === 403 && !/key/i.test(accessError.message)
  const newDoc = view.screen === 'home' || (view.screen === 'library' && (
    libraryDenied ? !workspaceDenied : index.data?.rows.length !== 0 && index.status !== 'error'
  ))
  return (
    <>
      {panel}
      <AppFrame
        appSlug="knowledge"
        appName="Knowledge"
        appHome="/"
        console="none"
        organizationName="Local workspace"
        mode={theme.resolved}
        LinkComponent={StudioLink}
        nav={embedded || workspaceDenied ? { kind: 'menu', groups: [] } : {
          kind: 'menu',
          currentId: view.screen === 'pods' && location.search.has('connect') ? 'setup' : activeNavId(view),
          ...(settings ? { back: { label: 'Knowledge', href: '/' } } : { settings: { id: 'settings', href: '/pods', label: 'Knowledge settings' } }),
          groups: groups
            .filter((g) => (g.group === 'Knowledge settings') === settings)
            .map((g, i) => ({
              ...(i ? { label: g.group } : {}),
              items: g.items.map((item) => {
                const status = item.id === 'library' ? index.status : item.id === 'proposals' ? proposals.status : null
                const unavailable = status && (libraryDenied || status === 'error')
                const partial = item.id === 'proposals' && !!proposals.data?.nextCursor
                return {
                  id: item.id,
                  href: item.href,
                  label: unavailable ? item.label + ' —' : item.label,
                  showZero: !partial,
                  countAtLeast: partial,
                  countLoading: !libraryDenied && status === 'loading',
                  ...(icons[item.id] ? { icon: icons[item.id]! } : {}),
                  ...(!unavailable && status === 'ready' && typeof item.badge === 'number' ? { count: item.badge } : {}),
                }
              }),
            })),
        }}
        title={SCREEN_TITLE[view.screen]}
        titleBadge={demo ? <span className="ks-sample">Sample data</span> : null}
        search={search}
        account={{
          name: 'Local workspace',
          theme: { value: theme.preference === 'system' ? 'auto' : theme.preference, onChange: (v) => theme.setPreference(v === 'auto' ? 'system' : v) },
          items: [{ label: 'Keyboard shortcuts', ...(shortcuts && { shortcut: '?' }), onSelect: () => setUi({ shortcuts: 'account' }) }],
        }}
        assistant={agent ? { name: 'Assistant', open: ui.agent, onOpenChange: (agent) => setUi({ agent }), content: <KnowledgeAgentPanel inline /> } : undefined}
        actions={{
          ...(newDoc && !(embedded && view.screen === 'library') && !denied && !(view.screen === 'home' && index.data?.rows.length === 0)
            ? { primary: { label: 'New document', href: '/new' } } : {}),
          content: (
            <>
              {view.screen === 'home' && <div className="ks-scope"><ScopeSwitcher /></div>}
              {view.screen === 'home' && <button type="button" className="ks-btn ks-home-search" onClick={search.onOpen}><Search size={14} aria-hidden />Search Knowledge</button>}
              {newDoc && denied && <Button disabled>New document</Button>}
              {view.screen === 'home' && !denied && index.data?.rows.length === 0 &&
                <StudioLink className="ks-btn" href="/new">New document</StudioLink>}
              {embedded && view.screen === 'library' && <>
                {newDoc && !denied && <StudioLink href="/new" className="ks-btn ks-btn--primary">New document</StudioLink>}
                <Browse embedded />
              </>}
            </>
          ),
        }}
      >
        {live.status === 'live' ? (
          <span className="ks-visually-hidden" data-testid="live-status" data-status="live">
            Live
          </span>
        ) : (
          <div className={view.screen === 'retrieval' && live.status === 'connecting' ? 'ks-visually-hidden' : 'ks-live-notice'}>
            <StatusPill />
          </div>
        )}
        {!settings && !['library', 'health', 'doc', 'reader', 'edit', 'home', 'graph', 'proposals', 'retrieval', 'new'].includes(view.screen) && (
          <div className="ks-scope">
            <ScopeSwitcher />
          </div>
        )}
        {children}
      </AppFrame>
      <StudioOverlays agent={false} shortcuts={shortcuts} />
    </>
  )
}
