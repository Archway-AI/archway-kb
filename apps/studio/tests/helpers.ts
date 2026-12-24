import { generateFixture } from '../fixture/generate.ts'
import { createFixtureHandler } from '../fixture/server.ts'

/** One fixture per test file: generating 1,500 documents takes about half a second. */
export const fixture = generateFixture()
export const handler = createFixtureHandler(fixture)

/** A fetch that answers from an in-process fixture handler, so the real client can be tested. */
export const fetchFor =
  (h: ReturnType<typeof createFixtureHandler>): typeof fetch =>
  async (input, init) => {
    const url = new URL(String(input), 'http://fixture.local')
    const out = h({
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return new Response(JSON.stringify(out.body), { status: out.status, headers: { 'content-type': 'application/json' } })
  }

export const fixtureFetch = fetchFor(handler)

/** A fetch where the draft routes from gaps.ts answer 404, like a server that predates them. */
export const withoutGapRoutes =
  (inner: typeof fetch, paths: RegExp): typeof fetch =>
  async (input, init) =>
    paths.test(new URL(String(input), 'http://x').pathname)
      ? new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 })
      : inner(input, init)

export const V1 = 'pod://archway/law/policies/release-policy-v1.md'
export const V2 = 'pod://archway/law/policies/release-policy-v2.md'
