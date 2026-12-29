// pnpm dev:demo: the synthetic archway.kb.v1 fixture on :4111 plus Studio on 127.0.0.1:4110.
// KB_FIXTURE_PORT and STUDIO_PORT move either one.
// `--prod` serves the production build (run `pnpm build` first). Ctrl-C stops both.
import { spawn, type ChildProcess } from 'node:child_process'

const prod = process.argv.includes('--prod')
const fixturePort = process.env.KB_FIXTURE_PORT ?? '4111'
const studioPort = process.env.STUDIO_PORT ?? '4110'
const env = { ...process.env, KB_STUDIO_DEMO: process.env.KB_API_URL ? '0' : '1', KB_FIXTURE_PORT: fixturePort, KB_API_URL: process.env.KB_API_URL ?? `http://127.0.0.1:${fixturePort}` }

const children: ChildProcess[] = [
  spawn(process.execPath, ['fixture/server.ts'], { stdio: 'inherit', env }),
  spawn('pnpm', ['exec', 'next', prod ? 'start' : 'dev', '-H', '127.0.0.1', '-p', studioPort], { stdio: 'inherit', env }),
]

let stopping = false
function stop(code: number) {
  if (stopping) return
  stopping = true
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM')
  process.exitCode = code
}

for (const c of children) c.on('exit', (code) => stop(code ?? 0))
process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))
