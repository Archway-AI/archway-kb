'use client'
import { Badge, Disclosure, Checkbox } from '@archwayai/ui/ui'
import { PageActions } from '@archwayai/ui/frame'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { SelectField, Dialog, DialogTrigger, DialogContent, DialogDescription, DialogFooter, DialogTitle, Button } from '@archwayai/ui/ui'
import { DraftGuard } from '../components/DraftGuard.tsx'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { POD_KINDS, type PodKind } from '@archwayai/kb-contract'
import { ReadOnlyChip } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { ATTACH_INDEX_FAILED, KbHttpError, type KbClient } from '../kb/client.ts'
import { StudioLink, useStudioLocation, useAsync, useKb, useKbActions, useLiveStatus, usePods } from '../kb/context.tsx'
import { useStudioNavigation, withQuery } from '../kb/navigation.tsx'
import { copyText } from '../kb/clipboard.ts'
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
  if (!path) return { ok: false, message: 'Enter the folder on your server.' }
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
export const attachIndexFailedText = (reason: string) => `Folder attached. First index failed. You can update the index in Collections. ${reason === 'Request unavailable' ? '' : reason}`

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
  if (!s) return `Your account lists these collections (${principalPods.join(', ') || 'none'}). The folder supplies the address name. The collection appears only if that name is listed.`
  if (principalPods.includes(s)) return null
  return `You can add this collection. To see it, your account must list ${s}.`
}

/**
 * A `*` principal never sees a personal pod unless its slug is named, so attaching one
 * would silently leave it out of view. Null for any other kind or a principal that lists pods
 * (`principalPodHint` covers those).
 */
export function personalPodHint(principalPods: readonly string[] | null | undefined, kind: string | null | undefined): string | null {
  if (principalPods || kind !== 'personal') return null
  return "Access to all shared and primary collections excludes personal collections. To see this collection, its address name must be listed explicitly for your account."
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


const SUMMARY_FIELDS = { scanned: 'Checked', indexed: 'Updated', unchanged: 'Unchanged', removed: 'Removed', quarantined: 'Held back', chunks: 'Sections' } as const
const KIND_LABEL = { primary: 'Main', shared: 'Shared', personal: 'Personal' }

export function IndexSummaryView({ summary, showDetails = true }: { summary: KbIndexSummary; showDetails?: boolean }) {
  return (
    <>
      <dl className="ks-kpis ks-pods__summary" data-testid="index-summary" data-mode={summary.mode}>
        {(Object.keys(SUMMARY_FIELDS) as (keyof typeof SUMMARY_FIELDS)[]).filter(f => f !== 'chunks').map((f) => (
          <div key={f} className="ks-kpi">
            <dt className="ks-kpi__label">{SUMMARY_FIELDS[f]}</dt>
            <dd className="ks-kpi__value">{summary[f].toLocaleString()}</dd>
          </div>
        ))}
        <div className="ks-kpi">
          <dt className="ks-kpi__label">Took</dt>
          <dd className="ks-kpi__value">
            {summary.elapsed_ms >= 1000 ? (summary.elapsed_ms / 1000).toLocaleString() : summary.elapsed_ms.toLocaleString()}
            <span className="ks-pods__unit">{summary.elapsed_ms >= 1000 ? ' s' : ' ms'}</span>
          </dd>
        </div>
      </dl>
      {summary.quarantined > 0 && (
        <p className="ks-notice" data-tone="warning" data-testid="day0-quarantine">
          <span>
            {summary.quarantined.toLocaleString()} file{summary.quarantined === 1 ? ' was' : 's were'} held back and not loaded (quarantined).{' '}
            <StudioLink href="/health?queue=broken-links">Health</StudioLink> lists held-back files found through broken links.
          </span>
        </p>
      )}
      {showDetails && <Disclosure summary="For developers"><IndexDetails summary={summary} /></Disclosure>}
    </>
  )
}

export function PodCard({ pod, canManage, onDetach, onFailure }: { onFailure?: (message: string | null) => void; pod: KbPodRow; canManage: boolean; onDetach?: (slug: string) => Promise<string | null> }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const detach = async () => {
    if (!onDetach || busy || !pod.external || !canManage) return
    setBusy(true)
    const message = await onDetach(pod.slug)
    setBusy(false)
    onFailure?.(message)
    setConfirming(false)
  }
  return (
    <>
      <tr className="ks-pods__card" data-testid="pod" data-slug={pod.slug} data-external={pod.external}>
        <th scope="row">
          <h3 className="ks-pods__title">
            <StudioLink href={`/library?pod=${encodeURIComponent(pod.slug)}`} title={podLabel(pod)} data-testid="pod-title">{podLabel(pod)}</StudioLink>
          </h3>
          {pod.description && <p className="ks-pods__description">{pod.description}</p>}
        </th>
        <td data-label="Documents" className="ks-num" data-metric>{pod.document_count.toLocaleString()}</td>
        <td data-label="Changes">{pod.read_only ? <ReadOnlyChip /> : <Badge tone="ok">Can be suggested</Badge>}</td>
        <td data-label="Kind and folder" data-testid="pod-kind" data-kind={pod.kind}>
          {KIND_LABEL[pod.kind]} · {pod.external ? 'Linked folder' : 'Local folder'}
        </td>
        <td>
          <div className="ks-pods__actions">
            {canManage && pod.external && onDetach ? (
              <div className="ks-pods__detach">
                <Dialog open={confirming} onOpenChange={value => {
                  if (busy) return
                  if (value) onFailure?.(null)
                  setConfirming(value)
                }}>
                  <DialogTrigger className="ks-btn" data-testid="detach">Detach</DialogTrigger>
                  <DialogContent>
                    <DialogTitle>Detach {podLabel(pod)}?</DialogTitle>
                    <DialogDescription>
                      Only collections from linked folders can be detached. This removes {podLabel(pod)} and its {pod.document_count.toLocaleString()} documents from this library and its search index.
                      People and agents using this library lose access here. The folder and files stay where they are. An operator can attach the folder again.
                    </DialogDescription>
                    <DialogFooter>
                      <Button disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
                      <Button variant="ink" disabled={busy} onClick={detach} data-testid="detach-confirm">
                        {busy ? 'Detaching…' : 'Detach collection'}
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              </div>
            ) : null}
            <StudioLink className="ks-btn" href={`/library?pod=${encodeURIComponent(pod.slug)}`}>Open</StudioLink>
          </div>
        </td>
      </tr>
    </>
  )
}

export function ConnectSnippets({ data }: { data: KbConnectResponse }) {
  const [tab, setTab] = useState<ConnectTab>('claude')
  const snippet = connectSnippet(data, tab)
  return (
    <div className="ks-pods__connect" data-testid="connect-snippets" data-tab={tab}>
      <UnderlineTabs label="Agent" value={tab} onChange={setTab}
        tabs={CONNECT_TABS.map(t => ({...t, testId: 'connect-' + t.id}))} />
      <Snippet key={tab} title={snippet.where} text={snippet.text} testId="connect-config" />
      <Snippet title="Add to AGENTS.md or CLAUDE.md" text={data.agents_snippet} testId="connect-agents" />
    </div>
  )
}

export function Snippet({ title, description, text, testId }: { title: string; description?: string; text: string; testId: string }) {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  const copy = async () => setCopied((await copyText(text)) ? 'ok' : 'failed')
  return (
    <div className="ks-pods__snippet">
      <div className="ks-pods__snippet-head">
        <div>{description ? <><h3>{title}</h3><span className="ks-muted">{description}</span></> : <span className="ks-muted">{title}</span>}</div>
        <button type="button" className="ks-btn" onClick={copy} data-copied={copied === 'ok'} data-testid={`${testId}-copy`}>
          {copied === 'ok' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="ks-pods__pre" data-testid={testId}>
        {text}
      </pre>
      {copied === 'failed' ? (
        <p className="ks-muted" role="status">
          Couldn&apos;t reach the clipboard. Select the text and copy it.
        </p>
      ) : null}
    </div>
  )
}

export function PodsScreen({ embedded = false }: { embedded?: boolean } = {}) {
  const { navigate, pathname, search } = useStudioNavigation()
  useEffect(() => {
    const connect = () => {
      if (window.location.hash === '#connect') navigate(withQuery(pathname, search, { connect: '1' }), { replace: true })
    }
    // Next installs its history listener in the parent effect during hydration.
    const initial = window.setTimeout(connect, 0)
    window.addEventListener('hashchange', connect)
    return () => {
      window.clearTimeout(initial)
      window.removeEventListener('hashchange', connect)
    }
  }, [navigate, pathname, search])
  const pods = usePods()
  if (pods.status === 'loading') return <Loading onRetry={pods.reload} label="Loading collections…" />
  if (pods.status === 'error') return <ErrorState error={pods.error} onRetry={pods.reload} />
  return <Pods data={pods.data} embedded={embedded} />
}

function Pods({ data, embedded }: { data: KbPodsResponse; embedded: boolean }) {
  const { client } = useKb()
  const { reload } = usePods()
  const [failures, setFailures] = useState<Record<string, string | null>>({})
  const actions = useKbActions()
  const detach = async (slug: string) => {
    const out = await runPodAction(() => actions.detachPod(slug))
    return out.ok ? null : out.message
  }
  const { search } = useStudioLocation()
  if (search.has('connect')) return <div className="ks-page ks-pods">
    {embedded ? <h1 className="ks-page__title">Connect agents</h1> : <PageActions title="Connect agents" />}
    <ConnectCard client={client} />
  </div>
  if (search.has('add')) return <div className="ks-page ks-pods">
    {data.can_manage ? <AttachCard principalPods={data.principal_pods} helper="A folder of Markdown files. We read it and do not move it." /> :
      <p role="alert">Only an operator can add a collection.</p>}
  </div>
  const groups = groupPods(data.pods)
  return (
    <div className="ks-page ks-pods">
      <h1 className="ks-page__title">Collections</h1>
      <PageActions title="Collections">
        <StudioLink href="/pods/setup" className="ks-btn" data-testid="day0-link">Set up guide</StudioLink>
        {data.can_manage && <StudioLink href="/pods?add=1" className="ks-btn ks-btn--primary ks-add-collection" data-testid="add-collection">Add a collection</StudioLink>}
      </PageActions>
      {!groups.length && <p>No collections in your view.</p>}

      {!!groups.length && <>
        <div className="ks-table-wrap">
          <table className="ks-table ks-stacked ks-pods__table">
            <thead><tr>
              <th scope="col">Collection</th>
              <th scope="col" className="ks-num">Documents</th>
              <th scope="col">Changes</th>
              <th scope="col">Kind and folder</th>
              <th scope="col" aria-label="Actions" />
            </tr></thead>
            {groups.map(g => (
              <tbody key={g.label ?? 'all'} data-testid="pod-group" data-group={g.label ?? ''}>
                {g.pods.map(p => (
                  <PodCard onFailure={message => setFailures(prev => ({ ...prev, [p.slug]: message }))} key={p.slug} pod={p} canManage={data.can_manage} onDetach={data.can_manage ? detach : undefined} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      </>}
      {data.pods.map(p => failures[p.slug] && <div key={p.slug} className="ks-notice ks-pods__row" data-tone="danger" role="alert" data-testid="detach-error">
        <span><strong>Could not detach {podLabel(p)}</strong> · Refresh the list before trying again. {failures[p.slug] !== 'Request unavailable' && failures[p.slug]}</span>
        <button type="button" className="ks-btn" onClick={reload}>Refresh</button>
      </div>)}
      {!data.can_manage && <p className="ks-notice" data-tone="warning">An operator can add folders, detach collections and update the index.</p>}
      <ReindexCard canManage={data.can_manage} pods={data.pods} />
    </div>
  )
}

function IndexDetails({ summary }: { summary: KbIndexSummary }) {
  return <p>Mode · {summary.mode} · Sections · {summary.chunks.toLocaleString()}</p>
}

export function CollectionAddresses({ pods, summary }: { pods: KbPodRow[]; summary?: KbIndexSummary }) {
  return (
    <Disclosure className="ks-pods__addresses" summary="For developers">
      {summary && <IndexDetails summary={summary} />}
      {pods.map(pod => <p key={pod.slug}>
        {podLabel(pod)} · <code>{pod.slug}</code>
        {pod.path && <code> · {pod.path}{pod.subdir && '/' + pod.subdir}</code>}
      </p>)}
    </Disclosure>
  )
}

export function ReindexCard({ canManage, pods }: { canManage: boolean; pods: KbPodRow[] }) {
  const actions = useKbActions()
  const { lastIndexedAt, status } = useLiveStatus()
  const [busy, setBusy] = useState<'incremental' | 'full' | null>(null)
  const [result, setResult] = useState<ActionResult<KbIndexSummary> | null>(null)
  const [lastFull, setLastFull] = useState(false)
  const run = async (full: boolean) => {
    if (!canManage || busy) return
    setLastFull(full)
    setBusy(full ? 'full' : 'incremental')
    const out = await runPodAction(() => actions.reIndex(full))
    setBusy(null)
    setResult(out)
  }
  const summary = !busy && result?.ok ? result.value : undefined
  return (
    <>
      <section className="ks-card ks-pods__panel ks-index-panel" aria-label="Re-index">
        <h2>Index</h2>
        <p className="ks-muted" data-testid="last-indexed">
          {lastIndexedAt !== null
            ? <>Last updated {new Date(lastIndexedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}.</>
            : status === 'connecting' && !busy
              ? <>Last updated <span className="ks-skeleton" aria-label="Loading">…</span></>
              : 'Last updated: Not known.'}
          {' '}An update reads only what changed. Rebuild reads every file.
        </p>
        {canManage && <div className="ks-pods__row">
          <button type="button" className="ks-btn" disabled={busy !== null} onClick={() => run(true)} data-testid="reindex-full">
            {busy === 'full' ? 'Rebuilding…' : 'Rebuild everything'}
          </button>
          <button type="button" className="ks-btn" disabled={busy !== null} onClick={() => run(false)} data-testid="reindex-incremental">
            {busy === 'incremental' ? 'Updating…' : 'Update now'}
          </button>
        </div>}
        {busy ? <div role="status" className="ks-index-loading" aria-label="Updating"><span className="ks-skeleton" /><span className="ks-skeleton" /></div> : summary ? <IndexSummaryView summary={summary} showDetails={false} /> : !canManage ? (
          <dl className="ks-kpis ks-pods__summary">
            {Object.entries(SUMMARY_FIELDS).filter(([key]) => key !== 'chunks').map(([key, label]) => (
              <div key={key} className="ks-kpi"><dt className="ks-kpi__label">{label}</dt><dd className="ks-kpi__value">—</dd></div>
            ))}
            <div className="ks-kpi"><dt className="ks-kpi__label">Took</dt><dd className="ks-kpi__value">—</dd></div>
          </dl>
        ) : null}
        {canManage && !busy && result && !result.ok ? (
          <p className="ks-notice ks-pods__row" data-tone="danger" role="alert">
            <strong>Could not update the index</strong> {result.message !== 'Request unavailable' && result.message} <button type="button" className="ks-btn" disabled={busy !== null} onClick={() => run(lastFull)}>Try again</button>
          </p>
        ) : null}
      </section>
      {(pods.length > 0 || summary) && <CollectionAddresses pods={pods} summary={summary} />}
    </>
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

  const recovery = useRef<HTMLDivElement>(null)
  const indexFailed = message?.testId === 'attach-index-failed'
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || indexFailed) return
    const built = buildAttachPayload(form)
    if (!built.ok) {
      setMessage({ tone: 'danger', text: built.message, ...(!form.path.trim() && { testId: 'path-required' }) })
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
    const attached = out.value.pods.find(p => p.slug === out.value.slug)
    setAttachedKind(attached?.kind ?? null)
    setMessage({ tone: 'success', text: attached ? `After adding ${attached.title}` : 'After adding the collection' })
    setSummary(out.value.index)
    setForm(EMPTY_ATTACH_FORM)
    onAttached?.()
  }

  const missingPath = message?.testId === 'path-required'
  const duplicate = message?.tone === 'danger' && /already mounted/i.test(message.text)
  const address = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const input = address.current
    if (!duplicate || !input) return
    // A repeated refusal may arrive after the user closed the invalid field.
    const details = input.closest('details')
    if (details) details.open = true
    input.focus({ preventScroll: true })
    input.scrollIntoView({ block: 'center' })
  }, [duplicate, message])

  useEffect(() => {
    if (indexFailed) recovery.current?.scrollIntoView({ block: 'nearest' })
  }, [indexFailed])

  const field = (key: 'path' | 'slug' | 'subdir' | 'title' | 'description' | 'group', label: string, placeholder: string, mono = false) => (
    <label className="ks-pods__field">
      <span>{label}</span>
      <input
        ref={key === 'slug' ? address : undefined}
        disabled={indexFailed}
        className={mono ? 'ks-input ks-mono' : 'ks-input'}
        value={form[key]}
        placeholder={placeholder}
        onChange={(e) => {
          set(key, e.target.value)
          if ((key === 'path' && missingPath) || (duplicate && (key === 'slug' || key === 'path'))) setMessage(null)
        }}
        required={key === 'path'}
        aria-invalid={(key === 'path' && missingPath) || (key === 'slug' && duplicate)}
        aria-describedby={key === 'slug' && duplicate ? 'address-error' : undefined}
        data-testid={`attach-${key}`}
      />
      {key === 'slug' && duplicate && <span className="ks-notice" data-tone="danger" id="address-error" role="alert" data-testid="attach-message">Address name already used</span>}
      {key !== 'path' && key !== 'slug' && <span className="ks-muted">Optional</span>}
      {key === 'path' && helper && <span className="ks-muted">{helper}</span>}
      {key === 'path' && missingPath && <span role="alert" data-testid="attach-message">{message.text}</span>}
    </label>
  )

  return (
    <section className="ks-pods__panel" aria-label="Add a collection">
      <DraftGuard dirty={!indexFailed && JSON.stringify(form)!==JSON.stringify(EMPTY_ATTACH_FORM)} collection description="The new collection is not added yet. Your collection details will be lost."/>
      <PageActions title="Add a collection" back={{label:'Collections',href:'/pods'}}>
        <StudioLink href="/pods" className="ks-btn">Cancel</StudioLink>
        <Button variant={indexFailed ? "secondary" : "ink"} type="submit" form="attach-collection" disabled={busy || indexFailed} data-testid="attach-submit">
          {busy ? 'Adding…' : 'Add collection'}
        </Button>
      </PageActions>
      <form id="attach-collection" className="ks-pods__form" onSubmit={submit} noValidate>
        {field('path', 'Folder on your Knowledge server', '/srv/pods/globex-site', true)}
      {message?.tone === 'danger' && !missingPath && !duplicate ? (
        <p className="ks-notice" data-tone={message.tone} role="alert" data-testid={message.testId ?? 'attach-message'}>
          {message.text}
        </p>
      ) : null}
        {field('title', 'Name', 'From the folder')}
        {field('subdir', 'Subfolder', 'From the folder', true)}
        {field('group', 'Group', 'Clients')}
        <label className="ks-pods__field">
          <span>Kind</span>
          <SelectField disabled={indexFailed} aria-label="Collection kind" value={form.kind||'*'} onValueChange={v=>set('kind',v==='*'?'':v as PodKind)} options={[{value:'*',label:'From address name'},...POD_KINDS.map(k=>({value:k,label:KIND_LABEL[k]}))]}/>
          <span className="ks-muted">From address name, Main, Shared or Personal.</span>
        </label>
        {field('description', 'Description', 'From the folder')}
        <label className="ks-pods__check">
          <Checkbox disabled={indexFailed} checked={form.read_only} onCheckedChange={value => set('read_only', value === true)} data-testid="attach-read-only" />
          <span>Read only<br /><span className="ks-muted">Nobody can suggest a change or a new name for documents in it.</span></span>
        </label>
        <Disclosure className="ks-pods__addresses" summary="For developers" openOnError>
          {field('slug', 'Address name', 'From the folder', true)}
        </Disclosure>
        {hint ? (
          <p className="ks-notice" data-tone="warning" role="note" data-testid="attach-principal-hint">
            <strong>This folder may be outside your access</strong> · {principalPods ? hint : 'Shared and primary access excludes personal collections. Your account needs this folder’s address name.'}
          </p>
        ) : null}
      {indexFailed && (
        <div className="ks-notice ks-pods__row" data-tone="danger" role="alert" data-testid="attach-index-failed" ref={recovery}>
          <span><strong>Folder attached. First index failed.</strong>{' '}
            <span className="ks-muted">{message.text.replace('Folder attached. First index failed. ', '')}</span>
          </span>
          <StudioLink href="/pods" className="ks-btn">Open Collections</StudioLink>
        </div>
      )}
      </form>
      {summary && message?.tone === 'success' && <section role="status" className="ks-attach-result">
        <h2 data-testid="attach-message">{message.text}</h2>
        <IndexSummaryView summary={summary} />
      </section>}
    </section>
  )
}

function ConnectCard({ client }: { client: KbClient }) {
  const state = useAsync(() => client.connectSnippets(), 'connect')
  return (
    <section className="ks-pods__panel" id="connect" aria-label="Connect AI agents">
      {state.status === 'loading' ? <Loading onRetry={state.reload} label="Loading snippets…" /> : null}
      {state.status === 'ready' ? <ConnectSnippets data={state.data} /> : null}
      {state.status === 'error' ? (
        state.error instanceof KbHttpError && state.error.status === 403 ? (
          <div data-testid="connect-forbidden">
            <p className="ks-notice" data-tone="warning"><strong>An operator can share your connection settings</strong></p>
            <ConnectionCommand />
          </div>
        ) : (
          <ErrorState error={state.error} onRetry={state.reload} />
        )
      ) : null}
    </section>
  )
}

export function ConnectionCommand() {
  return <Disclosure summary="For developers"><pre className="ks-pods__pre">archway-kb connect claude</pre></Disclosure>
}
