'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { createKbClient, type KbClient } from './client.ts'
import type { KbDocIndexRow } from './gaps.ts'

interface KbContextValue {
  client: KbClient
  /** Builds a Studio link. Standalone the base is ''; inside Console it is the app's mount path. */
  href: (path: string) => string
  docIndex: () => Promise<DocIndex>
}

export interface DocIndex {
  rows: KbDocIndexRow[]
  byUri: ReadonlyMap<string, KbDocIndexRow>
  byId: ReadonlyMap<string, KbDocIndexRow>
  knownUris: ReadonlySet<string>
}

const KbContext = createContext<KbContextValue | null>(null)

export function KbProvider({ apiBaseUrl = '', linkBase = '', children }: { apiBaseUrl?: string; linkBase?: string; children: ReactNode }) {
  const value = useMemo<KbContextValue>(() => {
    const client = createKbClient(apiBaseUrl)
    let index: Promise<DocIndex> | null = null
    const base = linkBase.replace(/\/+$/, '')
    return {
      client,
      href: (path) => `${base}${path.startsWith('/') ? path : `/${path}`}`,
      docIndex: () => {
        index ??= client.listDocs().then(({ docs }) => ({
          rows: docs,
          byUri: new Map(docs.map((d) => [d.uri, d])),
          byId: new Map(docs.map((d) => [d.document.id, d])),
          knownUris: new Set(docs.map((d) => d.uri)),
        }))
        index.catch(() => {
          index = null
        })
        return index
      },
    }
  }, [apiBaseUrl, linkBase])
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
export function useAsync<T>(load: () => Promise<T>, key: string): AsyncState<T> & { reload: () => void } {
  const [state, setState] = useState<{ key: string; nonce: number; value: AsyncState<T> }>({ key, nonce: 0, value: { status: 'loading' } })
  const [nonce, setNonce] = useState(0)
  if (state.key !== key || state.nonce !== nonce) setState({ key, nonce, value: { status: 'loading' } })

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

export function useDocIndex() {
  const { docIndex } = useKb()
  return useAsync(docIndex, 'doc-index')
}
