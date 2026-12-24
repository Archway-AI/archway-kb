'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { POD_KINDS, type PodKind } from '@archwayai/kb-contract'
import { Chip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { KbHttpError, type KbClient } from '../kb/client.ts'
import { useKb } from '../kb/context.tsx'
import type { KbConnectResponse, KbIndexSummary, KbPodAttachRequest, KbPodRow, KbPodsResponse } from '../kb/gaps.ts'
import { podLabel } from '../kb/pods.ts'
import './pods.css'

export interface AttachForm {
  path: string
  slug: string
  subdir: string
  title: string
  description: string
  group: string
  kind: PodKind | ''
  read_only: boolean
}

export const EMPTY_ATTACH_FORM: AttachForm = { path: '', slug: '', subdir: '', title: '', description: '', group: '', kind: '', read_only: false }

/** The attach body: trimmed, with empty optional fields left out, since the server rejects unknown or blank ones. */
export function buildAttachPayload(form: AttachForm): { ok: true; body: KbPodAttachRequest } | { ok: false; message: string } {
  const path = form.path.trim()
  if (!path) return { ok: false, message: 'Enter the path of the pod repository on the server.' }
  const body: KbPodAttachRequest = { path }
  for (const key of ['slug', 'subdir', 'title', 'description', 'group'] as const) {
    const value = form[key].trim()
    if (value) body[key] = value
  }
  if (form.kind) body.kind = form.kind
  if (form.read_only) body.read_only = true
  return { ok: true, body }
}

/** The server's own words for a refusal, so fail-closed messages reach the operator unchanged. */
export function podActionError(e: unknown): string {
  if (e instanceof KbHttpError) {
    if (e.status === 403) return `Only an operator can manage pods. ${e.message}`
    return e.message
  }
  return e instanceof Error ? e.message : String(e)
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string }

export async function runPodAction<T>(action: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await action() }
  } catch (e) {
    return { ok: false, message: podActionError(e) }
  }
}

export const CONNECT_TABS = [
  { id: 'claude', label: 'Claude Code', where: 'Add to .mcp.json in your project', key: 'claude_json' },
  { id: 'codex', label: 'Codex', where: 'Paste into your Codex config.toml', key: 'codex_toml' },
  { id: 'cursor', label: 'Cursor', where: 'Add to .cursor/mcp.json in your project', key: 'cursor_json' },
] as const
export type ConnectTab = (typeof CONNECT_TABS)[number]['id']

export function connectSnippet(data: KbConnectResponse, tab: ConnectTab): { where: string; text: string } {
  const t = CONNECT_TABS.find((x) => x.id === tab) ?? CONNECT_TABS[0]
  return { where: t.where, text: data[t.key] }
}

interface ClipboardEnv {
  navigator?: { clipboard?: { writeText: (text: string) => Promise<void> } }
  document?: Document
}

/** navigator.clipboard when the page may use it, else a hidden textarea and execCommand. */
export async function copyText(text: string, env: ClipboardEnv = globalThis as ClipboardEnv): Promise<boolean> {
  try {
    if (env.navigator?.clipboard) {
      await env.navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Permission denied or insecure context: fall through to execCommand.
  }
  const doc = env.document
  if (!doc) return false
  const area = doc.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  doc.body.appendChild(area)
  area.select()
  try {
    return doc.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}

const SUMMARY_FIELDS = ['scanned', 'indexed', 'unchanged', 'removed', 'quarantined', 'chunks'] as const

export function IndexSummaryView({ summary }: { summary: KbIndexSummary }) {
  return (
    <dl className="ks-kpis ks-pods__summary" data-testid="index-summary" data-mode={summary.mode}>
      <div className="ks-kpi">
        <dt className="ks-kpi__label">Mode</dt>
        <dd className="ks-kpi__value ks-pods__mode">{summary.mode}</dd>
      </div>
      {SUMMARY_FIELDS.map((f) => (
        <div key={f} className="ks-kpi">
          <dt className="ks-kpi__label">{f}</dt>
          <dd className="ks-kpi__value">{summary[f].toLocaleString()}</dd>
        </div>
      ))}
      <div className="ks-kpi">
        <dt className="ks-kpi__label">Elapsed</dt>
        <dd className="ks-kpi__value">
          {summary.elapsed_ms.toLocaleString()}
          <span className="ks-pods__unit"> ms</span>
        </dd>
      </div>
    </dl>
  )
}

export function PodCard({ pod, canManage, onDetach }: { pod: KbPodRow; canManage: boolean; onDetach?: (slug: string) => Promise<string | null> }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const detach = async () => {
    if (!onDetach) return
    setBusy(true)
    const message = await onDetach(pod.slug)
    setBusy(false)
    setError(message)
    if (message) setConfirming(false)
  }
  return (
    <article className="ks-card ks-pods__card" data-testid="pod" data-slug={pod.slug} data-external={pod.external}>
      <header className="ks-pods__card-head">
        <h3 className="ks-pods__title">{podLabel(pod)}</h3>
        <span className="ks-pods__count" data-metric>
          {pod.document_count.toLocaleString()}
          <span className="ks-pods__unit"> docs</span>
        </span>
      </header>
      <p className="ks-mono ks-dim ks-pods__slug">{pod.slug}</p>
      <div className="ks-chips">
        <Chip label="kind" value={pod.kind} tone={pod.kind === 'primary' ? 'accent' : pod.kind === 'personal' ? 'warning' : 'neutral'} />
        <Chip value={pod.external ? 'external' : 'local'} tone={pod.external ? 'info' : 'neutral'} />
        {pod.read_only ? <Chip value="read-only" tone="warning" /> : null}
      </div>
      {pod.description ? <p className="ks-pods__description">{pod.description}</p> : null}
      {pod.path ? (
        <dl className="ks-pods__paths">
          <div>
            <dt>path</dt>
            <dd className="ks-mono">{pod.path}</dd>
          </div>
          {pod.subdir ? (
            <div>
              <dt>subdir</dt>
              <dd className="ks-mono">{pod.subdir}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {canManage && pod.external && onDetach ? (
        <div className="ks-pods__detach">
          {confirming ? (
            <>
              <span className="ks-muted">Detach {pod.slug}? Its index rows are pruned; the repository is untouched.</span>
              <button type="button" className="ks-btn ks-pods__danger" disabled={busy} onClick={detach} data-testid="detach-confirm">
                Detach
              </button>
              <button type="button" className="ks-btn" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ks-btn"
              onClick={() => {
                setError(null)
                setConfirming(true)
              }}
              data-testid="detach"
            >
              Detach…
            </button>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="ks-notice" data-tone="danger" role="alert" data-testid="detach-error">
          {error}
        </p>
      ) : null}
    </article>
  )
}

export function ConnectSnippets({ data }: { data: KbConnectResponse }) {
  const [tab, setTab] = useState<ConnectTab>('claude')
  const snippet = connectSnippet(data, tab)
  return (
    <div className="ks-pods__connect" data-testid="connect-snippets" data-tab={tab}>
      <div className="ks-tabs" role="tablist" aria-label="MCP client">
        {CONNECT_TABS.map((t) => (
          <button key={t.id} type="button" role="tab" className="ks-tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} data-testid={`connect-${t.id}`}>
            {t.label}
          </button>
        ))}
      </div>
      <Snippet title={snippet.where} text={snippet.text} testId="connect-config" />
      <Snippet title="Add to AGENTS.md or CLAUDE.md" text={data.agents_snippet} testId="connect-agents" />
    </div>
  )
}

function Snippet({ title, text, testId }: { title: string; text: string; testId: string }) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  const copy = async () => setCopied((await copyText(text)) ? 'ok' : 'failed')
  return (
    <div className="ks-pods__snippet">
      <div className="ks-pods__snippet-head">
        <span className="ks-muted">{title}</span>
        <button type="button" className="ks-btn" onClick={copy} data-testid={`${testId}-copy`}>
          {copied === 'ok' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="ks-pods__pre" data-testid={testId}>
        {text}
      </pre>
      {copied === 'failed' ? (
        <p className="ks-notice" role="status">
          Couldn&apos;t reach the clipboard. Select the text and copy it.
        </p>
      ) : null}
    </div>
  )
}

export function PodsScreen() {
  const { client } = useKb()
  const [state, setState] = useState<{ data: KbPodsResponse } | { error: Error } | null>(null)
  const load = useCallback(
    () =>
      client.listPods().then(
        (data) => setState({ data }),
        (e: unknown) => setState({ error: e instanceof Error ? e : new Error(String(e)) }),
      ),
    [client],
  )
  useEffect(() => {
    load()
  }, [load])

  if (!state) return <Loading label="Loading pods…" />
  if ('error' in state)
    return (
      <ErrorState
        error={state.error}
        onRetry={() => {
          setState(null)
          load()
        }}
      />
    )
  return <Pods data={state.data} client={client} onPods={(pods) => setState({ data: { ...state.data, pods } })} reload={load} />
}

function Pods({ data, client, onPods, reload }: { data: KbPodsResponse; client: KbClient; onPods: (pods: KbPodRow[]) => void; reload: () => void }) {
  const detach = async (slug: string) => {
    const out = await runPodAction(() => client.detachPod(slug))
    if (!out.ok) return out.message
    onPods(out.value.pods)
    return null
  }
  const totals = data.pods.reduce((n, p) => n + p.document_count, 0)
  return (
    <div className="ks-page ks-pods">
      <h1 className="ks-page__title">Pods</h1>
      <p className="ks-page__dek">
        {data.is_hub ? 'This vault is a hub.' : 'This vault is a single pod.'} {data.pods.length.toLocaleString()} mounted pods hold {totals.toLocaleString()} documents.
        {data.can_manage ? '' : ' Only an operator can attach, detach or re-index.'}
      </p>

      <section className="ks-pods__grid" aria-label="Mounted pods">
        {data.pods.map((p) => (
          <PodCard key={p.slug} pod={p} canManage={data.can_manage} onDetach={data.can_manage ? detach : undefined} />
        ))}
      </section>

      {data.can_manage ? (
        <div className="ks-pods__ops">
          <ReindexCard client={client} onDone={reload} />
          <AttachCard client={client} onAttached={onPods} />
        </div>
      ) : null}

      <ConnectCard client={client} />
    </div>
  )
}

function ReindexCard({ client, onDone }: { client: KbClient; onDone: () => void }) {
  const [busy, setBusy] = useState<'incremental' | 'full' | null>(null)
  const [result, setResult] = useState<ActionResult<KbIndexSummary> | null>(null)
  const run = async (full: boolean) => {
    setBusy(full ? 'full' : 'incremental')
    const out = await runPodAction(() => client.triggerIndex(full))
    setBusy(null)
    setResult(out.ok ? { ok: true, value: out.value } : out)
    if (out.ok) onDone()
  }
  return (
    <section className="ks-card ks-pods__panel" aria-label="Re-index">
      <h2 className="ks-card__title">Re-index</h2>
      <p className="ks-dim">Incremental diffs each pod against the commit it last indexed. Full rebuild rescans every file.</p>
      <div className="ks-pods__row">
        <button type="button" className="ks-btn ks-btn--primary" disabled={busy !== null} onClick={() => run(false)} data-testid="reindex-incremental">
          {busy === 'incremental' ? 'Indexing…' : 'Incremental'}
        </button>
        <button type="button" className="ks-btn" disabled={busy !== null} onClick={() => run(true)} data-testid="reindex-full">
          {busy === 'full' ? 'Rebuilding…' : 'Full rebuild'}
        </button>
      </div>
      {result?.ok ? <IndexSummaryView summary={result.value} /> : null}
      {result && !result.ok ? (
        <p className="ks-notice" data-tone="danger" role="alert">
          {result.message}
        </p>
      ) : null}
    </section>
  )
}

function AttachCard({ client, onAttached }: { client: KbClient; onAttached: (pods: KbPodRow[]) => void }) {
  const [form, setForm] = useState<AttachForm>(EMPTY_ATTACH_FORM)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null)
  const [summary, setSummary] = useState<KbIndexSummary | null>(null)
  const set = <K extends keyof AttachForm>(key: K, value: AttachForm[K]) => setForm((f) => ({ ...f, [key]: value }))

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const built = buildAttachPayload(form)
    if (!built.ok) {
      setMessage({ tone: 'danger', text: built.message })
      return
    }
    setBusy(true)
    const out = await runPodAction(() => client.attachPod(built.body))
    setBusy(false)
    if (!out.ok) {
      setSummary(null)
      setMessage({ tone: 'danger', text: out.message })
      return
    }
    setMessage({ tone: 'success', text: `Attached ${out.value.slug}.` })
    setSummary(out.value.index)
    setForm(EMPTY_ATTACH_FORM)
    onAttached(out.value.pods)
  }

  const field = (key: 'path' | 'slug' | 'subdir' | 'title' | 'description' | 'group', label: string, placeholder: string, mono = false) => (
    <label className="ks-pods__field">
      <span>{label}</span>
      <input className={mono ? 'ks-input ks-mono' : 'ks-input'} value={form[key]} placeholder={placeholder} onChange={(e) => set(key, e.target.value)} required={key === 'path'} data-testid={`attach-${key}`} />
    </label>
  )

  return (
    <section className="ks-card ks-pods__panel" aria-label="Attach a pod">
      <h2 className="ks-card__title">Attach a pod</h2>
      <form className="ks-pods__form" onSubmit={submit} noValidate>
        {field('path', 'Path', '/srv/pods/globex-site', true)}
        {field('subdir', 'Subdir (optional)', 'kb', true)}
        {field('slug', 'Slug (optional)', 'from the pod manifest', true)}
        {field('title', 'Title (optional)', 'from the pod manifest')}
        {field('group', 'Group (optional)', 'Clients')}
        {field('description', 'Description (optional)', 'from the pod manifest')}
        <label className="ks-pods__field">
          <span>Kind</span>
          <select className="ks-select" value={form.kind} onChange={(e) => set('kind', e.target.value as PodKind | '')} data-testid="attach-kind">
            <option value="">Inferred from slug</option>
            {POD_KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <label className="ks-pods__check">
          <input type="checkbox" checked={form.read_only} onChange={(e) => set('read_only', e.target.checked)} data-testid="attach-read-only" />
          <span>Read-only: refuse proposals and renames that would write here</span>
        </label>
        <div className="ks-pods__row">
          <button type="submit" className="ks-btn ks-btn--primary" disabled={busy} data-testid="attach-submit">
            {busy ? 'Attaching…' : 'Attach'}
          </button>
        </div>
      </form>
      {message ? (
        <p className="ks-notice" data-tone={message.tone} role={message.tone === 'danger' ? 'alert' : 'status'} data-testid="attach-message">
          {message.text}
        </p>
      ) : null}
      {summary ? <IndexSummaryView summary={summary} /> : null}
    </section>
  )
}

function ConnectCard({ client }: { client: KbClient }) {
  const [state, setState] = useState<{ data: KbConnectResponse } | { error: Error } | null>(null)
  useEffect(() => {
    client.connectSnippets().then(
      (data) => setState({ data }),
      (e: unknown) => setState({ error: e instanceof Error ? e : new Error(String(e)) }),
    )
  }, [client])
  return (
    <section className="ks-card ks-pods__panel" aria-label="Connect AI agents">
      <h2 className="ks-card__title">Connect AI agents</h2>
      {!state ? <Loading label="Loading snippets…" /> : null}
      {state && 'data' in state ? <ConnectSnippets data={state.data} /> : null}
      {state && 'error' in state ? (
        state.error instanceof KbHttpError && state.error.status === 403 ? (
          <p className="ks-notice" data-testid="connect-forbidden">
            Connection snippets are shown to operators. Ask one to run <code>archway-kb connect claude</code> for you.
          </p>
        ) : (
          <ErrorState error={state.error} />
        )
      ) : null}
    </section>
  )
}
