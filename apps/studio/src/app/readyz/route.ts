import { kbApiUrl } from '../../kb/proxy.ts'

export const dynamic = 'force-dynamic'

/** Ready once KB_API_URL names a server. It does not call that server. */
export function GET() {
  const ready = kbApiUrl() !== null
  return Response.json(ready ? { status: 'ready' } : { status: 'not_ready', reason: 'KB_API_URL is not set' }, {
    status: ready ? 200 : 503,
    headers: { 'cache-control': 'no-store' },
  })
}
