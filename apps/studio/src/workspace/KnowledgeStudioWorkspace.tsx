'use client'

import { useEffect } from 'react'
import { Browse, StudioShell, StudioOverlays } from '../components/StudioShell.tsx'
import { StudioLink, useDocIndex, useKb, usePodScope, type AgentContext } from '../kb/context.tsx'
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
import { canonicalView, studioPath, type CanonicalView, type StudioView } from './routes.ts'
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
  /** 'none': the host owns all chrome. 'header': Studio provides the shared frame. */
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
      return <PodsScreen embedded />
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

function EmbeddedLibraryTitle() {
  const index = useDocIndex()
  return (
    <div className="ks-embed__bar">
      <h1>Library</h1>
      {index.status !== 'error' && index.data?.rows.length !== 0 && (
        <StudioLink className="ks-btn ks-btn--primary" href="/new">New document</StudioLink>
      )}
      <Browse embedded />
    </div>
  )
}

export function KnowledgeStudioWorkspace({ view, search = '', apiBaseUrl = '', linkBase = '', navigate, chrome = 'none', mode = 'light', shortcuts = false, onAgentContext }: KnowledgeStudioWorkspaceProps) {
  const canonical = canonicalView(view)
  const path = studioPath(canonical).split('?')[0] ?? '/'
  const content = <main className="ks-content" data-screen={canonical.screen}>
    <StudioScreenFor view={canonical} />
  </main>
  // The theme attributes sit on Studio's own roots, so `mode` themes Studio whatever the host's <html> says.
  return (
    <StudioRoot apiBaseUrl={apiBaseUrl} linkBase={linkBase} mode={mode} location={{ pathname: path, search }} navigate={navigate} shortcuts={shortcuts}>
      <div className="ks-embed" data-chrome={chrome} data-ds-theme="archway" data-ds-mode={mode}>
        {chrome === 'header' ? (
          <StudioShell embedded agent={!onAgentContext}>{content}</StudioShell>
        ) : <>
          {canonical.screen === 'library' && <EmbeddedLibraryTitle />}
          {content}
          <div className="ks-embed__overlays">
            <StudioOverlays agent={!onAgentContext} shortcuts={shortcuts} />
          </div>
        </>}
      </div>
      {onAgentContext ? <AgentContextBridge onAgentContext={onAgentContext} /> : null}
    </StudioRoot>
  )
}
