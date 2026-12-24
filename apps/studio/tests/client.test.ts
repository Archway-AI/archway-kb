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

describe('console-app manifest', () => {
  it('declares a tier 1, store-optional archway.console-app.v1 app', () => {
    expect(manifest.schema).toBe('archway.console-app.v1')
    expect(manifest.tier).toBe(1)
    expect(manifest.storeScope).toBe('optional')
    expect(manifest.appSlug).toMatch(/^[a-z][a-z0-9_-]{1,63}$/)
    for (const path of Object.values(manifest.deepLinks)) expect(path).toMatch(/^\//)
  })
})
