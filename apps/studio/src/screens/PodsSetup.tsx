'use client'

import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import { ErrorState, Loading } from '../components/States.tsx'
import { KbHttpError } from '../kb/client.ts'
import { StudioLink, useDocIndex, useKb, useKbActions, useLiveStatus, usePods } from '../kb/context.tsx'
import { DAY0_KEY, EMPTY_DAY0, deriveDay0, parseDay0, type Day0StepId, type Day0Stored } from '../kb/day0.ts'
import type { KbConnectResponse, KbIndexSummary } from '../kb/gaps.ts'
import { AttachCard, ConnectSnippets, IndexSummaryView, Snippet, runPodAction, type ActionResult } from './Pods.tsx'
import './pods.css'

const listeners = new Set<() => void>()
const readStored = () => {
  try {
    return localStorage.getItem(DAY0_KEY)
  } catch {
    return null
  }
}
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  const onStorage = (e: StorageEvent) => e.key === DAY0_KEY && fn()
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(fn)
    window.removeEventListener('storage', onStorage)
  }
}

/** `localStorage['ks:day0']`, shared across tabs. */
function useDay0Stored(): [Day0Stored, (patch: Partial<Day0Stored>) => void] {
  const raw = useSyncExternalStore(subscribe, readStored, () => null)
  const stored = parseDay0(raw)
  const update = useCallback((patch: Partial<Day0Stored>) => {
    try {
      localStorage.setItem(DAY0_KEY, JSON.stringify({ ...parseDay0(readStored()), ...patch }))
    } catch {
      // Storage can be blocked; the step simply stays open.
    }
    for (const l of [...listeners]) l()
  }, [])
  return [stored, update]
}

export const INIT_SNIPPET = 'archway-kb init ~/my-vault --hub\ncd ~/my-vault && archway-kb serve --watch 30'
export const STARTER_POD_SNIPPET = 'archway-kb pod new acme ~/my-vault/acme --title "Acme"\narchway-kb index'
export const AGENTS_GUIDANCE = `## Knowledge base (archway-kb MCP)
- Before deciding or changing behaviour, call \`kb_context\` with the task and follow the law it returns.
- Use \`kb_search\` to find documents and \`kb_read\` to open one by id or \`pod://\` URI.
- Never edit knowledge files directly: propose changes with \`kb_propose_update\`.
`

export function PodsSetupScreen() {
  const pods = usePods()
  const index = useDocIndex()
  const [stored, update] = useDay0Stored()
  const facts = {
    pods: pods.status === 'ready' ? pods.data.pods.length : null,
    docCount: index.status === 'ready' ? index.data.rows.length : null,
  }
  const state = deriveDay0(facts, stored)
  const [opened, setOpened] = useState<Day0StepId | null>(null)
  const open = opened ?? state.current
  // Lifted so the answer stays on screen when a hit completes the checklist and Done opens.
  const [recall, setRecall] = useState<RecallState>(null)

  return (
    <div className="ks-page ks-pods ks-day0setup">
      <div className="ks-pods__top">
        <h1 className="ks-page__title">Day-0 setup</h1>
        <StudioLink href="/pods" className="ks-linkbtn">
          ← Pods &amp; settings
        </StudioLink>
      </div>
      <p className="ks-page__dek">Five steps from an empty hub to an agent that recalls your knowledge. Steps tick themselves off from what the server reports.</p>
      {pods.status === 'error' ? <ErrorState error={pods.error} onRetry={pods.reload} /> : null}

      <ol className="ks-day0setup__steps" data-testid="day0-steps" data-current={state.current}>
        {state.steps.map((s, i) => (
          <li key={s.id} className="ks-card ks-day0setup__step" data-testid={`day0-step-${s.id}`} data-done={s.done} data-open={open === s.id}>
            <button type="button" className="ks-day0setup__head" aria-expanded={open === s.id} onClick={() => setOpened(open === s.id ? null : s.id)}>
              <span className="ks-day0setup__num" aria-hidden="true">
                {s.done ? '✓' : i + 1}
              </span>
              <span className="ks-day0setup__label">{s.label}</span>
              <span className="ks-dim">{s.done ? 'Done' : s.id === state.current ? 'Next' : ''}</span>
            </button>
            {open === s.id ? (
              <div className="ks-day0setup__body">
                {s.id === 'start' ? <StartStep canManage={pods.status === 'ready' && pods.data.can_manage} principalPods={pods.status === 'ready' ? pods.data.principal_pods : null} /> : null}
                {s.id === 'index' ? <IndexStep docCount={facts.docCount} /> : null}
                {s.id === 'connect' ? <ConnectStep connected={stored.connected} onConnected={() => update({ connected: true })} /> : null}
                {s.id === 'recall' ? <RecallStep state={recall} setState={setRecall} onHit={() => update({ recallHit: true })} /> : null}
                {s.id === 'done' ? <DoneStep complete={state.complete} recall={recall} onReset={() => update(EMPTY_DAY0)} /> : null}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  )
}

function StartStep({ canManage, principalPods }: { canManage: boolean; principalPods: readonly string[] | null | undefined }) {
  return (
    <div className="ks-day0setup__paths">
      <section className="ks-day0setup__path" aria-label="Start empty">
        <h3 className="ks-section-label">Start empty</h3>
        <Snippet title="Create a hub and serve it" text={INIT_SNIPPET} testId="day0-init" />
      </section>
      <section className="ks-day0setup__path" aria-label="Attach an existing folder">
        <h3 className="ks-section-label">Attach an existing Markdown or Obsidian folder</h3>
        {canManage ? (
          <AttachCard principalPods={principalPods} helper="Enter a folder path on the server running archway-kb." />
        ) : (
          <p className="ks-notice">Only an operator can attach pods. Ask one to run <code>archway-kb pod attach &lt;path&gt;</code>.</p>
        )}
      </section>
      <section className="ks-day0setup__path" aria-label="Create a starter pod">
        <h3 className="ks-section-label">Create a starter pod</h3>
        <Snippet title="Scaffold a pod with a starter charter" text={STARTER_POD_SNIPPET} testId="day0-starter" />
      </section>
    </div>
  )
}

function IndexStep({ docCount }: { docCount: number | null }) {
  const actions = useKbActions()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ActionResult<KbIndexSummary> | null>(null)
  const run = async () => {
    setBusy(true)
    setResult(await runPodAction(() => actions.reIndex(false)))
    setBusy(false)
  }
  return (
    <div className="ks-day0setup__index">
      <p className="ks-muted">
        {docCount === null ? 'Loading the index…' : `${docCount.toLocaleString()} documents in your view.`} An incremental index reads only what changed since the last run.
      </p>
      <div className="ks-pods__row">
        <button type="button" className="ks-btn ks-btn--primary" disabled={busy} onClick={run} data-testid="day0-index">
          {busy ? 'Indexing…' : 'Run incremental index'}
        </button>
      </div>
      {result?.ok ? (
        <>
          <IndexSummaryView summary={result.value} />
          {result.value.quarantined > 0 ? (
            <p className="ks-notice" data-testid="day0-quarantine">
              {result.value.quarantined.toLocaleString()} file{result.value.quarantined === 1 ? ' was' : 's were'} quarantined and not loaded. Health lists them by reason code.
            </p>
          ) : null}
        </>
      ) : null}
      {result && !result.ok ? (
        <p className="ks-notice" data-tone="danger" role="alert">
          {result.message}
        </p>
      ) : null}
    </div>
  )
}

function ConnectStep({ connected, onConnected }: { connected: boolean; onConnected: () => void }) {
  const { client } = useKb()
  const [state, setState] = useState<{ data: KbConnectResponse } | { error: Error } | null>(null)
  useEffect(() => {
    client.connectSnippets().then(
      (data) => setState({ data }),
      (e: unknown) => setState({ error: e instanceof Error ? e : new Error(String(e)) }),
    )
  }, [client])
  return (
    <div className="ks-day0setup__connect">
      {!state ? <Loading label="Loading snippets…" /> : null}
      {state && 'data' in state ? <ConnectSnippets data={state.data} /> : null}
      {state && 'error' in state ? (
        state.error instanceof KbHttpError && state.error.status === 403 ? (
          <>
            <p className="ks-notice">Connection snippets are shown to operators. Ask one to run <code>archway-kb connect claude</code>, then paste this guidance into AGENTS.md:</p>
            <Snippet title="Add to AGENTS.md or CLAUDE.md" text={AGENTS_GUIDANCE} testId="day0-agents" />
          </>
        ) : (
          <ErrorState error={state.error} />
        )
      ) : null}
      <div className="ks-pods__row">
        <button type="button" className="ks-btn ks-btn--primary" disabled={connected} onClick={onConnected} data-testid="day0-mark-connected">
          {connected ? 'Marked connected' : 'Mark connected'}
        </button>
      </div>
    </div>
  )
}

type RecallState = { q: string; hit: { title: string; breadcrumb: string } | null } | { error: string } | null

function RecallStep({ state, setState, onHit }: { state: RecallState; setState: (s: RecallState) => void; onHit: () => void }) {
  const { client } = useKb()
  const [query, setQuery] = useState(state && 'q' in state ? state.q : '')
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const q = query.trim()
    if (!q) return
    setBusy(true)
    try {
      const out = await client.search({ query: q, limit: 5 })
      const top = out.hits[0]
      setState({ q, hit: top ? { title: top.title, breadcrumb: top.breadcrumb } : null })
      if (top) onHit()
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="ks-day0setup__recall">
      <form className="ks-debug__query" onSubmit={submit} role="search">
        <label className="ks-visually-hidden" htmlFor="ks-day0-recall">
          Question
        </label>
        <input id="ks-day0-recall" className="ks-input" type="search" value={query} placeholder="Ask what your agent would ask…" onChange={(e) => setQuery(e.target.value)} data-testid="day0-recall-query" />
        <button type="submit" className="ks-btn ks-btn--primary" disabled={busy} data-testid="day0-recall-run">
          {busy ? 'Searching…' : 'Check recall'}
        </button>
      </form>
      {state && 'error' in state ? (
        <p className="ks-notice" data-tone="danger" role="alert">
          {state.error}
        </p>
      ) : null}
      {state && 'q' in state ? (
        state.hit ? (
          <RecallHit q={state.q} hit={state.hit} />
        ) : (
          <p className="ks-notice" role="status" data-testid="day0-recall-miss">
            No hits for “{state.q}”. Try words from a document title, or index first.
          </p>
        )
      ) : null}
    </div>
  )
}

function RecallHit({ q, hit }: { q: string; hit: { title: string; breadcrumb: string } }) {
  return (
    <p className="ks-notice" data-tone="success" role="status" data-testid="day0-recall-hit">
      Your agent would get:{' '}
      <strong>
        {hit.title}
        {hit.breadcrumb ? ` › ${hit.breadcrumb}` : ''}
      </strong>{' '}
      (#1).{' '}
      <StudioLink href={`/retrieval?q=${encodeURIComponent(q)}`} data-testid="day0-recall-retrieval">
        Open in Retrieval
      </StudioLink>
    </p>
  )
}

const LIVE_TEXT = { connecting: 'Connecting', live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

function DoneStep({ complete, recall, onReset }: { complete: boolean; recall: RecallState; onReset: () => void }) {
  const { status } = useLiveStatus()
  return (
    <div className="ks-day0setup__done">
      {recall && 'q' in recall && recall.hit ? <RecallHit q={recall.q} hit={recall.hit} /> : null}
      <p>
        {complete ? 'Your hub is set up.' : 'Finish the steps above, then come back here.'}{' '}
        <span className="ks-status-pill" data-status={status} data-testid="day0-live">
          <span className="ks-status-pill__dot" aria-hidden="true" />
          {LIVE_TEXT[status]}
        </span>
      </p>
      <div className="ks-pods__row">
        <StudioLink href="/" className="ks-btn ks-btn--primary" data-testid="day0-open-home">
          Open Home
        </StudioLink>
        <button type="button" className="ks-btn" onClick={onReset}>
          Reset checklist
        </button>
      </div>
    </div>
  )
}
