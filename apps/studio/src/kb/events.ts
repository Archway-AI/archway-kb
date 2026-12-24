// Live updates from `GET /v1/kb/events` (text/event-stream). The server sends named events with an
// empty JSON body: `proposal` when one is filed or decided, `reindexed` after an index run.

export type LiveStatus = 'connecting' | 'live' | 'indexing' | 'offline'
export type KbEventName = 'proposal' | 'reindexed'
export const KB_EVENT_NAMES: readonly KbEventName[] = ['proposal', 'reindexed']

/** Shared resources a live event makes stale. */
export type ResourceKey = 'docIndex' | 'bases' | 'pods' | 'proposals'

export function invalidationsFor(event: KbEventName): ResourceKey[] {
  return event === 'proposal' ? ['proposals'] : ['docIndex', 'bases', 'pods']
}

export interface LiveState {
  status: LiveStatus
  /** Failed connection attempts since the last successful open. */
  attempt: number
  /** Last `reindexed` event or local re-index, as epoch ms. */
  lastIndexedAt: number | null
}

export type LiveAction =
  | { type: 'connecting' }
  | { type: 'open' }
  | { type: 'error' }
  | { type: 'indexing'; on: boolean }
  | { type: 'event'; name: KbEventName; at: number }
  /** A re-index this tab ran itself: records when, but says nothing about the stream. */
  | { type: 'indexed'; at: number }

export const INITIAL_LIVE: LiveState = { status: 'connecting', attempt: 0, lastIndexedAt: null }

export function liveReducer(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case 'connecting':
      return state.status === 'connecting' ? state : { ...state, status: 'connecting' }
    case 'open':
      return { ...state, status: state.status === 'indexing' ? 'indexing' : 'live', attempt: 0 }
    case 'error':
      return { ...state, status: 'offline', attempt: state.attempt + 1 }
    case 'indexing':
      if (action.on) return { ...state, status: 'indexing' }
      return state.status === 'indexing' ? { ...state, status: 'live' } : state
    case 'event':
      if (action.name !== 'reindexed') return state.status === 'offline' ? state : { ...state, status: state.status === 'connecting' ? 'live' : state.status }
      return { ...state, status: 'live', lastIndexedAt: action.at }
    case 'indexed':
      return { ...state, lastIndexedAt: action.at }
  }
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const

/** 1s, 2s, 4s, 8s, then 15s for every later attempt. `attempt` counts from 1. */
export function backoffDelay(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 1), BACKOFF_MS.length) - 1] ?? 15000
}

/** The subset of the browser EventSource this module uses, so tests can drive it. */
export interface EventSourceLike {
  addEventListener(type: string, listener: () => void): void
  close(): void
}

export interface KbEventHandlers {
  onStatus: (action: LiveAction) => void
  onEvent: (name: KbEventName) => void
}

export interface KbEventDeps {
  create: (url: string) => EventSourceLike
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (id: unknown) => void
  now: () => number
}

const browserDeps = (): KbEventDeps => ({
  create: (url) => new EventSource(url),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
})

/**
 * Opens the stream and keeps it open: on an error it closes the source and reconnects after
 * backoffDelay(attempt). `retry()` reconnects now. `close()` stops for good.
 */
export function subscribeKbEvents(url: string, handlers: KbEventHandlers, deps: KbEventDeps = browserDeps()) {
  let source: EventSourceLike | null = null
  let timer: unknown = null
  let attempt = 0
  let closed = false

  const connect = () => {
    if (closed) return
    timer = null
    handlers.onStatus({ type: 'connecting' })
    let es: EventSourceLike
    try {
      es = deps.create(url)
    } catch {
      fail()
      return
    }
    source = es
    es.addEventListener('open', () => {
      if (source !== es) return
      attempt = 0
      handlers.onStatus({ type: 'open' })
    })
    es.addEventListener('error', () => {
      if (source !== es) return
      fail()
    })
    for (const name of KB_EVENT_NAMES) {
      es.addEventListener(name, () => {
        if (source !== es) return
        handlers.onStatus({ type: 'event', name, at: deps.now() })
        handlers.onEvent(name)
      })
    }
  }

  function fail() {
    source?.close()
    source = null
    attempt++
    handlers.onStatus({ type: 'error' })
    if (!closed) timer = deps.setTimer(connect, backoffDelay(attempt))
  }

  connect()

  return {
    retry() {
      if (closed) return
      if (timer !== null) deps.clearTimer(timer)
      source?.close()
      source = null
      connect()
    },
    close() {
      closed = true
      if (timer !== null) deps.clearTimer(timer)
      source?.close()
      source = null
    },
  }
}

/** Collapses a burst of calls into one, `ms` after the last. */
export function debounce(fn: () => void, ms: number, deps: Pick<KbEventDeps, 'setTimer' | 'clearTimer'> = browserDeps()) {
  let timer: unknown = null
  const run = () => {
    if (timer !== null) deps.clearTimer(timer)
    timer = deps.setTimer(() => {
      timer = null
      fn()
    }, ms)
  }
  run.cancel = () => {
    if (timer !== null) deps.clearTimer(timer)
    timer = null
  }
  return run
}
