import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { kbApiUrl, proxyKb } from '../src/kb/proxy.ts'

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))))
})

/** A real HTTP upstream on a free port that records every request it gets. */
async function upstream(respond: (req: IncomingMessage, res: ServerResponse) => void = (_q, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')) {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += String(c)
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
    respond(req, res)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }
}

const prod = (KB_API_URL?: string) => ({ NODE_ENV: 'production', KB_API_URL })

describe('kbApiUrl', () => {
  it('never falls back to a default in production', () => {
    expect(kbApiUrl(prod())).toBeNull()
    expect(kbApiUrl(prod('  '))).toBeNull()
    expect(kbApiUrl(prod('ftp://kb.example'))).toBeNull()
  })

  it('defaults to the local fixture port only outside production', () => {
    expect(kbApiUrl({ NODE_ENV: 'development' })).toBe('http://127.0.0.1:4111')
  })
})

describe('proxyKb', () => {
  it('fails closed with 503 when KB_API_URL is unset in production', async () => {
    const res = await proxyKb(new Request('http://studio/v1/kb/bases'), prod())
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('kb_api_unconfigured')
  })

  it('reads KB_API_URL on every request, not once', async () => {
    const a = await upstream()
    const b = await upstream()
    expect((await proxyKb(new Request('http://studio/v1/kb/bases'), prod(a.url))).status).toBe(200)
    expect((await proxyKb(new Request('http://studio/v1/kb/bases'), prod(b.url))).status).toBe(200)
    expect([a.seen.length, b.seen.length]).toEqual([1, 1])
  })

  it('forwards method, path, query, JSON body and auth headers, and drops cookies', async () => {
    const up = await upstream((_q, res) => res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': 'x=1' }).end('{"proposal_id":"p"}'))
    const req = new Request('http://studio/v1/kb/proposals?status=open', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token', cookie: 'session=abc' },
      body: '{"title":"t"}',
    })
    const res = await proxyKb(req, prod(`${up.url}/`))
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.headers.get('x-accel-buffering')).toBeNull()
    expect(await res.json()).toEqual({ proposal_id: 'p' })
    const [seen] = up.seen
    expect(seen).toMatchObject({ method: 'POST', url: '/v1/kb/proposals?status=open', body: '{"title":"t"}' })
    expect(seen?.headers['content-type']).toBe('application/json')
    expect(seen?.headers.authorization).toBe('Bearer test-token')
    expect(seen?.headers.cookie).toBeUndefined()
  })

  it.each(['/v1/kb/docs/a%2F..%2F..%2Fadmin', '/v1/kb/docs/%2E%2E%5Cadmin', '/v1/kb/../admin', '/v1/kb/docs/%E0%A4%A'])('rejects %s without calling upstream', async (path) => {
    const up = await upstream()
    const res = await proxyKb(new Request(`http://studio${path}`), prod(up.url))
    expect(res.status).toBe(400)
    expect(up.seen).toHaveLength(0)
  })

  it('streams an event stream without waiting for it to end', async () => {
    let finish = () => {}
    const up = await upstream((_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      finish = () => res.end('data: last\n\n')
    })
    const res = await proxyKb(new Request('http://studio/v1/kb/events', { headers: { accept: 'text/event-stream' } }), prod(up.url))
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe('data: first\n\n')
    finish()
    await reader.cancel()
  })

  it('answers 502 when the upstream is down', async () => {
    const up = await upstream()
    await new Promise((r) => servers.pop()!.close(r))
    const res = await proxyKb(new Request('http://studio/v1/kb/bases'), prod(up.url))
    expect(res.status).toBe(502)
  })
})
