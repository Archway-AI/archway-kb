'use client'

import { ToastProvider, useToast } from '@archwayai/ui/ui'

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { z } from 'zod'
import type { KbProposeUpdateInput, ProposalDecision } from '@archwayai/kb-contract'
import { ATTACH_INDEX_FAILED, KbHttpError, createKbClient, type KbClient } from './client.ts'
import { INITIAL_LIVE, debounce, invalidationsFor, liveReducer, subscribeKbEvents, type LiveState, type ResourceKey } from './events.ts'
import type { KbDocIndexRow, KbPodAttachRequest, KbPodsResponse } from './gaps.ts'
import { useStudioNavigation, withQuery } from './navigation.tsx'
import { loadNextProposalPage, loadProposalPages, type ProposalPages } from './proposal-pages.ts'
import { createResourceStore, type ResourceSnapshot, type ResourceStore } from './resources.ts'

export { StudioLink, useStudioLocation, useStudioNavigate, withQuery } from './navigation.tsx'

export interface DocIndex {
  rows: KbDocIndexRow[]
  byUri: ReadonlyMap<string, KbDocIndexRow>
  byId: ReadonlyMap<string, KbDocIndexRow>
  knownUris: ReadonlySet<string>
}

type Bases = Awaited<ReturnType<KbClient['listBases']>>

// A type alias, not an interface: interfaces get no implicit index signature for the store's constraint.
export type Resources = {
  docIndex: DocIndex
  bases: Bases
  pods: KbPodsResponse
  proposals: ProposalPages
}

export function buildDocIndex(docs: KbDocIndexRow[]): DocIndex {
  return {
    rows: docs,
    byUri: new Map(docs.map((d) => [d.uri, d])),
    byId: new Map(docs.map((d) => [d.document.id, d])),
    knownUris: new Set(docs.map((d) => d.uri)),
  }
}

/** What the Agent drawer and an embedding host's own agent surface describe. */
export interface AgentContext {
  uri: string | null
  title: string | null
  podScope: string | null
}

export interface StudioUi {
  agent: boolean
  task?: string
  treeDocument?: string
  tree: boolean
  shortcuts: boolean | 'account'
}

/** A filtered Map handoff belongs to this workspace. Never put typed searches in URLs. */
export interface MapSelection {
  key: string
  query: string
  status: string
  type: string
  uris: ReadonlySet<string>
}

interface KbContextValue {
  selection: MapSelection | null
  setSelection: (selection: MapSelection) => void
  client: KbClient
  /** Builds a Studio link. Standalone the base is ''; inside Console it is the app's mount path. */
  href: (path: string) => string
  /** The shared index as a promise, for code outside React state. */
  docIndex: () => Promise<DocIndex>
  store: ResourceStore<Resources>
  live: LiveState
  retryLive: () => void
  setIndexing: (on: boolean) => void
  markIndexed: () => void
  /** Records a write from this tab, so its own live echo does not raise a toast. */
  markLocalWrite: () => void
  agent: { doc: { uri: string; title: string } | null; setDoc: (doc: { uri: string; title: string } | null) => void }
  /** Window-wide keyboard shortcuts (triage keys included). False when embedded in a host that owns its keys. */
  shortcuts: boolean
  ui: StudioUi
  setUi: (patch: Partial<StudioUi>) => void
  writingQuestion: string
  setWritingQuestion: (value: string) => void
  question: string
  setQuestion: (value: string) => void
  questions: readonly string[]
  setQuestions: (questions:readonly string[])=>void
  showToast: (text: string) => void
}

const KbContext = createContext<KbContextValue | null>(null)

const SCOPE_KEY = 'ks:scope'
const LOCAL_ECHO_MS = 3000
const scopeListeners = new Set<() => void>()
const readScope = () => {
  try {
    return localStorage.getItem(SCOPE_KEY)
  } catch {
    return null
  }
}
const subscribeScope = (fn: () => void) => {
  scopeListeners.add(fn)
  const onStorage = (e: StorageEvent) => e.key === SCOPE_KEY && fn()
  window.addEventListener('storage', onStorage)
  return () => {
    scopeListeners.delete(fn)
    window.removeEventListener('storage', onStorage)
  }
}

export function KbProvider(props: Parameters<typeof WorkspaceProvider>[0]) {
  return <ToastProvider><WorkspaceProvider {...props} /></ToastProvider>
}

function WorkspaceProvider({
  apiBaseUrl = '',
  linkBase = '',
  live: liveEnabled = true,
  shortcuts = true,
  children,
}: {
  apiBaseUrl?: string
  linkBase?: string
  live?: boolean
  shortcuts?: boolean
  children: ReactNode
}) {
  const client = useMemo(() => createKbClient(apiBaseUrl), [apiBaseUrl])
  const store = useMemo(
    () =>
      createResourceStore<Resources>({
        docIndex: () => client.listDocs().then(({ docs }) => buildDocIndex(docs)),
        bases: () => client.listBases(),
        pods: () => client.listPods(),
        proposals: (prev) => loadProposalPages(client, prev?.pages ?? 1),
      }),
    [client],
  )
  const [live, dispatch] = useReducer(liveReducer, INITIAL_LIVE)
  const [writingQuestion, setWritingQuestion] = useState('')
  const [question, setQuestion] = useState('')
  const [selection, setSelection] = useState<MapSelection | null>(null)
  const [questions,setQuestions]=useState<readonly string[]>([])
  const [ui, setUiState] = useState<StudioUi>({ agent: false, tree: false, shortcuts: false })
  const notify = useToast()
  const [agentDoc, setAgentDoc] = useState<{ uri: string; title: string } | null>(null)
  const lastLocal = useRef(0)
  const retryRef = useRef<() => void>(() => {})

  const showToast = useCallback((text: string) => notify({ title: text, durationMs: 4000 }), [notify])

  useEffect(() => {
    if (!liveEnabled || typeof EventSource === 'undefined') return
    // One refetch and at most one toast per burst, so aria-live is not re-announced per event.
    let foreign = false
    const proposals = debounce(() => {
      store.invalidate(['proposals'])
      if (foreign) showToast('Proposals changed: someone filed or decided one.')
      foreign = false
    }, 300)
    const index = debounce(() => store.invalidate(invalidationsFor('reindexed')), 300)
    const sub = subscribeKbEvents(`${apiBaseUrl.replace(/\/+$/, '')}/v1/kb/events`, {
      onStatus: dispatch,
      onEvent: (name) => {
        if (name === 'proposal') {
          if (Date.now() - lastLocal.current > LOCAL_ECHO_MS) foreign = true
          proposals()
        } else index()
      },
    })
    retryRef.current = sub.retry
    return () => {
      proposals.cancel()
      index.cancel()
      sub.close()
    }
  }, [apiBaseUrl, store, liveEnabled, showToast])

  const value = useMemo<KbContextValue>(() => {
    const base = linkBase.replace(/\/+$/, '')
    return {
      client,
      href: (path) => `${base}${path.startsWith('/') ? path : `/${path}`}`,
      docIndex: () =>
        new Promise<DocIndex>((resolve, reject) => {
          const check = () => {
            const s = store.get('docIndex')
            if (s.data) {
              off()
              resolve(s.data)
            } else if (s.error && !s.loading) {
              off()
              reject(s.error)
            }
          }
          const off = store.subscribe(check)
          store.ensure('docIndex')
          check()
        }),
      store,
      live,
      retryLive: () => retryRef.current(),
      setIndexing: (on) => dispatch({ type: 'indexing', on }),
      markIndexed: () => dispatch({ type: 'indexed', at: Date.now() }),
      markLocalWrite: () => {
        lastLocal.current = Date.now()
      },
      agent: { doc: agentDoc, setDoc: setAgentDoc },
      shortcuts,
      ui,
      setUi: (patch) => setUiState((u) => ({ ...u, ...patch, ...(patch.agent === false ? {task: ''} : {}) })),
      selection, setSelection, writingQuestion, setWritingQuestion, question, setQuestion, questions,setQuestions,
      showToast,
    }
  }, [client, linkBase, store, live, agentDoc, shortcuts, ui, selection, writingQuestion, question, questions, showToast])
  return <KbContext.Provider value={value}>{children}</KbContext.Provider>
}

export function useKb(): KbContextValue {
  const ctx = useContext(KbContext)
  if (!ctx) throw new Error('useKb must be used inside <KbProvider>')
  return ctx
}

export type AsyncState<T> =
  | { status: 'loading'; data?: undefined; error?: undefined }
  | { status: 'ready'; data: T; error?: undefined }
  | { status: 'error'; data?: undefined; error: Error }

/**
 * Runs `load` whenever `key` changes and keeps only the latest answer. `key` must capture every
 * input `load` reads.
 */
export function useAsync<T>(load: () => Promise<T>, key: string, opts: { keep?: boolean } = {}): AsyncState<T> & { reload: () => void } {
  const [state, setState] = useState<{ key: string; nonce: number; value: AsyncState<T> }>({ key, nonce: 0, value: { status: 'loading' } })
  const [nonce, setNonce] = useState(0)
  // With `keep`, a refetch (say after a live re-index) leaves the last answer on screen until the new one lands.
  if (state.key !== key || state.nonce !== nonce) setState({ key, nonce, value: opts.keep && state.value.status === 'ready' ? state.value : { status: 'loading' } })

  useEffect(() => {
    let live = true
    load().then(
      (data) => live && setState({ key, nonce, value: { status: 'ready', data } }),
      (error: unknown) => live && setState({ key, nonce, value: { status: 'error', error: error instanceof Error ? error : new Error(String(error)) } })
    )
    return () => {
      live = false
    }
    // `key` stands in for `load`'s inputs by contract.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce])

  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state.value, reload }
}

export type ResourceState<T> = AsyncState<T> & { reload: () => void; refreshing: boolean; version: number; updatedAt: number | null }

const toState = <T,>(s: ResourceSnapshot<T>, reload: () => void): ResourceState<T> => {
  const extra = { reload, refreshing: s.loading, version: s.version, updatedAt: s.updatedAt }
  if (s.data !== undefined) return { status: 'ready', data: s.data, ...extra }
  if (s.error && !s.loading) return { status: 'error', error: s.error, ...extra }
  return { status: 'loading', ...extra }
}

/** A shared resource. The last good value stays while it refetches after an invalidation. */
export function useResource<K extends ResourceKey>(key: K): ResourceState<Resources[K]> {
  const { store } = useKb()
  const snap = useSyncExternalStore(
    store.subscribe,
    () => store.get(key),
    () => store.get(key),
  )
  useEffect(() => {
    store.ensure(key)
  }, [store, key, snap.version])
  const reload = useCallback(() => store.invalidate([key]), [store, key])
  return toState(snap, reload)
}

export const useDocIndex = () => useResource('docIndex')
export const useBases = () => useResource('bases')
export const usePods = () => useResource('pods')
export const useProposals = () => useResource('proposals')

/** Live connection state for the header pill. */
export function useLiveStatus() {
  const { live, retryLive, setIndexing } = useKb()
  return { status: live.status, lastIndexedAt: live.lastIndexedAt, retry: retryLive, setIndexing }
}

/**
 * The header's pod scope: `?pod=` wins, else the last choice in localStorage, else every pod.
 * Setting it updates both without adding a history entry.
 */
export function usePodScope(): { podScope: string | null; setPodScope: (slug: string | null) => void } {
  const { pathname, search, navigate } = useStudioNavigation()
  const stored = useSyncExternalStore(subscribeScope, readScope, () => null)
  const fromUrl = search.get('pod')
  const podScope = fromUrl || stored || null
  const query = search.toString()
  const setPodScope = useCallback(
    (slug: string | null) => {
      try {
        if (slug) localStorage.setItem(SCOPE_KEY, slug)
        else localStorage.removeItem(SCOPE_KEY)
      } catch {
        // Storage can be blocked; the URL still carries the scope.
      }
      for (const l of [...scopeListeners]) l()
      navigate(withQuery(pathname, new URLSearchParams(query), { pod: slug }), { replace: true })
    },
    [navigate, pathname, query],
  )
  return { podScope, setPodScope }
}

type ProposalStore = Pick<ResourceStore<Pick<Resources, 'proposals'>>, 'get' | 'set' | 'invalidate'>

/**
 * "Load more" for the proposals inbox. When a refresh runs while the next page loads, the page
 * it fetched may sit on a stale list, so it reloads from the start with one more page instead.
 */
export async function loadMoreProposals(store: ProposalStore, client: Pick<KbClient, 'listProposals'>): Promise<void> {
  const before = store.get('proposals')
  const prev = before.data
  if (!prev?.nextCursor) return
  const next = await loadNextProposalPage(client, prev)
  const now = store.get('proposals')
  if (!before.loading && !now.loading && now.version === before.version) {
    store.set('proposals', () => next)
    return
  }
  store.set('proposals', (cur) => ({ ...(cur ?? next), pages: Math.max(cur?.pages ?? 0, next.pages) }))
  store.invalidate(['proposals'])
}

type DecisionInput = z.input<typeof ProposalDecision>

/**
 * Writes that change shared resources. Each invalidates what it touched right away, so the UI is
 * correct even when the live event stream is down.
 */
export function useKbActions() {
  const { client, store, markLocalWrite, setIndexing, markIndexed } = useKb()
  return useMemo(
    () => ({
      createProposal: async (input: z.input<typeof KbProposeUpdateInput>) => {
        markLocalWrite()
        const out = await client.createProposal(input)
        store.invalidate(['proposals'])
        return out
      },
      decideProposal: async (id: string, decision: DecisionInput) => {
        markLocalWrite()
        const out = await client.decideProposal(id, decision)
        store.invalidate(out.status === 'accepted' ? ['proposals', 'docIndex'] : ['proposals'])
        return out
      },
      attachPod: async (input: z.input<typeof KbPodAttachRequest>) => {
        try {
          const out = await client.attachPod(input)
          store.invalidate(['pods', 'bases', 'docIndex'])
          return out
        } catch (e) {
          // The pod is mounted even though its first index failed: show it in the list.
          if (e instanceof KbHttpError && e.code === ATTACH_INDEX_FAILED) store.invalidate(['pods', 'bases', 'docIndex'])
          throw e
        }
      },
      detachPod: async (slug: string) => {
        const out = await client.detachPod(slug)
        store.invalidate(['pods', 'bases', 'docIndex'])
        return out
      },
      reIndex: async (full?: boolean) => {
        setIndexing(true)
        try {
          const out = await client.triggerIndex(full)
          markIndexed()
          store.invalidate(['docIndex', 'bases', 'pods'])
          return out
        } finally {
          setIndexing(false)
        }
      },
      loadMoreProposals: () => loadMoreProposals(store, client),
    }),
    [client, store, markLocalWrite, setIndexing, markIndexed],
  )
}
