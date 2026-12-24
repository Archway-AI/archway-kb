// The server-side door from the browser to archway.kb.v1. KB_API_URL is read on every request, so a
// production build can point at any server when it starts, and fails closed when none is set.

const DEV_DEFAULT = 'http://127.0.0.1:4111'
const PREFIX = '/v1/kb/'
const REQUEST_HEADERS = ['accept', 'authorization', 'content-type', 'last-event-id']
const RESPONSE_HEADERS = ['content-type', 'retry-after']

type Env = Readonly<Record<string, string | undefined>>

/** The configured http(s) API origin, or null. Production never falls back to the dev default. */
export function kbApiUrl(env: Env = process.env): string | null {
  const raw = env.KB_API_URL?.trim() || (env.NODE_ENV === 'production' ? '' : DEV_DEFAULT)
  if (!URL.canParse(raw)) return null
  const { protocol } = new URL(raw)
  return protocol === 'http:' || protocol === 'https:' ? raw.replace(/\/+$/, '') : null
}

const kbError = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } })

/** Every segment after /v1/kb/ decodes to a plain name: no `.`, `..`, or embedded slash. */
function safePath(pathname: string): boolean {
  if (!pathname.startsWith(PREFIX)) return false
  return pathname
    .slice(PREFIX.length)
    .split('/')
    .every((raw) => {
      let s: string
      try {
        s = decodeURIComponent(raw)
      } catch {
        return false
      }
      return s !== '' && s !== '.' && s !== '..' && !/[/\\]/.test(s)
    })
}

export async function proxyKb(req: Request, env: Env = process.env): Promise<Response> {
  const base = kbApiUrl(env)
  if (!base) return kbError(503, 'kb_api_unconfigured', 'KB_API_URL is not set to an http(s) URL.')
  const { pathname, search } = new URL(req.url)
  if (!safePath(pathname)) return kbError(400, 'invalid_path', 'The path is not a knowledge API route.')

  const headers = new Headers()
  for (const name of REQUEST_HEADERS) {
    const value = req.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  let upstream: Response
  try {
    upstream = await fetch(`${base}${pathname}${search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      signal: req.signal,
    })
  } catch {
    return kbError(502, 'kb_api_unreachable', 'The knowledge API did not answer.')
  }

  const out = new Headers({ 'cache-control': 'no-store' })
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name)
    if (value !== null) out.set(name, value)
  }
  // Event streams must reach the browser as they are written: ask buffering proxies (nginx) not to hold them.
  if (upstream.headers.get('content-type')?.includes('text/event-stream')) out.set('x-accel-buffering', 'no')
  return new Response(upstream.body, { status: upstream.status, headers: out })
}
