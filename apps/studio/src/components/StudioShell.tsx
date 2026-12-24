'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Boxes, Bot, Ellipsis, FolderTree, HeartPulse, House, Inbox, Library, Menu, Monitor, Moon, Network, Plus, ScanSearch, Search, Sun, X } from 'lucide-react'
import { ArchwayMark } from '@archwayai/ui/brand'
import { StudioLink, useBases, useDocIndex, useKb, useLiveStatus, usePodScope, useProposals, useStudioLocation, useStudioNavigate } from '../kb/context.tsx'
import { uriFromSegments } from '../kb/paths.ts'
import { podLabel, podLabels } from '../kb/pods.ts'
import { openCount } from '../kb/proposal-pages.ts'
import { nextThemePreference, THEME_LABEL } from '../kb/theme.ts'
import { SCREEN_TITLE, activeNavId, canonicalView, knowledgeNav, parseStudioPath, showsLibraryTree, type CanonicalView } from '../workspace/routes.ts'
import { useTheme } from '../workspace/StudioRoot.tsx'
import { KnowledgeAgentPanel } from './AgentPanel.tsx'
import { KbCommandPalette } from './CommandPalette.tsx'
import { LibraryTree } from './LibraryTree.tsx'

const NAV_ICON: Record<string, ReactNode> = {
  home: <House size={16} aria-hidden="true" />,
  library: <Library size={16} aria-hidden="true" />,
  graph: <Network size={16} aria-hidden="true" />,
  proposals: <Inbox size={16} aria-hidden="true" />,
  health: <HeartPulse size={16} aria-hidden="true" />,
  retrieval: <ScanSearch size={16} aria-hidden="true" />,
  pods: <Boxes size={16} aria-hidden="true" />,
}

function useCurrentView(): CanonicalView {
  const { pathname, search } = useStudioLocation()
  return parseStudioPath(pathname, search)
}

const currentDocUri = (view: CanonicalView) => (view.screen === 'doc' ? uriFromSegments(view.segments) : null)

/** Library tree for the current scope, wired to the shared index. */
function ScopedTree({ onNavigate }: { onNavigate?: () => void }) {
  const index = useDocIndex()
  const bases = useBases()
  const { podScope } = usePodScope()
  const view = useCurrentView()
  const labels = bases.status === 'ready' ? podLabels(bases.data.bases) : null
  if (index.status !== 'ready') return <p className="ks-dim ks-tree__empty">{index.status === 'error' ? 'Index unavailable' : 'Loading…'}</p>
  const scope = podScope && index.data.rows.some((r) => r.uri.startsWith(`pod://${podScope}/`)) ? podScope : null
  return <LibraryTree rows={index.data.rows} activeUri={currentDocUri(view)} podScope={scope} podLabel={labels ? (s) => labels.get(s) ?? s : undefined} onNavigate={onNavigate} />
}

function Rail({ onNavigate }: { onNavigate?: () => void }) {
  const view = useCurrentView()
  const index = useDocIndex()
  const bases = useBases()
  const proposals = useProposals()
  const groups = knowledgeNav({ openProposals: openCount(proposals.data), docCount: index.status === 'ready' ? index.data.rows.length : null })
  const activeId = activeNavId(view)
  const podCount = bases.status === 'ready' ? bases.data.bases.length : null
  const [main, ...rest] = groups
  const settings = rest.pop()
  const item = (it: (typeof groups)[number]['items'][number]) => (
    <li key={it.id}>
      <StudioLink href={it.href} className="ks-rail__link" aria-current={activeId === it.id ? 'page' : undefined} data-nav={it.id} title={it.label} onClick={onNavigate}>
        <span className="ks-rail__icon">{NAV_ICON[it.icon ?? it.id]}</span>
        <span className="ks-rail__label">{it.label}</span>
        {it.badge !== undefined ? (
          <span className={it.id === 'proposals' ? 'ks-rail__badge' : 'ks-rail__count'} data-testid={`nav-badge-${it.id}`} data-count={it.badge}>
            {Number(it.badge).toLocaleString()}
          </span>
        ) : null}
      </StudioLink>
    </li>
  )
  return (
    <>
      <StudioLink href="/" className="ks-rail__brand" aria-label="Archway Knowledge home" onClick={onNavigate}>
        <ArchwayMark aria-hidden="true" className="ks-rail__mark" />
        <span className="ks-rail__brand-text">
          <span className="ks-rail__product">Knowledge</span>
          <span className="ks-rail__hub">{podCount === null ? '—' : `${podCount.toLocaleString()} pod${podCount === 1 ? '' : 's'}`}</span>
        </span>
      </StudioLink>
      <nav className="ks-rail__nav" aria-label="Knowledge">
        <ul className="ks-rail__list">{main?.items.map(item)}</ul>
        {rest.map((g) => (
          <div key={g.group} className="ks-rail__section">
            <p className="ks-rail__heading">{g.group}</p>
            <ul className="ks-rail__list">{g.items.map(item)}</ul>
          </div>
        ))}
      </nav>
      {showsLibraryTree(view) ? (
        <div className="ks-rail__tree" aria-label="Library tree">
          <ScopedTree onNavigate={onNavigate} />
        </div>
      ) : (
        <div className="ks-rail__spacer" />
      )}
      {settings ? <ul className="ks-rail__list ks-rail__foot">{settings.items.map(item)}</ul> : null}
    </>
  )
}

const LIVE_TEXT = { live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

export function StatusPill() {
  const { status, retry } = useLiveStatus()
  return (
    <span className="ks-status-pill" data-status={status} data-testid="live-status" role="status" aria-live="polite">
      {status === 'connecting' ? (
        <span aria-label="Connecting">—</span>
      ) : (
        <>
          <span className="ks-status-pill__dot" aria-hidden="true" />
          {LIVE_TEXT[status]}
        </>
      )}
      {status === 'offline' ? (
        <button type="button" className="ks-status-pill__retry" onClick={retry}>
          Retry
        </button>
      ) : null}
    </span>
  )
}

export function ScopeSwitcher() {
  const bases = useBases()
  const { podScope, setPodScope } = usePodScope()
  const options = bases.status === 'ready' ? bases.data.bases : []
  const known = podScope && options.some((b) => b.slug === podScope) ? podScope : ''
  return (
    <label className="ks-scope" data-testid="pod-scope">
      <span className="ks-scope__prefix">Pod</span>
      <select className="ks-scope__select" aria-label="Pod scope" value={known} onChange={(e) => setPodScope(e.target.value || null)}>
        <option value="">All pods</option>
        {options.map((b) => (
          <option key={b.slug} value={b.slug}>
            {podLabel(b)}
          </option>
        ))}
      </select>
    </label>
  )
}

const THEME_ICON = { light: <Sun size={16} aria-hidden="true" />, dark: <Moon size={16} aria-hidden="true" />, system: <Monitor size={16} aria-hidden="true" /> }

function ThemeButton({ withText = false }: { withText?: boolean }) {
  const theme = useTheme()
  if (theme.controlled) return null
  const next = nextThemePreference(theme.preference)
  return (
    <button type="button" className={withText ? 'ks-menu__item' : 'ks-iconbtn'} aria-label={`Theme: ${THEME_LABEL[theme.preference]}. Switch to ${THEME_LABEL[next]}`} onClick={() => theme.setPreference(next)} data-testid="theme-toggle" data-theme={theme.preference}>
      {THEME_ICON[theme.preference]}
      {withText ? <span>Theme: {THEME_LABEL[theme.preference]}</span> : null}
    </button>
  )
}

/** The 56px sticky page header, shared by standalone Studio and `chrome="header"` embeds. */
export function StudioHeader({ onMenu, agentButton = true, browse = false }: { onMenu?: () => void; agentButton?: boolean; browse?: boolean }) {
  const { ui, setUi } = useKb()
  const view = useCurrentView()
  const [more, setMore] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!more) return
    const close = (e: MouseEvent) => !moreRef.current?.contains(e.target as Node) && setMore(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [more])
  const openPalette = () => setUi({ palette: true })
  return (
    <header className="ks-topbar" data-testid="studio-header">
      <div className="ks-topbar__left">
        {onMenu ? (
          <button type="button" className="ks-iconbtn ks-topbar__menu" aria-label="Open navigation" onClick={onMenu} data-testid="menu-button">
            <Menu size={18} aria-hidden="true" />
          </button>
        ) : null}
        {browse ? (
          <button type="button" className="ks-btn ks-topbar__browse" onClick={() => setUi({ tree: !ui.tree })} aria-expanded={ui.tree} data-testid="browse-button">
            <FolderTree size={16} aria-hidden="true" /> Browse <kbd className="ks-kbd">[</kbd>
          </button>
        ) : null}
        <span className="ks-topbar__title">{SCREEN_TITLE[view.screen]}</span>
        <ScopeSwitcher />
        <StatusPill />
      </div>
      <div className="ks-topbar__right">
        <button type="button" className="ks-search-trigger" onClick={openPalette} aria-label="Search knowledge (⌘K)" data-testid="search-trigger">
          <Search size={15} aria-hidden="true" />
          <span className="ks-search-trigger__text">Search knowledge…</span>
          <kbd className="ks-kbd">⌘K</kbd>
        </button>
        <StudioLink href="/new" className="ks-btn ks-btn--primary ks-topbar__wide" data-testid="new-document">
          <Plus size={15} aria-hidden="true" /> New document
        </StudioLink>
        <span className="ks-topbar__wide">
          <ThemeButton />
        </span>
        {agentButton ? (
          <button type="button" className="ks-btn ks-btn--agent ks-topbar__wide" aria-pressed={ui.agent} onClick={() => setUi({ agent: !ui.agent })} data-testid="agent-button">
            <Bot size={15} aria-hidden="true" /> Agent
          </button>
        ) : null}
        <div className="ks-topbar__compact ks-menu" ref={moreRef}>
          <button type="button" className="ks-iconbtn" aria-label="More actions" aria-expanded={more} aria-haspopup="menu" onClick={() => setMore((m) => !m)} data-testid="more-button">
            <Ellipsis size={18} aria-hidden="true" />
          </button>
          {more ? (
            <div className="ks-menu__pop" role="menu">
              <StudioLink href="/new" className="ks-menu__item" role="menuitem" onClick={() => setMore(false)}>
                <Plus size={15} aria-hidden="true" /> New document
              </StudioLink>
              <ThemeButton withText />
              {agentButton ? (
                <button type="button" role="menuitem" className="ks-menu__item" onClick={() => (setMore(false), setUi({ agent: true }))}>
                  <Bot size={15} aria-hidden="true" /> Agent
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </header>
  )
}

const SHORTCUTS: [string, string][] = [
  ['⌘K  /', 'Search knowledge'],
  ['g h', 'Home'],
  ['g l', 'Library'],
  ['g g', 'Graph'],
  ['g p', 'Proposals'],
  ['g x', 'Health'],
  ['g r', 'Retrieval'],
  ['n', 'New document'],
  ['[', 'Library tree'],
  ['?', 'This list'],
]

function ShortcutsDialog() {
  const { ui, setUi } = useKb()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!ui.shortcuts) return
    const restore = document.activeElement
    ref.current?.querySelector('button')?.focus()
    return () => {
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus()
    }
  }, [ui.shortcuts])
  if (!ui.shortcuts) return null
  const close = () => setUi({ shortcuts: false })
  return (
    <div className="ks-overlay ks-palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={ref} className="ks-palette ks-shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onKeyDown={(e) => (e.key === 'Escape' || e.key === 'Tab') && (e.preventDefault(), e.key === 'Escape' && close())}>
        <div className="ks-drawer__head">
          <h2 className="ks-drawer__title">Keyboard shortcuts</h2>
          <button type="button" className="ks-iconbtn" aria-label="Close" onClick={close}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <dl className="ks-shortcuts__list">
          {SHORTCUTS.map(([k, v]) => (
            <div key={k}>
              <dt>
                <kbd className="ks-kbd">{k}</kbd>
              </dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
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
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        set({ palette: !u.palette })
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey || u.palette || u.shortcuts) return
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
        set({ palette: true })
      } else if (e.key === 'n') {
        e.preventDefault()
        go('/new')
      } else if (e.key === '[') {
        // At 1280px and up the tree already sits in the rail.
        const inRail = document.querySelector<HTMLElement>('.ks-rail__tree')
        if (inRail && inRail.offsetParent !== null && !u.tree) return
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

/** Moves focus into a drawer when it opens and hands it back to whatever had it when it closes. */
function useDrawerFocus(open: boolean) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!open) return
    const restore = document.activeElement
    ref.current?.querySelector<HTMLElement>('button, a[href], input, select, [tabindex]:not([tabindex="-1"])')?.focus()
    return () => {
      if (restore instanceof HTMLElement && restore.isConnected) restore.focus()
    }
  }, [open])
  return ref
}

function TreeDrawer() {
  const { ui, setUi } = useKb()
  const ref = useDrawerFocus(ui.tree)
  if (!ui.tree) return null
  const close = () => setUi({ tree: false })
  return (
    <>
      <div className="ks-scrim ks-scrim--tree" onClick={close} aria-hidden="true" />
      <aside ref={ref} className="ks-drawer ks-drawer--left ks-tree-drawer" aria-label="Library tree" onKeyDown={(e) => e.key === 'Escape' && close()}>
        <header className="ks-drawer__head">
          <h2 className="ks-drawer__title">Library</h2>
          <button type="button" className="ks-iconbtn" aria-label="Close library tree" onClick={close}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="ks-drawer__body">
          <ScopedTree onNavigate={close} />
        </div>
      </aside>
    </>
  )
}

function Toaster() {
  const { toast } = useKb()
  return (
    <div className="ks-toaster" role="status" aria-live="polite">
      {toast ? (
        <div key={toast.id} className="ks-toast" data-testid="toast">
          {toast.text}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Overlays every Studio surface shares: ⌘K, the Agent drawer, shortcuts, the tree drawer, toasts.
 * `shortcuts` turns the window-wide keys on; an embedding host usually owns those keys itself.
 */
export function StudioOverlays({ agent = true, shortcuts = true }: { agent?: boolean; shortcuts?: boolean }) {
  useGlobalShortcuts(shortcuts)
  return (
    <>
      <KbCommandPalette />
      {agent ? <KnowledgeAgentPanel /> : null}
      <ShortcutsDialog />
      <TreeDrawer />
      <Toaster />
    </>
  )
}

/** Standalone chrome: one rail (with the Library tree on library and doc pages) and the page header. */
export function StudioShell({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false)
  const view = useCurrentView()
  const { pathname } = useStudioLocation()
  const [lastPath, setLastPath] = useState(pathname)
  if (lastPath !== pathname) {
    setLastPath(pathname)
    setNavOpen(false)
  }
  const railRef = useDrawerFocus(navOpen)
  return (
    <div className="ks-shell" data-tree={showsLibraryTree(view) ? 'true' : undefined} data-nav-open={navOpen ? 'true' : undefined}>
      <a className="ks-skip" href="#ks-main">
        Skip to content
      </a>
      <aside ref={railRef} className="ks-rail" aria-label="Studio" onKeyDown={navOpen ? (e) => e.key === 'Escape' && setNavOpen(false) : undefined}>
        {navOpen ? (
          <button type="button" className="ks-iconbtn ks-rail__close" aria-label="Close navigation" onClick={() => setNavOpen(false)}>
            <X size={16} aria-hidden="true" />
          </button>
        ) : null}
        <Rail onNavigate={() => setNavOpen(false)} />
      </aside>
      {navOpen ? <div className="ks-scrim ks-scrim--nav" onClick={() => setNavOpen(false)} aria-hidden="true" /> : null}
      <div className="ks-main">
        <StudioHeader onMenu={() => setNavOpen(true)} />
        <main id="ks-main" className="ks-content" data-screen={canonicalView(view).screen}>
          {children}
        </main>
      </div>
      <StudioOverlays />
    </div>
  )
}
