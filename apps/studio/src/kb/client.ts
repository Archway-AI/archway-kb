import type { z } from 'zod'
import {
  DebugSearchRequest,
  DebugSearchResponse,
  KbBasesResponse,
  KbContextInput,
  KbContextOutput,
  KbError,
  KbGraphResponse,
  KbProposalList,
  KbProposeUpdateInput,
  KbProposeUpdateOutput,
  KbReadOutput,
  KbRetrievalTelemetry,
  KbSearchInput,
  KbSearchOutput,
  ProposalDecision,
} from '@archwayai/kb-contract'
import {
  KbConnectResponse,
  KbDecidedProposal,
  KbDocIndexResponse,
  KbDocRawResponse,
  KbIndexRequest,
  KbIndexResponse,
  KbPodAttachRequest,
  KbPodDetachRequest,
  KbPodMutationResponse,
  KbPodsResponse,
  KbRenamePreviewRequest,
  KbRenamePreviewResponse,
  KbVaultGraphResponse,
  type KbVaultGraphQuery,
} from './gaps.ts'

export class KbHttpError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'KbHttpError'
    this.status = status
    this.code = code
  }
}

type Fetch = typeof fetch

/** `POST /v1/kb/pods/attach` mounted the pod, but its first index failed. */
export const ATTACH_INDEX_FAILED = 'attach_index_failed'

/** Error code for a 404 on a draft route from gaps.ts: the server predates it. */
export const GAP_ROUTE_MISSING = 'gap_route_missing'

/**
 * The one way Studio reaches the knowledge base. Requests are parsed with the contract's input
 * schemas before they leave, responses with its output schemas when they arrive, so every screen
 * works with trusted, typed data.
 */
export function createKbClient(baseUrl = '', fetchImpl: Fetch = (...args) => fetch(...args)) {
  const root = baseUrl.replace(/\/+$/, '')

  async function call<S extends z.ZodType>(schema: S, path: string, init?: RequestInit): Promise<z.infer<S>> {
    const res = await fetchImpl(`${root}${path}`, {
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    })
    const body: unknown = await res.json().catch(() => null)
    if (!res.ok) {
      const err = KbError.safeParse(body)
      throw err.success
        ? new KbHttpError(res.status, err.data.error.code, err.data.error.message)
        : new KbHttpError(res.status, `http_${res.status}`, res.statusText || 'Request failed')
    }
    return schema.parse(body)
  }

  const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })

  /** A draft route from gaps.ts. A 404 means the server predates it, so callers can fall back. */
  const gap = <T>(route: string, request: Promise<T>) =>
    request.catch((e: unknown) => {
      throw e instanceof KbHttpError && e.status === 404 ? new KbHttpError(404, GAP_ROUTE_MISSING, route) : e
    })

  return {
    /** `signal` cancels the request, e.g. when the palette query changes before it answers. */
    search: async (input: z.input<typeof KbSearchInput>, opts: { signal?: AbortSignal } = {}) =>
      call(KbSearchOutput, '/v1/kb/search', { ...post(KbSearchInput.parse(input)), ...(opts.signal ? { signal: opts.signal } : {}) }),
    debugSearch: async (input: z.input<typeof DebugSearchRequest>) =>
      call(DebugSearchResponse, '/v1/kb/debug/search', post(DebugSearchRequest.parse(input))),
    /** `as_of` is passed through; the server reads current content and does not filter by validity here. */
    readDocument: (id: string, opts: { as_of?: string } = {}) =>
      call(KbReadOutput, `/v1/kb/docs/${encodeURIComponent(id)}${opts.as_of ? `?as_of=${encodeURIComponent(opts.as_of)}` : ''}`),
    listBases: () => call(KbBasesResponse, '/v1/kb/bases'),
    documentGraph: (id: string, depth = 1) =>
      call(KbGraphResponse, `/v1/kb/graph/${encodeURIComponent(id)}?depth=${depth}`),
    hydrate: async (input: z.input<typeof KbContextInput>) =>
      call(KbContextOutput, '/v1/kb/hydrate', post(KbContextInput.parse(input))),
    listProposals: (query: { status?: string; cursor?: string } = {}) => {
      const params = new URLSearchParams()
      if (query.status) params.set('status', query.status)
      if (query.cursor) params.set('cursor', query.cursor)
      const qs = params.toString()
      return call(KbProposalList, `/v1/kb/proposals${qs ? `?${qs}` : ''}`)
    },
    createProposal: async (input: z.input<typeof KbProposeUpdateInput>) =>
      call(KbProposeUpdateOutput, '/v1/kb/proposals', post(KbProposeUpdateInput.parse(input))),
    /** Draft routes, not in archway.kb.v1. See gaps.ts. */
    listDocs: () => gap('GET /v1/kb/docs', call(KbDocIndexResponse, '/v1/kb/docs')),
    readDocRaw: (id: string) =>
      gap('GET /v1/kb/docs/{id}/raw', call(KbDocRawResponse, `/v1/kb/docs/${encodeURIComponent(id)}/raw`)),
    previewRename: async (input: z.input<typeof KbRenamePreviewRequest>) =>
      gap('POST /v1/kb/rename/preview', call(KbRenamePreviewResponse, '/v1/kb/rename/preview', post(KbRenamePreviewRequest.parse(input)))),
    decideProposal: async (id: string, decision: z.input<typeof ProposalDecision>) =>
      call(KbDecidedProposal, `/v1/kb/proposals/${encodeURIComponent(id)}/decision`, post(ProposalDecision.parse(decision))),
    vaultGraph: (query: KbVaultGraphQuery = {}) => {
      const params = new URLSearchParams()
      if (query.pod) params.set('pod', query.pod)
      if (query.lane) params.set('lane', query.lane)
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.includeUnresolved) params.set('include_unresolved', '1')
      const qs = params.toString()
      return gap('GET /v1/kb/graph', call(KbVaultGraphResponse, `/v1/kb/graph${qs ? `?${qs}` : ''}`))
    },
    listPods: () => gap('GET /v1/kb/pods', call(KbPodsResponse, '/v1/kb/pods')),
    /** Not wrapped in gap(): a 404 here can be a real refusal the form must show. */
    attachPod: async (input: z.input<typeof KbPodAttachRequest>) =>
      call(KbPodMutationResponse, '/v1/kb/pods/attach', post(KbPodAttachRequest.parse(input))),
    detachPod: async (slug: string) => call(KbPodMutationResponse, '/v1/kb/pods/detach', post(KbPodDetachRequest.parse({ slug }))),
    triggerIndex: async (full?: boolean) =>
      gap('POST /v1/kb/index', call(KbIndexResponse, '/v1/kb/index', post(KbIndexRequest.parse(full === undefined ? {} : { full })))),
    connectSnippets: () => gap('GET /v1/kb/connect', call(KbConnectResponse, '/v1/kb/connect')),
    /** Operator only (403 otherwise). A 404 means the server predates telemetry. */
    retrievalTelemetry: (query: { since?: string; pod?: string | null; principal?: string; tool?: string } = {}) => {
      const params = new URLSearchParams()
      for (const [k, v] of Object.entries(query)) if (v) params.set(k, v)
      const qs = params.toString()
      return gap('GET /v1/kb/telemetry/retrieval', call(KbRetrievalTelemetry, `/v1/kb/telemetry/retrieval${qs ? `?${qs}` : ''}`))
    },
  }
}

export type KbClient = ReturnType<typeof createKbClient>
