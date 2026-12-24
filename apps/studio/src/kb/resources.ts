// A small shared cache for the resources several screens and the shell read at once. Each key has
// a version; invalidate() bumps it, and a key someone has asked for refetches straight away while
// its last good value stays on screen.

export interface ResourceSnapshot<T> {
  data: T | undefined
  error: Error | undefined
  loading: boolean
  /** Bumped by invalidate(). */
  version: number
  /** Epoch ms of the last successful load. */
  updatedAt: number | null
}

type Loaders<M> = { [K in keyof M]: (prev: M[K] | undefined) => Promise<M[K]> }

const EMPTY: ResourceSnapshot<never> = { data: undefined, error: undefined, loading: false, version: 0, updatedAt: null }

export function createResourceStore<M extends Record<string, unknown>>(loaders: Loaders<M>, now: () => number = () => Date.now()) {
  type K = keyof M & string
  const snaps = new Map<K, ResourceSnapshot<unknown>>()
  const loadedVersion = new Map<K, number>()
  const inflight = new Map<K, number>()
  const wanted = new Set<K>()
  const listeners = new Set<() => void>()

  const get = <Key extends K>(key: Key): ResourceSnapshot<M[Key]> => (snaps.get(key) ?? EMPTY) as ResourceSnapshot<M[Key]>
  const put = (key: K, next: Partial<ResourceSnapshot<unknown>>) => {
    snaps.set(key, { ...get(key), ...next })
    for (const l of [...listeners]) l()
  }

  function fetch(key: K) {
    const version = get(key).version
    if (inflight.get(key) === version) return
    inflight.set(key, version)
    put(key, { loading: true })
    const loader = loaders[key] as (prev: unknown) => Promise<unknown>
    let p: Promise<unknown>
    try {
      p = loader(get(key).data)
    } catch (e) {
      p = Promise.reject(e)
    }
    p.then(
      (data) => {
        if (get(key).version !== version) return
        inflight.delete(key)
        loadedVersion.set(key, version)
        put(key, { data, error: undefined, loading: false, updatedAt: now() })
      },
      (e: unknown) => {
        if (get(key).version !== version) return
        inflight.delete(key)
        loadedVersion.set(key, version)
        put(key, { error: e instanceof Error ? e : new Error(String(e)), loading: false })
      },
    )
  }

  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** Loads `key` unless the current version is loaded or loading. */
    ensure(key: K) {
      wanted.add(key)
      if (loadedVersion.get(key) !== get(key).version) fetch(key)
    },
    /** Marks keys stale. Keys a screen has asked for reload now; others load when next asked for. */
    invalidate(keys: readonly K[]) {
      for (const key of new Set(keys)) {
        put(key, { version: get(key).version + 1 })
        if (wanted.has(key)) fetch(key)
      }
    },
    refreshAll() {
      this.invalidate([...wanted])
    },
    /** Replaces a loaded value in place, e.g. after "Load more" or a decision the server confirmed. */
    set<Key extends K>(key: Key, update: (prev: M[Key] | undefined) => M[Key]) {
      put(key, { data: update(get(key).data), updatedAt: now() })
    },
  }
}

export type ResourceStore<M extends Record<string, unknown>> = ReturnType<typeof createResourceStore<M>>
