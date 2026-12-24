import { describe, expect, it } from 'vitest'
import {
  DebugSearchResponse,
  KbBasesResponse,
  KbContextOutput,
  KbError,
  KbGraphResponse,
  KbProposalList,
  KbProposeUpdateOutput,
  KbReadOutput,
  KbSearchOutput,
} from '@archwayai/kb-contract'
import openapi from '@archwayai/kb-contract/schema/openapi-kb-v1.json' with { type: 'json' }
import {
  KbConnectResponse,
  KbDocIndexResponse,
  KbIndexResponse,
  KbPodsResponse,
  KbVaultGraphResponse,
  KB_GAP_ROUTES,
  KB_STUDIO_EXTENSION_ROUTES,
} from '../src/kb/gaps.ts'
import { DOC_COUNT } from '../fixture/generate.ts'
import { V2, fixture, handler } from './helpers.ts'

const call = (method: string, path: string, body?: unknown) => {
  const url = new URL(path, 'http://fixture.local')
  return handler({ method, path: url.pathname, query: url.searchParams, body })
}
const id = (uri: string) => fixture.byUri.get(uri)?.meta.id ?? ''

describe('fixture server speaks archway.kb.v1', () => {
  it('serves 1,500 synthetic documents through the draft index route', () => {
    const out = call('GET', '/v1/kb/docs')
    expect(out.status).toBe(200)
    expect(KbDocIndexResponse.parse(out.body).docs).toHaveLength(DOC_COUNT)
  })

  it('answers every OpenAPI operation with its contract response schema', () => {
    const cases = [
      [KbBasesResponse, call('GET', '/v1/kb/bases')],
      [KbReadOutput, call('GET', `/v1/kb/docs/${id(V2)}`)],
      [KbGraphResponse, call('GET', `/v1/kb/graph/${id(V2)}?depth=2`)],
      [KbSearchOutput, call('POST', '/v1/kb/search', { query: 'release policy' })],
      [DebugSearchResponse, call('POST', '/v1/kb/debug/search', { query: 'release policy', intent: 'law' })],
      [KbContextOutput, call('POST', '/v1/kb/hydrate', { task: 'ship a release', governs_contracts: ['archway.kb.v1'] })],
      [KbProposalList, call('GET', '/v1/kb/proposals')],
    ] as const
    for (const [schema, out] of cases) {
      expect(out.status).toBe(200)
      expect(schema.safeParse(out.body).success).toBe(true)
    }
    const created = call('POST', '/v1/kb/proposals', { target: V2, proposed_markdown: '# x', rationale: 'test' })
    expect(created.status).toBe(201)
    expect(KbProposeUpdateOutput.parse(created.body).status).toBe('open')
  })

  it('rejects bad input and unknown documents with the KbError shape', () => {
    const bad = call('POST', '/v1/kb/search', { query: '', limit: 999 })
    expect(bad.status).toBe(400)
    expect(KbError.parse(bad.body).error.code).toBe('invalid_request')
    const missing = call('GET', '/v1/kb/docs/019b4a2e-ffff-7fff-8fff-ffffffffffff')
    expect(missing.status).toBe(404)
    expect(KbError.safeParse(missing.body).success).toBe(true)
  })

  it('implements only contract paths plus any declared draft routes', () => {
    const contractPaths = Object.keys(openapi.paths)
    expect(contractPaths).toContain('/v1/kb/debug/search')
    for (const route of KB_STUDIO_EXTENSION_ROUTES) expect(contractPaths).toContain(route.path)
    for (const gap of KB_GAP_ROUTES) expect(contractPaths).not.toContain(gap.path)
  })

  it('answers the hub routes with their Studio schemas and refuses bad bodies', () => {
    expect(KbVaultGraphResponse.safeParse(call('GET', '/v1/kb/graph?lane=evidence').body).success).toBe(true)
    expect(KbPodsResponse.safeParse(call('GET', '/v1/kb/pods').body).success).toBe(true)
    expect(KbConnectResponse.safeParse(call('GET', '/v1/kb/connect').body).success).toBe(true)
    expect(KbIndexResponse.safeParse(call('POST', '/v1/kb/index', { full: true }).body).success).toBe(true)
    expect(call('GET', '/v1/kb/graph?lane=both').status).toBe(400)
    expect(call('POST', '/v1/kb/pods/attach', { path: '/srv/pods/northstar-kb', root: 'x' }).status).toBe(400)
    expect(call('POST', '/v1/kb/pods/attach', { path: 'relative/path' }).body).toEqual({ error: { code: 'invalid_request', message: 'path relative/path must be absolute.' } })
    expect(call('POST', '/v1/kb/pods/detach', { slug: 'client-alpha' }).status).toBe(404)
  })

  it('keeps hydrate inside the token budget', () => {
    const out = KbContextOutput.parse(call('POST', '/v1/kb/hydrate', { task: 'release policy', token_budget: 512 }).body)
    expect(out.tokens_used).toBeLessThanOrEqual(512)
    expect(out.items.length).toBeGreaterThan(0)
  })
})
