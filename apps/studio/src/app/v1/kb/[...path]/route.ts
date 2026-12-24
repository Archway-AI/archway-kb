import { proxyKb } from '../../../../kb/proxy.ts'

export const dynamic = 'force-dynamic'

const handle = (req: Request) => proxyKb(req)

export { handle as DELETE, handle as GET, handle as PATCH, handle as POST, handle as PUT }
