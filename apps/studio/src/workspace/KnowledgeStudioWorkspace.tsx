'use client'

import { useEffect } from 'react'
import { StudioHeader, StudioOverlays } from '../components/StudioShell.tsx'
import { useKb, usePodScope, type AgentContext } from '../kb/context.tsx'
import type { HostNavigate } from '../kb/navigation.tsx'
import type { ThemeMode } from '../kb/theme.ts'
import { DocScreen } from '../screens/DocView.tsx'
import { EditorScreen } from '../screens/Editor.tsx'
import { GraphScreen } from '../screens/Graph.tsx'
import { HealthScreen } from '../screens/Health.tsx'
import { HomeScreen } from '../screens/Home.tsx'
import { LibraryScreen } from '../screens/Library.tsx'
import { NewDocumentScreen } from '../screens/NewDocument.tsx'
import { PodsScreen } from '../screens/Pods.tsx'
import { PodsSetupScreen } from '../screens/PodsSetup.tsx'
import { ProposalsScreen } from '../screens/Proposals.tsx'
import { RetrievalScreen } from '../screens/Retrieval.tsx'
import { canonicalView, showsLibraryTree, studioPath, type CanonicalView, type StudioView } from './routes.ts'
import { StudioRoot } from './StudioRoot.tsx'

export interface KnowledgeStudioWorkspaceProps {
  view: StudioView
  /** Query string of the current Console URL (filters, tabs, pod scope). */
  search?: string
  /** Origin of an archway.kb.v1 server. '' means same origin. */
  apiBaseUrl?: string
  /** Path Console mounts Studio under, e.g. '/apps/knowledge'. Studio links are built from it. */
  linkBase?: string
  /** Host router. Receives the full href (linkBase included). Without it Studio uses the Next router. */
  navigate?: HostNavigate
  /** 'none': the host owns all chrome. 'header': Studio renders its own 56px header row. */
  chrome?: 'none' | 'header'
  /** Host-controlled light or dark, applied to Studio's own subtree. Default 'light'. Studio never stores a theme. */
  mode?: ThemeMode
  /** Studio's global keys (⌘K, /, g h, n, [, ?) and screen keys (Proposals j k a d e o). Default off, so Console keeps its own shortcuts. */
  shortcuts?: boolean
  /** When set, the host renders the agent surface itself and Studio reports what it is showing. */
  onAgentContext?: (context: AgentContext) => void
}

/** The screen for a canonical view. Shared by the embedded workspace. */
export function StudioScreenFor({ view }: { view: CanonicalView }) {
  switch (view.screen) {
    case 'home':
      return <HomeScreen />
    case 'library':
      return <LibraryScreen />
    case 'doc':
      return <DocScreen segments={view.segments} />
    case 'graph':
      return <GraphScreen focus={view.focus} />
    case 'proposals':
      return <ProposalsScreen />
    case 'health':
      return <HealthScreen />
    case 'retrieval':
      return <RetrievalScreen />
    case 'pods':
      return <PodsScreen />
    case 'setup':
      return <PodsSetupScreen />
    case 'new':
      return <NewDocumentScreen />
    case 'edit':
      return <EditorScreen segments={view.segments} />
  }
}

function AgentContextBridge({ onAgentContext }: { onAgentContext: (context: AgentContext) => void }) {
  const { agent } = useKb()
  const { podScope } = usePodScope()
  const uri = agent.doc?.uri ?? null
  const title = agent.doc?.title ?? null
  useEffect(() => {
    onAgentContext({ uri, title, podScope })
  }, [onAgentContext, uri, title, podScope])
  return null
}

function EmbeddedBrowse() {
  const { ui, setUi } = useKb()
  return (
    <div className="ks-embed__bar">
      <button type="button" className="ks-btn" onClick={() => setUi({ tree: !ui.tree })} aria-expanded={ui.tree} data-testid="browse-button">
        Browse <kbd className="ks-kbd">[</kbd>
      </button>
    </div>
  )
}

/**
 * Studio for Console (archway.console-app.v1, tier 1). No rail and no auth of its own: the host owns
 * navigation (see knowledgeNav) and passes the current view. With chrome 'header' Studio draws its
 * header row; with 'none' only a Browse button for the library tree on library and doc views.
 */
export function KnowledgeStudioWorkspace({ view, search = '', apiBaseUrl = '', linkBase = '', navigate, chrome = 'none', mode = 'light', shortcuts = false, onAgentContext }: KnowledgeStudioWorkspaceProps) {
  const canonical = canonicalView(view)
  const path = studioPath(canonical).split('?')[0] ?? '/'
  const tree = showsLibraryTree(canonical)
  // The theme attributes sit on Studio's own roots, so `mode` themes Studio whatever the host's <html> says.
  return (
    <StudioRoot apiBaseUrl={apiBaseUrl} linkBase={linkBase} mode={mode} location={{ pathname: path, search }} navigate={navigate} shortcuts={shortcuts}>
      <div className="ks-embed" data-chrome={chrome} data-ds-theme="archway" data-ds-mode={mode}>
        {chrome === 'header' ? <StudioHeader agentButton={!onAgentContext} browse={tree} /> : tree ? <EmbeddedBrowse /> : null}
        <main className="ks-content" data-screen={canonical.screen}>
          <StudioScreenFor view={canonical} />
        </main>
      </div>
      <div className="ks-embed__overlays" data-ds-theme="archway" data-ds-mode={mode}>
        <StudioOverlays agent={!onAgentContext} shortcuts={shortcuts} />
      </div>
      {onAgentContext ? <AgentContextBridge onAgentContext={onAgentContext} /> : null}
    </StudioRoot>
  )
}
