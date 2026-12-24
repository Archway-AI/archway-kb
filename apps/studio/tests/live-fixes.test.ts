import { describe, expect, it } from 'vitest'
import { loadMoreProposals, type Resources } from '../src/kb/context.tsx'
import { INITIAL_LIVE, liveReducer } from '../src/kb/events.ts'
import { loadProposalPages, type Proposal } from '../src/kb/proposal-pages.ts'
import { createResourceStore } from '../src/kb/resources.ts'

describe('a local re-index', () => {
  it('records lastIndexedAt without claiming the stream is live', () => {
    const offline = liveReducer(liveReducer(INITIAL_LIVE, { type: 'open' }), { type: 'error' })
    expect(liveReducer(offline, { type: 'indexed', at: 7 })).toMatchObject({ status: 'offline', lastIndexedAt: 7 })
    expect(liveReducer(INITIAL_LIVE, { type: 'indexed', at: 8 })).toMatchObject({ status: 'connecting', lastIndexedAt: 8 })
    const live = liveReducer(INITIAL_LIVE, { type: 'open' })
    expect(liveReducer(live, { type: 'indexed', at: 9 })).toMatchObject({ status: 'live', lastIndexedAt: 9 })
  })
})

const proposal = (id: string, status: Proposal['status'] = 'open') => ({ id, status }) as Proposal

/** Two pages, `p1` then `p2`; `status` decides each proposal's status at the time of the call. */
function pagedClient(status: Map<string, Proposal['status']>) {
  const gates: Array<() => void> = []
  return {
    gates,
    listProposals: async ({ cursor }: { cursor?: string } = {}) => {
      if (cursor) await new Promise<void>((r) => gates.push(r))
      const ids = cursor ? ['c', 'd'] : ['a', 'b']
      return { proposals: ids.map((id) => proposal(id, status.get(id) ?? 'open')), next_cursor: cursor ? null : 'p2' }
    },
  }
}

describe('loadMoreProposals', () => {
  const setup = async () => {
    const status = new Map<string, Proposal['status']>()
    const client = pagedClient(status)
    const store = createResourceStore<Pick<Resources, 'proposals'>>({ proposals: (prev) => loadProposalPages(client as never, prev?.pages ?? 1) })
    store.ensure('proposals')
    await new Promise((r) => setTimeout(r, 0))
    return { status, client, store }
  }
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it('appends the next page when nothing else changed', async () => {
    const { client, store } = await setup()
    const done = loadMoreProposals(store, client as never)
    await settle()
    client.gates.shift()?.()
    await done
    expect(store.get('proposals').data).toMatchObject({ pages: 2, nextCursor: null })
    expect(store.get('proposals').data?.proposals.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('never puts a stale list back over a refresh that ran meanwhile', async () => {
    const { status, client, store } = await setup()
    const done = loadMoreProposals(store, client as never)
    await settle()
    // A live event: proposal `a` was accepted elsewhere, and the inbox refreshes.
    status.set('a', 'accepted')
    store.invalidate(['proposals'])
    client.gates.shift()?.()
    await done
    for (let i = 0; i < 5; i++) {
      await settle()
      client.gates.shift()?.()
    }
    const data = store.get('proposals').data
    expect(data?.proposals.find((p) => p.id === 'a')?.status).toBe('accepted')
    expect(data?.proposals.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(data?.pages).toBe(2)
  })
})

describe('new document rationale', () => {
  it('leaves room for the appended location within the contract limit', async () => {
    const { RATIONALE_LIMIT, rationaleMax } = await import('../src/screens/NewDocument.tsx')
    const uri = 'pod://archway/law/policies/holiday-freeze-window.md'
    const filed = `${'x'.repeat(rationaleMax(uri))}\n\nProposed location: ${uri}`
    expect(filed.length).toBeLessThanOrEqual(RATIONALE_LIMIT)
    expect(rationaleMax(null)).toBe(RATIONALE_LIMIT - 32)
  })
})
