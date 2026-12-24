import { describe, expect, it } from 'vitest'
import { GAP_ROUTE_MISSING, KbHttpError, createKbClient } from '../src/kb/client.ts'
import manifest from '../console-app.manifest.json' with { type: 'json' }
import { V2, fixtureFetch } from './helpers.ts'

describe('kb client', () => {
  it('parses responses with the contract schemas', async () => {
    const client = createKbClient('', fixtureFetch)
    const { bases } = await client.listBases()
    expect(bases.map((b) => b.slug)).toEqual(['archway', 'client-alpha', 'client-beta', 'personal-operator'])
  })

  it('rejects invalid requests before they leave the browser', async () => {
    const client = createKbClient('', fixtureFetch)
    await expect(client.search({ query: '   ' })).rejects.toThrow()
  })

  it('passes an abort signal through to fetch, so a stale palette search can be cancelled', async () => {
    let seen: AbortSignal | null | undefined
    const client = createKbClient('', async (input, init) => {
      seen = init?.signal
      return fixtureFetch(input, init)
    })
    const abort = new AbortController()
    await client.search({ query: 'release' }, { signal: abort.signal })
    expect(seen).toBe(abort.signal)
    await client.search({ query: 'release' })
    expect(seen).toBeUndefined()
  })

  it('turns KbError bodies into KbHttpError', async () => {
    const client = createKbClient('', fixtureFetch)
    const err = await client.readDocument('019b4a2e-ffff-7fff-8fff-ffffffffffff').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(KbHttpError)
    expect((err as KbHttpError).status).toBe(404)
  })

  it('sends Content-Type: application/json on every POST, as the server CSRF guard requires', async () => {
    const posts: Array<{ path: string; type: string | null }> = []
    const recording: typeof fetch = async (input, init) => {
      if (init?.method === 'POST') posts.push({ path: new URL(String(input), 'http://x').pathname, type: new Headers(init.headers).get('content-type') })
      return fixtureFetch(input, init)
    }
    const client = createKbClient('', recording)
    await client.search({ query: 'release' })
    await client.debugSearch({ query: 'release' })
    await client.hydrate({ task: 'release policy', token_budget: 500 })
    await client.createProposal({ proposed_markdown: '# T', rationale: 'r', evidence_refs: [] })
    await client.previewRename({ from_uri: V2, to_uri: 'pod://archway/law/policies/release-policy.md' })
    expect(posts.map((p) => p.path)).toEqual(['/v1/kb/search', '/v1/kb/debug/search', '/v1/kb/hydrate', '/v1/kb/proposals', '/v1/kb/rename/preview'])
    expect(posts.every((p) => p.type === 'application/json')).toBe(true)
  })

  it('names a missing draft route instead of failing generically', async () => {
    const notFound: typeof fetch = async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), { status: 404 })
    const err = await createKbClient('', notFound).listDocs().catch((e: unknown) => e)
    expect((err as KbHttpError).code).toBe(GAP_ROUTE_MISSING)
  })
})

describe('kb client: graph, decisions and hub routes', () => {
  const recordingClient = () => {
    const seen: Array<{ method: string; url: string; body: unknown }> = []
    const recording: typeof fetch = async (input, init) => {
      const url = new URL(String(input), 'http://x')
      seen.push({ method: init?.method ?? 'GET', url: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return fixtureFetch(input, init)
    }
    return { client: createKbClient('', recording), seen }
  }

  it('reads the vault graph with optional pod, lane and limit', async () => {
    const { client, seen } = recordingClient()
    const all = await client.vaultGraph()
    expect(all.contract).toBe('archway.kb.v1')
    expect(all.nodes.length).toBe(all.total_nodes)
    const uris = new Set(all.nodes.map((n) => n.uri))
    expect(all.edges.every((e) => uris.has(e.src_uri) && uris.has(e.dst_uri) && e.src_uri !== e.dst_uri)).toBe(true)
    const degrees = all.nodes.map((n) => n.inbound_count + n.outbound_count)
    expect(degrees).toEqual([...degrees].sort((a, b) => b - a))

    const some = await client.vaultGraph({ pod: 'client-alpha', lane: 'law', limit: 10 })
    expect(some.nodes).toHaveLength(10)
    expect(some.truncated).toBe(true)
    expect(some.nodes.every((n) => n.pod === 'client-alpha' && n.lane === 'law')).toBe(true)
    expect(seen.map((s) => s.url)).toEqual(['/v1/kb/graph', '/v1/kb/graph?pod=client-alpha&lane=law&limit=10'])
    await expect(client.vaultGraph({ limit: 9000 })).rejects.toMatchObject({ status: 400, code: 'invalid_request' })
  })

  it('posts decisions, attach, detach and index bodies the server schemas accept', async () => {
    const { client, seen } = recordingClient()
    const open = (await client.listProposals()).proposals.find((p) => p.status === 'open' && p.target_document_id)
    if (!open) throw new Error('fixture lacks an open proposal')
    const decided = await client.decideProposal(open.id, { decision: 'decline', decline_code: 'wrong_judgment' })
    expect(decided).toMatchObject({ id: open.id, status: 'declined', decline_code: 'wrong_judgment' })
    await client.triggerIndex()
    await client.triggerIndex(true)
    await client.attachPod({ path: '/srv/pods/northstar-kb', slug: 'northstar-cdp' })
    await client.detachPod('northstar-cdp')
    expect(seen.filter((s) => s.method === 'POST').map((s) => [s.url, s.body])).toEqual([
      [`/v1/kb/proposals/${open.id}/decision`, { decision: 'decline', decline_code: 'wrong_judgment' }],
      ['/v1/kb/index', {}],
      ['/v1/kb/index', { full: true }],
      ['/v1/kb/pods/attach', { path: '/srv/pods/northstar-kb', slug: 'northstar-cdp' }],
      ['/v1/kb/pods/detach', { slug: 'northstar-cdp' }],
    ])
  })

  it('rejects a decline without a code and unknown attach fields before sending', async () => {
    const { client, seen } = recordingClient()
    await expect(client.decideProposal('019b4a2e-0000-7004-8000-000000000000', { decision: 'decline' } as never)).rejects.toThrow()
    await expect(client.attachPod({ path: '/srv/pods/x', root: '/x' } as never)).rejects.toThrow()
    expect(seen).toEqual([])
  })

  it('names the new GET routes when an older server lacks them', async () => {
    const notFound: typeof fetch = async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), { status: 404 })
    const old = createKbClient('', notFound)
    for (const call of [() => old.vaultGraph(), () => old.listPods(), () => old.connectSnippets(), () => old.triggerIndex()]) {
      expect(await call().catch((e: unknown) => (e as KbHttpError).code)).toBe(GAP_ROUTE_MISSING)
    }
    expect(await old.detachPod('globex').catch((e: unknown) => (e as KbHttpError).code)).toBe('not_found')
  })
})

describe('console-app manifest', () => {
  it('declares a tier 1, store-optional archway.console-app.v1 app', () => {
    expect(manifest.schema).toBe('archway.console-app.v1')
    expect(manifest.tier).toBe(1)
    expect(manifest.storeScope).toBe('optional')
    expect(manifest.appSlug).toMatch(/^[a-z][a-z0-9_-]{1,63}$/)
    for (const path of Object.values(manifest.deepLinks)) expect(path).toMatch(/^\//)
  })
})
