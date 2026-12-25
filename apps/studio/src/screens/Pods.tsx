'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { POD_KINDS, type PodKind } from '@archwayai/kb-contract'
import { Chip, ReadOnlyChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { ATTACH_INDEX_FAILED, KbHttpError, type KbClient } from '../kb/client.ts'
import { StudioLink, useKb, useKbActions, useLiveStatus, usePods } from '../kb/context.tsx'
import { copyText } from '../kb/clipboard.ts'
import type { KbConnectResponse, KbIndexSummary, KbPodAttachRequest, KbPodRow, KbPodsResponse } from '../kb/gaps.ts'
import { podLabel } from '../kb/pods.ts'
import { relativeTime } from '../kb/time.ts'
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

/** P2-3: the pod is in archway-kb.toml and mounted, but its first index failed. */
export const attachIndexFailedText = (reason: string) => `Attached, but the first index failed: ${reason}. The pod is mounted. Re-index or Detach.`

/** The server's own words for a refusal, so fail-closed messages reach the operator unchanged. */
export function podActionError(e: unknown): string {
  if (e instanceof KbHttpError) {
    if (e.status === 403) return `Only an operator can manage pods. ${e.message}`
    if (e.code === ATTACH_INDEX_FAILED) return attachIndexFailedText(e.message.replace(/\.+$/, ''))
    return e.message
  }
  return e instanceof Error ? e.message : String(e)
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string; code?: string }

export async function runPodAction<T>(action: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await action() }
  } catch (e) {
    return { ok: false, message: podActionError(e), ...(e instanceof KbHttpError ? { code: e.code } : {}) }
  }
}

/**
 * P2-1: before attaching, warn an operator whose principal names its pods that a pod outside that
 * list mounts but stays out of their own view. Null for a `*` principal or a listed slug.
 */
export function principalPodHint(principalPods: readonly string[] | null | undefined, slug: string): string | null {
  if (!principalPods) return null
  const s = slug.trim()
  if (!s) return `Note: your principal lists its pods (${principalPods.join(', ') || 'none'}). The slug comes from the pod's manifest; the pod won't appear in your view unless that slug is listed.`
  if (principalPods.includes(s)) return null
  return `Note: this pod will be mounted, but won't appear in your view until ${s} is added to your principal's pods list.`
}

/**
 * A `*` principal never sees a personal pod unless its slug is named, so attaching one
 * would silently leave it out of view. Null for any other kind or a principal that lists pods
 * (`principalPodHint` covers those).
 */
export function personalPodHint(principalPods: readonly string[] | null | undefined, kind: string | null | undefined): string | null {
  if (principalPods || kind !== 'personal') return null
  return "Note: your principal's pods are `*`, which covers every primary and shared pod but excludes personal pods. This pod won't appear in your view unless its slug is listed explicitly in your principal's pods."
}

export interface PodGroup {
  /** Null when every pod shares one group, so no header is drawn. */
  label: string | null
  pods: KbPodRow[]
}

/** Pods by `group`, groups alphabetical, ungrouped pods under General. */
export function groupPods(pods: readonly KbPodRow[]): PodGroup[] {
  const by = new Map<string, KbPodRow[]>()
  for (const p of pods) {
    const g = p.group?.trim() || 'General'
    by.set(g, [...(by.get(g) ?? []), p])
  }
  const groups = [...by].sort(([a], [b]) => a.localeCompare(b)).map(([label, rows]) => ({ label, pods: rows }))
  return groups.length === 1 ? [{ label: null, pods: groups[0]?.pods ?? [] }] : groups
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
      <p className="ks-eyebrow ks-eyebrow--quiet ks-pods__kind" data-testid="pod-kind" data-kind={pod.kind}>
        {pod.kind}
      </p>
      <header className="ks-pods__card-head">
        <h3 className="ks-pods__title">
          <StudioLink href={`/library?pod=${encodeURIComponent(pod.slug)}`} data-testid="pod-title">
            {podLabel(pod)}
          </StudioLink>
        </h3>
        <span className="ks-pods__count" data-metric>
          {pod.document_count.toLocaleString()}
          <span className="ks-pods__unit"> docs</span>
        </span>
      </header>
      <p className="ks-mono ks-dim ks-pods__slug">{pod.slug}</p>
      <div className="ks-chips">
        <Chip value={pod.external ? 'external' : 'local'} />
        {pod.read_only ? <ReadOnlyChip /> : null}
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

export function Snippet({ title, text, testId }: { title: string; text: string; testId: string }) {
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
  const pods = usePods()
  if (pods.status === 'loading') return <Loading label="Loading pods…" />
  if (pods.status === 'error') return <ErrorState error={pods.error} onRetry={pods.reload} />
  return <Pods data={pods.data} />
}

function Pods({ data }: { data: KbPodsResponse }) {
  const { client } = useKb()
  const actions = useKbActions()
  const detach = async (slug: string) => {
    const out = await runPodAction(() => actions.detachPod(slug))
    return out.ok ? null : out.message
  }
  const totals = data.pods.reduce((n, p) => n + p.document_count, 0)
  const groups = groupPods(data.pods)
  return (
    <div className="ks-page ks-pods">
      <div className="ks-pods__top">
        <h1 className="ks-page__title">Pods &amp; settings</h1>
        <StudioLink href="/pods/setup" className="ks-linkbtn" data-testid="day0-link">
          Day-0 setup guide →
        </StudioLink>
      </div>
      <p className="ks-page__dek">
        {data.is_hub ? 'This vault is a hub.' : 'This vault is a single pod.'} {data.pods.length.toLocaleString()} mounted pods hold {totals.toLocaleString()} documents.
        {data.can_manage ? '' : ' Only an operator can attach, detach or re-index.'}
      </p>

      {groups.map((g) => (
        <section key={g.label ?? 'all'} className="ks-pods__group" aria-label={g.label ? `${g.label} pods` : 'Mounted pods'} data-testid="pod-group" data-group={g.label ?? ''}>
          {g.label ? <h2 className="ks-section-label ks-pods__group-label">{g.label}</h2> : null}
          <div className="ks-pods__grid">
            {g.pods.map((p) => (
              <PodCard key={p.slug} pod={p} canManage={data.can_manage} onDetach={data.can_manage ? detach : undefined} />
            ))}
          </div>
        </section>
      ))}

      {data.can_manage ? (
        <div className="ks-pods__ops">
          <ReindexCard />
          <AttachCard principalPods={data.principal_pods} />
        </div>
      ) : null}

      <ConnectCard client={client} />
    </div>
  )
}

export function ReindexCard() {
  const actions = useKbActions()
  const { lastIndexedAt } = useLiveStatus()
  const [now] = useState(() => Date.now())
  const [busy, setBusy] = useState<'incremental' | 'full' | null>(null)
  const [result, setResult] = useState<ActionResult<KbIndexSummary> | null>(null)
  const run = async (full: boolean) => {
    setBusy(full ? 'full' : 'incremental')
    const out = await runPodAction(() => actions.reIndex(full))
    setBusy(null)
    setResult(out)
  }
  return (
    <section className="ks-card ks-pods__panel" aria-label="Re-index">
      <h2 className="ks-section-label">Re-index</h2>
      <p className="ks-muted" data-testid="last-indexed">
        Last indexed: {lastIndexedAt !== null ? relativeTime(lastIndexedAt, Math.max(now, lastIndexedAt)) : '—'}
      </p>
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

export function AttachCard({ principalPods, helper, onAttached }: { principalPods?: readonly string[] | null; helper?: string; onAttached?: () => void }) {
  const actions = useKbActions()
  const [form, setForm] = useState<AttachForm>(EMPTY_ATTACH_FORM)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'danger' | 'success' | 'warning'; text: string; testId?: string } | null>(null)
  const [attachedKind, setAttachedKind] = useState<string | null>(null)
  const hint = principalPodHint(principalPods, form.slug) ?? personalPodHint(principalPods, form.kind || attachedKind)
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
    const out = await runPodAction(() => actions.attachPod(built.body))
    setBusy(false)
    if (!out.ok) {
      setSummary(null)
      setAttachedKind(null)
      setMessage(out.code === ATTACH_INDEX_FAILED ? { tone: 'warning', text: out.message, testId: 'attach-index-failed' } : { tone: 'danger', text: out.message })
      return
    }
    setAttachedKind(out.value.pods.find((p) => p.slug === out.value.slug)?.kind ?? null)
    setMessage({ tone: 'success', text: `Attached ${out.value.slug}.` })
    setSummary(out.value.index)
    setForm(EMPTY_ATTACH_FORM)
    onAttached?.()
  }

  const field = (key: 'path' | 'slug' | 'subdir' | 'title' | 'description' | 'group', label: string, placeholder: string, mono = false) => (
    <label className="ks-pods__field">
      <span>{label}</span>
      <input className={mono ? 'ks-input ks-mono' : 'ks-input'} value={form[key]} placeholder={placeholder} onChange={(e) => set(key, e.target.value)} required={key === 'path'} data-testid={`attach-${key}`} />
    </label>
  )

  return (
    <section className="ks-card ks-pods__panel" aria-label="Attach a pod">
      <h2 className="ks-section-label">Attach a pod</h2>
      {helper ? <p className="ks-muted">{helper}</p> : null}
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
        {hint ? (
          <p className="ks-notice" role="note" data-testid="attach-principal-hint">
            {hint}
          </p>
        ) : null}
        <div className="ks-pods__row">
          <button type="submit" className="ks-btn ks-btn--primary" disabled={busy} data-testid="attach-submit">
            {busy ? 'Attaching…' : 'Attach'}
          </button>
        </div>
      </form>
      {message ? (
        <p className="ks-notice" data-tone={message.tone} role={message.tone === 'success' ? 'status' : 'alert'} data-testid={message.testId ?? 'attach-message'}>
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
    <section className="ks-card ks-pods__panel" id="connect" aria-label="Connect AI agents">
      <h2 className="ks-section-label">Connect AI agents</h2>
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
