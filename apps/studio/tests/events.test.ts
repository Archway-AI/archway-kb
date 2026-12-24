import { describe, expect, it } from 'vitest'
import { INITIAL_LIVE, backoffDelay, debounce, invalidationsFor, liveReducer, subscribeKbEvents, type EventSourceLike, type LiveAction } from '../src/kb/events.ts'

describe('live state', () => {
  it('moves connecting → live → offline → live', () => {
    let s = liveReducer(INITIAL_LIVE, { type: 'open' })
    expect(s.status).toBe('live')
    s = liveReducer(s, { type: 'error' })
    expect(s).toMatchObject({ status: 'offline', attempt: 1 })
    s = liveReducer(s, { type: 'open' })
    expect(s).toMatchObject({ status: 'live', attempt: 0 })
  })

  it('shows indexing until the index finishes and records when', () => {
    let s = liveReducer(liveReducer(INITIAL_LIVE, { type: 'open' }), { type: 'indexing', on: true })
    expect(s.status).toBe('indexing')
    s = liveReducer(s, { type: 'event', name: 'reindexed', at: 42 })
    expect(s).toMatchObject({ status: 'live', lastIndexedAt: 42 })
  })

  it('invalidates only what each event changes', () => {
    expect(invalidationsFor('proposal')).toEqual(['proposals'])
    expect(invalidationsFor('reindexed')).toEqual(['docIndex', 'bases', 'pods'])
  })

  it('backs off 1, 2, 4, 8 then 15 seconds', () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000])
  })
})

class FakeSource implements EventSourceLike {
  listeners = new Map<string, () => void>()
  closed = false
  addEventListener(type: string, l: () => void) {
    this.listeners.set(type, l)
  }
  close() {
    this.closed = true
  }
  fire(type: string) {
    this.listeners.get(type)?.()
  }
}

describe('subscribeKbEvents', () => {
  it('reports events, then reconnects with backoff after an error', () => {
    const sources: FakeSource[] = []
    const timers: { fn: () => void; ms: number }[] = []
    const actions: LiveAction[] = []
    const events: string[] = []
    const sub = subscribeKbEvents(
      '/v1/kb/events',
      { onStatus: (a) => actions.push(a), onEvent: (n) => events.push(n) },
      { create: () => (sources.push(new FakeSource()), sources[sources.length - 1] as FakeSource), setTimer: (fn, ms) => timers.push({ fn, ms }), clearTimer: () => {}, now: () => 7 },
    )
    sources[0]?.fire('open')
    sources[0]?.fire('proposal')
    expect(events).toEqual(['proposal'])
    sources[0]?.fire('error')
    expect(sources[0]?.closed).toBe(true)
    expect(timers[0]?.ms).toBe(1000)
    timers[0]?.fn()
    expect(sources).toHaveLength(2)
    // A late event from the closed source is ignored.
    sources[0]?.fire('reindexed')
    expect(events).toEqual(['proposal'])
    sub.close()
    expect(sources[1]?.closed).toBe(true)
    expect(actions.map((a) => a.type)).toEqual(['connecting', 'open', 'event', 'error', 'connecting'])
  })

  it('debounces a burst into one call', () => {
    let pending: (() => void) | null = null
    let calls = 0
    const run = debounce(() => calls++, 300, { setTimer: (fn) => ((pending = fn), 1), clearTimer: () => (pending = null) })
    run()
    run()
    run()
    ;(pending as (() => void) | null)?.()
    expect(calls).toBe(1)
  })
})
