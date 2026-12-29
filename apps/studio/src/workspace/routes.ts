import type { ShellNavGroup } from '@archwayai/ui/helpers'

/** Every Studio screen. `reader`, `bases` and `debug` are older names kept for embedding hosts. */
export type StudioView =
  | { screen: 'home' }
  | { screen: 'library' }
  | { screen: 'doc'; segments: string[] }
  | { screen: 'reader'; segments?: string[] }
  | { screen: 'graph'; focus?: string }
  | { screen: 'proposals' }
  | { screen: 'health' }
  | { screen: 'bases' }
  | { screen: 'retrieval' }
  | { screen: 'debug' }
  | { screen: 'pods' }
  | { screen: 'setup' }
  | { screen: 'new' }
  | { screen: 'edit'; segments: string[] }

export type CanonicalView = Exclude<StudioView, { screen: 'reader' } | { screen: 'bases' } | { screen: 'debug' }>
export type StudioScreen = CanonicalView['screen']

/** Resolves the aliases: reader → home or doc, bases → health, debug → retrieval. */
export function canonicalView(view: StudioView): CanonicalView {
  switch (view.screen) {
    case 'reader':
      return view.segments && view.segments.length > 0 ? { screen: 'doc', segments: view.segments } : { screen: 'home' }
    case 'bases':
      return { screen: 'health' }
    case 'debug':
      return { screen: 'retrieval' }
    default:
      return view
  }
}

const encodeSegments = (segments: readonly string[]) => segments.map((s) => encodeURIComponent(s)).join('/')

const decode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** The path (and query, for a graph focus) that shows `view`. */
export function studioPath(view: StudioView): string {
  const v = canonicalView(view)
  switch (v.screen) {
    case 'home':
      return '/'
    case 'doc':
      return `/doc/${encodeSegments(v.segments)}`
    case 'edit':
      return `/edit/${encodeSegments(v.segments)}`
    case 'graph':
      return v.focus ? `/graph?focus=${encodeURIComponent(v.focus)}` : '/graph'
    case 'setup':
      return '/pods/setup'
    default:
      return `/${v.screen}`
  }
}

const SIMPLE: Record<string, CanonicalView> = {
  library: { screen: 'library' },
  proposals: { screen: 'proposals' },
  health: { screen: 'health' },
  bases: { screen: 'health' },
  retrieval: { screen: 'retrieval' },
  debug: { screen: 'retrieval' },
  pods: { screen: 'pods' },
  new: { screen: 'new' },
}

/** The inverse of studioPath. Unknown paths open Home. Takes a path relative to the Studio mount. */
export function parseStudioPath(pathname: string, search?: URLSearchParams | string): CanonicalView {
  const params = typeof search === 'string' ? new URLSearchParams(search) : (search ?? new URLSearchParams())
  const [head = '', ...rest] = pathname.split(/[?#]/)[0]?.split('/').filter(Boolean) ?? []
  const segments = rest.map(decode)
  if (head === 'doc' && segments.length > 0) return { screen: 'doc', segments }
  if (head === 'edit' && segments.length > 0) return { screen: 'edit', segments }
  if (head === 'pods' && segments[0] === 'setup' && segments.length === 1) return { screen: 'setup' }
  if (head === 'graph') {
    const focus = params.get('focus')
    return focus ? { screen: 'graph', focus } : { screen: 'graph' }
  }
  return SIMPLE[head] ?? { screen: 'home' }
}

export type KnowledgeNavGroup = ShellNavGroup
export type NavId = 'home' | 'library' | 'graph' | 'proposals' | 'health' | 'retrieval' | 'pods'

/**
 * The navigation model, shaped as @archwayai/ui/shell nav groups so a host shell can render it.
 * Unknown counts are left off rather than shown as 0.
 */
export function knowledgeNav(state: { openProposals: number | null; docCount: number | null }): KnowledgeNavGroup[] {
  return [
    {
      group: 'Knowledge',
      items: [
        { id: 'home', label: 'Home', href: '/', icon: 'home' },
        { id: 'library', label: 'Library', href: '/library', icon: 'library', ...(state.docCount !== null ? { badge: state.docCount } : {}) },
        { id: 'proposals', label: 'Proposals', href: '/proposals', icon: 'proposals', ...(state.openProposals !== null ? { badge: state.openProposals } : {}) },
      ],
    },
    {
      group: 'Check',
      items: [
        { id: 'health', label: 'Health', href: '/health', icon: 'health' },
        { id: 'graph', label: 'Map', href: '/graph', icon: 'graph' },
        { id: 'retrieval', label: 'Search tests', href: '/retrieval', icon: 'retrieval' },
      ],
    },
    {
      group: 'Knowledge settings',
      items: [
        { id: 'pods', label: 'Collections', href: '/pods', icon: 'pods' },
        { id: 'setup', label: 'Connect agents', href: '/pods?connect=1' },
      ],
    },
  ]
}

/** Which nav item a view belongs to. Docs, edits and new documents live under Library. */
export function activeNavId(view: StudioView): NavId {
  const v = canonicalView(view)
  switch (v.screen) {
    case 'doc':
    case 'edit':
    case 'new':
      return 'library'
    case 'setup':
      return 'pods'
    default:
      return v.screen
  }
}

export const SCREEN_TITLE: Record<StudioScreen, string> = {
  home: 'Home',
  library: 'Library',
  doc: 'Document',
  graph: 'Map',
  proposals: 'Proposals',
  health: 'Health',
  retrieval: 'Search tests',
  pods: 'Collections',
  setup: 'Set up Knowledge',
  new: 'New document',
  edit: 'Edit',
}

/** Screens whose rail shows the Library tree. */
export const showsLibraryTree = (view: StudioView) => {
  const s = canonicalView(view).screen
  return s === 'library' || s === 'doc'
}
