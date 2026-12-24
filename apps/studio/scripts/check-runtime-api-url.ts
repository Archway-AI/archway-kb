// pnpm check:runtime-api-url: proves the production build reads KB_API_URL when it starts, not when
// it was built. Run `pnpm build` once (with KB_API_URL unset), then this script:
//   1. fixture on a non-default port, `next start` with KB_API_URL pointing at it: /v1/kb/* is 200;
//   2. same, against an event-stream upstream: the first event arrives before the stream ends;
//   3. `next start` with KB_API_URL unset: /v1/kb/* is 503 and nothing reaches the default port 4111.
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const STUDIO_PORT = Number(process.env.STUDIO_PORT ?? 48190)
const FIXTURE_PORT = Number(process.env.KB_FIXTURE_PORT ?? 48191)
const DEFAULT_PORT = 4111

const children: ChildProcess[] = []
let failures = 0

function check(name: string, pass: boolean, detail: string) {
  if (!pass) failures++
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
}

function start(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
  child.stdout?.on('data', (d: Buffer) => process.stdout.write(`  | ${d}`))
  child.stderr?.on('data', (d: Buffer) => process.stderr.write(`  | ${d}`))
  children.push(child)
  return child
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((r) => child.once('exit', r))
  child.kill('SIGTERM')
  await exited
}

async function waitFor(url: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(url)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  throw new Error(`timed out waiting for ${url}`)
}

function studioEnv(apiUrl: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' }
  delete env.KB_API_URL
  if (apiUrl) env.KB_API_URL = apiUrl
  return env
}

const nextBin = 'node_modules/next/dist/bin/next'
const studio = `http://127.0.0.1:${STUDIO_PORT}`

/** Something on 4111 that counts requests, so "never falls back to the default" is observable. */
async function decoyOnDefaultPort() {
  let hits = 0
  const server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"decoy":true}')
  })
  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false))
    server.listen(DEFAULT_PORT, '127.0.0.1', () => resolve(true))
  })
  return { listening, hits: () => hits, close: () => new Promise((r) => server.close(r)) }
}

async function main() {
  const fixture = start(['fixture/server.ts'], { ...process.env, KB_FIXTURE_PORT: String(FIXTURE_PORT) })
  await waitFor(`http://127.0.0.1:${FIXTURE_PORT}/v1/kb/bases`)
  const decoy = await decoyOnDefaultPort()

  const pointed = start([nextBin, 'start', '-H', '127.0.0.1', '-p', String(STUDIO_PORT)], studioEnv(`http://127.0.0.1:${FIXTURE_PORT}`))
  await waitFor(`${studio}/`)
  for (const path of ['/v1/kb/bases', '/v1/kb/docs']) {
    const res = await fetch(`${studio}${path}`)
    const body = (await res.json().catch(() => null)) as { contract?: string; decoy?: boolean } | null
    check(`KB_API_URL=:${FIXTURE_PORT} GET ${path}`, res.status === 200 && typeof body?.contract === 'string', `status ${res.status}, contract ${body?.contract ?? (body?.decoy ? 'decoy on :4111' : 'none')}`)
  }
  const ready = await fetch(`${studio}/readyz`)
  check('KB_API_URL set GET /readyz', ready.status === 200, `status ${ready.status}`)
  await stop(pointed)

  // An event-stream upstream that holds its second event until the first has reached the client
  // through Studio. Buffering anywhere in between would hold the first event until the timeout.
  let release = () => {}
  const sse = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    const timer = setTimeout(() => res.end('data: late\n\n'), 5_000)
    release = () => {
      clearTimeout(timer)
      res.end('data: last\n\n')
    }
  })
  await new Promise<void>((r) => sse.listen(0, '127.0.0.1', r))
  const streaming = start([nextBin, 'start', '-H', '127.0.0.1', '-p', String(STUDIO_PORT)], studioEnv(`http://127.0.0.1:${(sse.address() as AddressInfo).port}`))
  await waitFor(`${studio}/healthz`)
  const t0 = Date.now()
  const stream = await fetch(`${studio}/v1/kb/events`, { headers: { accept: 'text/event-stream', 'accept-encoding': 'gzip, deflate, br' } })
  const reader = stream.body!.getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  const ms = Date.now() - t0
  release()
  await reader.cancel()
  check('GET /v1/kb/events streams unbuffered', first.startsWith('data: first') && ms < 4_000, `first event after ${ms} ms, content-type ${stream.headers.get('content-type')}, encoding ${stream.headers.get('content-encoding') ?? 'none'}`)
  await stop(streaming)
  sse.closeAllConnections()
  await new Promise((r) => sse.close(r))

  const unset = start([nextBin, 'start', '-H', '127.0.0.1', '-p', String(STUDIO_PORT)], studioEnv(undefined))
  await waitFor(`${studio}/`)
  const before = decoy.hits()
  const res = await fetch(`${studio}/v1/kb/bases`)
  check('KB_API_URL unset GET /v1/kb/bases', res.status === 503, `status ${res.status}`)
  if (decoy.listening) check('KB_API_URL unset never reaches :4111', decoy.hits() === before, `${decoy.hits() - before} request(s) on :4111`)
  else console.log(`SKIP  :4111 decoy — port ${DEFAULT_PORT} is taken by another process`)
  const health = await fetch(`${studio}/healthz`)
  check('KB_API_URL unset GET /healthz', health.status === 200, `status ${health.status}`)
  const notReady = await fetch(`${studio}/readyz`)
  check('KB_API_URL unset GET /readyz', notReady.status === 503, `status ${notReady.status}`)
  await stop(unset)

  await stop(fixture)
  await decoy.close()
}

main()
  .catch((e: unknown) => {
    failures++
    console.error(e)
  })
  .finally(async () => {
    await Promise.all(children.map(stop))
    console.log(failures === 0 ? 'runtime KB_API_URL: all checks passed' : `runtime KB_API_URL: ${failures} check(s) failed`)
    process.exit(failures === 0 ? 0 : 1)
  })
