'use client'

import { Disclosure } from '@archwayai/ui/ui'
import { useCallback, useState, useSyncExternalStore, type FormEvent } from 'react'
import { ErrorState, Loading, SlowRead } from '../components/States.tsx'
import { KbHttpError } from '../kb/client.ts'
import { StudioLink, useDocIndex, useAsync, useKb, useKbActions, useLiveStatus, usePods } from '../kb/context.tsx'
import { DAY0_KEY, EMPTY_DAY0, deriveDay0, parseDay0, type Day0StepId, type Day0Stored } from '../kb/day0.ts'
import type { KbIndexSummary } from '../kb/gaps.ts'
import { Button } from '@archwayai/ui/ui'
import { PageActions } from '@archwayai/ui/frame'
import { Check, Search } from 'lucide-react'
import { ConnectionCommand, ConnectSnippets, Snippet, runPodAction, type ActionResult } from './Pods.tsx'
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
  const [recall, setRecall] = useState<RecallState>(null)

  return (
    <div className="ks-page ks-pods ks-day0setup">
      <h1 className="ks-page__title">Set up Knowledge</h1>
      <PageActions title="Set up Knowledge" back={{ label: 'Collections', href: '/pods' }}>
        <StudioLink className="ks-setup-back" href="/pods">Back to Collections</StudioLink>
      </PageActions>
      <ol className="ks-day0setup__steps" data-testid="day0-steps" data-current={state.current}>
        {state.steps.map((s, i) => (
          <li key={s.id} className="ks-day0setup__step" data-testid={`day0-step-${s.id}`} data-done={s.done} data-open={open === s.id}>
            <button type="button" className="ks-day0setup__head" aria-label={s.label + (s.done && (s.id !== 'done' || open === 'done') ? ' completed' : '')} aria-expanded={open === s.id} onClick={() => setOpened(open === s.id ? null : s.id)}>
              <span className="ks-day0setup__num" aria-hidden="true">
                {s.done && (s.id === 'done' ? open === 'done' : open !== s.id) ? <Check size={14} /> : i + 1}
              </span>
              <span className="ks-day0setup__label">{s.label}</span>
              <span className="ks-visually-hidden">{s.done && s.id === 'connect' ? 'Marked here' : s.done && s.id === 'recall' ? 'Found earlier' : ''}</span>
            </button>
          </li>
        ))}
      </ol>
      <div className="ks-day0setup__body">
        {pods.status === 'loading' && <SlowRead onRetry={pods.reload} />}
        {index.status === 'loading' && <SlowRead onRetry={index.reload} />}
        {open === 'start' && <StartStep canManage={pods.status === 'ready' ? pods.data.can_manage : null} />}
        {pods.status === 'error' && <ErrorState title="Could not load collections" error={pods.error} onRetry={pods.reload} />}
        {index.status === 'error' && <ErrorState title="Could not load the index" error={index.error} onRetry={index.reload} />}
        {open === 'start' && <Disclosure summary="For developers">
          <div className="ks-card"><Snippet title="Start empty" description="Create a new place for documents and start the server." text={INIT_SNIPPET} testId="day0-init" /></div>
          <div className="ks-card"><Snippet title="Create a starter collection" description="A first collection with a page that says what belongs in it." text={STARTER_POD_SNIPPET} testId="day0-starter" /></div>
        </Disclosure>}
        {open === 'index' ? <IndexStep docCount={facts.docCount} onContinue={() => setOpened('connect')} /> : null}
        {open === 'connect' ? <ConnectStep connected={stored.connected} onConnected={() => { update({ connected: true }); setOpened(null) }} /> : null}
        {open === 'recall' ? <RecallStep state={recall} onContinue={() => setOpened('done')} setState={setRecall} onHit={() => { update({ recallHit: true }); setOpened('recall') }} /> : null}
        {open === 'done' ? <DoneStep facts={facts} stored={stored} complete={state.complete} recall={recall} onReset={() => { update(EMPTY_DAY0); setRecall(null); setOpened(null) }} /> : null}
      </div>
    </div>
  )
}

function StartStep({ canManage }: { canManage: boolean | null }) {
  return (
    <div className="ks-day0setup__paths">
      <section className="ks-card ks-day0setup__path">
        <div><h3>Add a folder you have</h3>
        <p>A Markdown or Obsidian folder on your Knowledge server.</p></div>
        {canManage ? <StudioLink className="ks-btn ks-btn--primary" href="/pods?add=1">Add folder</StudioLink> :
          canManage === null ? <Button disabled>Add folder</Button> : <p>Ask an operator to add the folder.</p>}
      </section>
    </div>
  )
}

function IndexStep({ docCount, onContinue }: { docCount: number | null; onContinue: () => void }) {
  const actions = useKbActions()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ActionResult<KbIndexSummary> | null>(null)
  const run = async () => {
    setBusy(true)
    setResult(await runPodAction(() => actions.reIndex(false)))
    setBusy(false)
  }
  const summary = result?.ok ? result.value : null
  return (
    <div className="ks-day0setup__index">
      <section className="ks-card">
        <h2>Read your documents</h2>
        <p className="ks-dim">{docCount !== null && `${docCount.toLocaleString()} documents in your view. `}This reads only what changed since last time.</p>
        {(summary || busy) && <dl className="ks-kpis ks-pods__summary" data-testid="index-summary" data-mode={summary?.mode}>
          {([['Checked', summary?.scanned], ['Added or updated', summary?.indexed], ['Held back', summary?.quarantined]] as const).map(([label, value]) =>
            <div className="ks-kpi" key={label}><dt className="ks-kpi__label">{label}</dt><dd className="ks-kpi__value">{busy ? '···' : value?.toLocaleString()}</dd></div>)}
        </dl>}
        {summary && <Disclosure summary="More figures">
          {summary.mode === 'full' ? 'Full rebuild' : 'Changes only'} · {summary.unchanged} unchanged · {summary.removed} removed · {summary.chunks} sections · {summary.elapsed_ms} ms
        </Disclosure>}
      </section>
      {summary && summary.quarantined > 0 && <p className="ks-notice ks-pods__row" data-tone="warning" data-testid="day0-quarantine">
        <strong>{summary.quarantined} {summary.quarantined === 1 ? 'file was' : 'files were'} held back.</strong> <span className="ks-muted">Health shows held-back files found through broken links.</span> <StudioLink className="ks-btn" href="/health?queue=broken-links">Open Health</StudioLink>
      </p>}
      <div className="ks-pods__row">
        {summary && <button className="ks-btn ks-btn--primary" disabled={busy} onClick={onContinue}>Continue</button>}
        <button type="button" className={summary ? 'ks-btn' : 'ks-btn ks-btn--primary'} disabled={busy} onClick={run} data-testid="day0-index">
          {busy ? 'Indexing…' : summary ? 'Run again' : 'Update index'}
        </button>
        {summary?.quarantined === 0 && <StudioLink href="/health">Health</StudioLink>}
      </div>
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
  const state = useAsync(() => client.connectSnippets(), 'connect')
  return (
    <div className="ks-day0setup__connect">
      {state.status === 'loading' ? <Loading onRetry={state.reload} label="Loading snippets…" /> : null}
      {state.status === 'ready' ? <ConnectSnippets data={state.data} /> : null}
      {state.status === 'error' ? (
        state.error instanceof KbHttpError && state.error.status === 403 ? (
          <>
            <p className="ks-notice" data-tone="warning">Ask an operator for the connection settings</p>
            <ConnectionCommand />
            <Snippet title="Add to AGENTS.md or CLAUDE.md" text={AGENTS_GUIDANCE} testId="day0-agents" />
          </>
        ) : (
          <ErrorState error={state.error} onRetry={state.reload} />
        )
      ) : null}
      <div className="ks-pods__row">
        <button type="button" className="ks-btn ks-btn--primary" disabled={connected} onClick={onConnected} data-testid="day0-mark-connected">
          {connected ? 'Marked as connected on this computer' : 'Mark as connected on this computer'}
        </button>
      </div>
    </div>
  )
}

type RecallState = { q: string; hit: { title: string; breadcrumb: string; snippet: string } | null } | { error: string } | null

function RecallStep({ state, setState, onHit, onContinue }: { onContinue: () => void; state: RecallState; setState: (s: RecallState) => void; onHit: () => void }) {
  const { client, setQuestion } = useKb()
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
      setState({ q, hit: top ? { title: top.title, breadcrumb: top.breadcrumb, snippet: top.snippet } : null })
      if (top) onHit()
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="ks-day0setup__recall">
      <p>Check a question with your own access.</p>
      <form className="ks-debug__query" onSubmit={submit} role="search">
        <label className="ks-visually-hidden" htmlFor="ks-day0-recall">
          Question
        </label>
        <div className="ks-question-input">
          {!(state && 'hit' in state && state.hit) && <Search size={14} aria-hidden />}
          <input id="ks-day0-recall" className="ks-input" type="search" value={query} placeholder="Ask what your agent would ask…" onChange={(e) => setQuery(e.target.value)} data-testid="day0-recall-query" />
        </div>
        <button type="submit" className={state && 'hit' in state && state.hit ? 'ks-btn' : 'ks-btn ks-btn--primary'} disabled={busy || !query.trim()} data-testid="day0-recall-run">
          {busy ? 'Searching…' : 'Check'}
        </button>
      </form>
      {state && 'error' in state ? (
        <p className="ks-notice" data-tone="danger" role="alert">
          {state.error}
        </p>
      ) : null}
      {state && 'q' in state ? (
        state.hit ? (
          <>
            <section className="ks-card" role="status" data-testid="day0-recall-hit">
              <h3>First result <span className="ks-found">Found</span></h3>
              <strong>{state.hit.breadcrumb?.replaceAll(' > ', ', ') || state.hit.title}</strong>
              <p>{state.hit.snippet}</p>
            </section>
            <div className="ks-pods__row">
              <button className="ks-btn ks-btn--primary" onClick={onContinue}>Continue</button>
              <StudioLink className="ks-btn" href="/retrieval" onClick={() => setQuestion(state.q)} data-testid="day0-recall-retrieval">Open in Search tests</StudioLink>
            </div>
          </>
        ) : (
          <>
            <section className="ks-card" role="status" data-testid="day0-recall-miss">
              <h3>First result</h3>No documents matched. Try other words or update the index.
            </section>
            <StudioLink href="/retrieval" onClick={() => setQuestion(state.q)}>› Open in Search tests</StudioLink>
          </>
        )
      ) : null}
    </div>
  )
}

const LIVE_TEXT = { connecting: 'Connecting', live: 'Live', indexing: 'Indexing', offline: 'Offline' } as const

function DoneStep({ facts, stored, complete, recall, onReset }: { facts: { pods: number | null; docCount: number | null }; stored: Day0Stored; complete: boolean; recall: RecallState; onReset: () => void }) {
  const { status } = useLiveStatus()
  return (
    <div className="ks-day0setup__done">
      <section className="ks-card">
        <div className="ks-pods__row">
          <h2>{complete ? 'Set up complete' : 'Set up in progress'}</h2>
          <p>
            <span className="ks-setup-status" data-status={status} data-testid="day0-live">
              <span className="ks-status-pill__dot" aria-hidden="true" />
              {status === 'live' ? 'Live updates' : LIVE_TEXT[status]}
            </span>
          </p>
        </div>
        <dl>
          <dt>Documents</dt><dd>{facts.docCount?.toLocaleString() ?? 'Not known'}</dd>
          <dt>Collections</dt><dd>{facts.pods?.toLocaleString() ?? 'Not known'}</dd>
          <dt>Marked as connected</dt><dd>{stored.connected ? 'On this computer' : 'Not marked'}</dd>
          <dt>First question</dt><dd>{stored.recallHit ? (recall && 'q' in recall && recall.hit ? recall.hit.title : 'A previous question found a result.') : 'Waiting for a result'}</dd>
        </dl>
      </section>
      {status === 'offline' && <p className="ks-notice" data-tone="warning"><strong>Live updates are offline</strong> <span className="ks-muted">Indexed documents are still available.</span></p>}
      <div className="ks-pods__row">
        <StudioLink href="/" className="ks-btn ks-btn--primary" data-testid="day0-open-home">
          Open Home
        </StudioLink>
        <button type="button" className="ks-btn" onClick={onReset}>
          Start the checklist again
        </button>
      </div>
    </div>
  )
}
