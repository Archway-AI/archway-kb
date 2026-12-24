'use client'

import { BasesScreen } from '../screens/Bases.tsx'
import { DebuggerScreen } from '../screens/Debugger.tsx'
import { EditorScreen } from '../screens/Editor.tsx'
import { GraphScreen } from '../screens/Graph.tsx'
import { PodsScreen } from '../screens/Pods.tsx'
import { ProposalsScreen } from '../screens/Proposals.tsx'
import { ReaderScreen } from '../screens/Reader.tsx'
import { StudioRoot } from './StudioRoot.tsx'

export type StudioView =
  | { screen: 'reader'; segments?: string[] }
  | { screen: 'graph'; focus?: string }
  | { screen: 'proposals' }
  | { screen: 'pods' }
  | { screen: 'debug' }
  | { screen: 'bases' }
  | { screen: 'edit'; segments: string[] }

export interface KnowledgeStudioWorkspaceProps {
  view: StudioView
  /** Origin of an archway.kb.v1 server. '' means same origin. */
  apiBaseUrl?: string
  /** Path Console mounts Studio under, e.g. '/apps/knowledge'. Studio links are built from it. */
  linkBase?: string
}

/**
 * Shell-free Studio for Console (archway.console-app.v1, tier 1). No header, no navigation and no
 * auth of its own: the host owns chrome and routing and passes the current view.
 */
export function KnowledgeStudioWorkspace({ view, apiBaseUrl = '', linkBase = '' }: KnowledgeStudioWorkspaceProps) {
  return (
    <StudioRoot apiBaseUrl={apiBaseUrl} linkBase={linkBase}>
      {view.screen === 'reader' ? <ReaderScreen segments={view.segments ?? []} /> : null}
      {view.screen === 'graph' ? <GraphScreen focus={view.focus} /> : null}
      {view.screen === 'proposals' ? <ProposalsScreen /> : null}
      {view.screen === 'pods' ? <PodsScreen /> : null}
      {view.screen === 'debug' ? <DebuggerScreen /> : null}
      {view.screen === 'bases' ? <BasesScreen /> : null}
      {view.screen === 'edit' ? <EditorScreen segments={view.segments} /> : null}
    </StudioRoot>
  )
}
