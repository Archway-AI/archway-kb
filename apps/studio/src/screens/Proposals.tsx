'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { z } from 'zod'
import { DECLINE_CODES, type DeclineCode, type KbProposal, type ProposalDecision } from '@archwayai/kb-contract'
import { Chip, type ChipTone } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { KbHttpError, type KbClient } from '../kb/client.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useKbActions, useProposals, useStudioNavigate } from '../kb/context.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { MarkdownPreview } from '../components/DocBody.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { classifyActor } from '../kb/actors.ts'
import { computeDiff, diffStats, hunkHeader, splitLines, unifiedHunks, type DiffLine, type DiffResult, type Hunk } from '../kb/diff.ts'
import { loadEditorSource, splitFrontmatter } from '../kb/markdown.ts'
import { uriSegments } from '../kb/paths.ts'
import { podKindsOf } from '../kb/pods.ts'
import { batchAcceptable, bindTriageKeys, groupInbox, inboxLane, proposalLintErrors, type InboxItem } from '../kb/proposal-triage.ts'
import './proposals.css'

export type { Proposal } from '../kb/proposal-pages.ts'
type Proposal = z.infer<typeof KbProposal>
type Status = Proposal['status']
type Decision = z.input<typeof ProposalDecision>

export const PROPOSAL_TABS = ['open', 'accepted', 'declined', 'withdrawn', 'all'] as const
export type ProposalTab = (typeof PROPOSAL_TABS)[number]

const TAB_LABEL: Record<ProposalTab, string> = { open: 'Open', accepted: 'Accepted', declined: 'Declined', withdrawn: 'Withdrawn', all: 'All' }
const STATUS_TONE: Record<Status, ChipTone> = { open: 'info', accepted: 'success', declined: 'danger', withdrawn: 'neutral' }

export const DECLINE_LABEL: Record<DeclineCode, string> = {
  missing_business_rule: 'Missing business rule',
  wrong_judgment: 'Wrong judgment',
  wrong_tone_or_creative: 'Wrong tone or creative',
  bad_or_stale_data: 'Bad or stale data',
  timing_only: 'Timing only',
}

export function countByStatus(proposals: readonly Proposal[]): Record<ProposalTab, number> {
  const counts: Record<ProposalTab, number> = { open: 0, accepted: 0, declined: 0, withdrawn: 0, all: proposals.length }
  for (const p of proposals) counts[p.status]++
  return counts
}

export const filterByStatus = (proposals: readonly Proposal[], tab: ProposalTab) => (tab === 'all' ? [...proposals] : proposals.filter((p) => p.status === tab))

/** The request body for a decision. A decline must carry a code; an empty note is left out. */
export function buildDecision(decision: 'accept' | 'decline', code: DeclineCode | '', note: string): { ok: true; decision: Decision } | { ok: false; message: string } {
  const trimmed = note.trim()
  const withNote = trimmed ? { note: trimmed } : {}
  if (decision === 'accept') return { ok: true, decision: { decision: 'accept', ...withNote } }
  if (!code) return { ok: false, message: 'Pick a decline code first.' }
  return { ok: true, decision: { decision: 'decline', decline_code: code, ...withNote } }
}

export function decisionErrorMessage(e: unknown): string {
  if (e instanceof KbHttpError) {
    if (e.status === 403) return `You can't decide this proposal: ${e.message}`
    if (e.status === 409) return `Already decided: ${e.message}`
    if (e.status === 404) return `This proposal is no longer in your view: ${e.message}`
    return `${e.code}: ${e.message}`
  }
  return e instanceof Error ? e.message : String(e)
}

export async function submitDecision(client: Pick<KbClient, 'decideProposal'>, id: string, decision: Decision): Promise<{ ok: true; proposal: Proposal } | { ok: false; message: string }> {
  try {
    const { contract: _contract, ...proposal } = await client.decideProposal(id, decision)
    return { ok: true, proposal }
  } catch (e) {
    return { ok: false, message: decisionErrorMessage(e) }
  }
}

export const formatWhen = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`

export function proposalHeading(p: Proposal, uriOf: (id: string) => string | undefined): string {
  if (p.title) return p.title
  if (p.target_document_id) return uriOf(p.target_document_id) ?? p.target_document_id
  return 'Untitled new document'
}

export function StatusChip({ status }: { status: Status }) {
  return <Chip value={status} tone={STATUS_TONE[status]} />
}

/** Monochrome initials, plus a blue Agent pill when an agent filed it. The raw `proposed_by` stays visible. */
export function ActorBadge({ proposedBy }: { proposedBy: string }) {
  const a = classifyActor(proposedBy)
  return (
    <span className="ks-actor" data-kind={a.kind} data-testid="actor">
      <span className="ks-actor__avatar" aria-hidden="true">
        {a.initials}
      </span>
      <span className="ks-dim">{proposedBy}</span>
      {a.kind === 'agent' ? (
        <span className="ks-actor__pill" data-testid="agent-pill">
          Agent
        </span>
      ) : null}
    </span>
  )
}

function ProposalItem({ p, selected, uriOf, onSelect, lintErrors }: { p: Proposal; selected: boolean; uriOf: (id: string) => string | undefined; onSelect: (id: string) => void; lintErrors?: number | null }) {
  return (
    <button type="button" className="ks-proposals__item" aria-current={selected ? 'true' : undefined} onClick={() => onSelect(p.id)} data-testid="proposal-item" data-status={p.status} data-proposal-id={p.id}>
      <span className={p.title ? 'ks-proposals__item-title' : 'ks-proposals__item-title ks-mono'}>{proposalHeading(p, uriOf)}</span>
      <span className="ks-proposals__item-meta">
        <ActorBadge proposedBy={p.proposed_by} />
        <span className="ks-dim">{formatWhen(p.created_at)}</span>
      </span>
      <span className="ks-chips">
        <StatusChip status={p.status} />
        {!p.target_document_id ? <Chip value="new document" /> : null}
        {p.decline_code ? <Chip label="declined" value={DECLINE_LABEL[p.decline_code]} tone="warning" /> : null}
        {lintErrors ? (
          <span className="ks-chip" data-tone="danger" data-testid="lint-badge">
            <span className="ks-chip__value">
              {lintErrors} lint error{lintErrors === 1 ? '' : 's'}
            </span>
          </span>
        ) : null}
      </span>
    </button>
  )
}

export function ProposalList({
  proposals,
  selectedId,
  uriOf,
  onSelect,
  lintErrors,
}: {
  proposals: readonly Proposal[]
  selectedId: string | null
  uriOf: (id: string) => string | undefined
  onSelect: (id: string) => void
  lintErrors?: ReadonlyMap<string, number | null>
}) {
  if (proposals.length === 0) return <p className="ks-dim ks-proposals__empty">No proposals here.</p>
  return (
    <ul className="ks-proposals__list" aria-label="Proposals">
      {proposals.map((p) => (
        <li key={p.id}>
          <ProposalItem p={p} selected={p.id === selectedId} uriOf={uriOf} onSelect={onSelect} lintErrors={lintErrors?.get(p.id)} />
        </li>
      ))}
    </ul>
  )
}

const hhmm = (iso: string) => iso.slice(11, 16)

/** The Open tab: one section of grouped inbox items, batches collapsible, with Accept all clean per batch. */
function InboxSection({
  title,
  dek,
  items,
  testId,
  selectedId,
  uriOf,
  onSelect,
  lintErrors,
  collapsed,
  onToggle,
  onAcceptAll,
  progress,
}: {
  title: string
  dek: string
  items: readonly InboxItem[]
  testId: string
  selectedId: string | null
  uriOf: (id: string) => string | undefined
  onSelect: (id: string) => void
  lintErrors: ReadonlyMap<string, number | null>
  collapsed: ReadonlySet<string>
  onToggle: (key: string) => void
  onAcceptAll: (proposals: Proposal[], key: string) => void
  progress: BatchProgress | null
}) {
  const count = items.reduce((n, it) => n + (it.kind === 'batch' ? it.proposals.length : 1), 0)
  return (
    <section className="ks-inbox" data-testid={testId} aria-label={title}>
      <h2 className="ks-inbox__head">
        {title} <span className="ks-dim" data-metric>{count}</span>
      </h2>
      <p className="ks-dim ks-inbox__dek">{dek}</p>
      {items.length === 0 ? <p className="ks-dim ks-proposals__empty">Nothing waiting.</p> : null}
      <ul className="ks-proposals__list">
        {items.map((it) => {
          if (it.kind === 'single')
            return (
              <li key={it.proposal.id}>
                <ProposalItem p={it.proposal} selected={it.proposal.id === selectedId} uriOf={uriOf} onSelect={onSelect} lintErrors={lintErrors.get(it.proposal.id)} />
              </li>
            )
          const open = !collapsed.has(it.key)
          const actor = classifyActor(it.proposedBy)
          const clean = batchAcceptable(it.proposals, (p) => lintErrors.get(p.id) ?? null)
          return (
            <li key={it.key} className="ks-batch" data-testid="proposal-batch" data-size={it.proposals.length}>
              <div className="ks-batch__head">
                <button type="button" className="ks-batch__toggle" aria-expanded={open} onClick={() => onToggle(it.key)} data-testid="batch-toggle">
                  <span>
                    {actor.name} filed {it.proposals.length} proposals · {hhmm(it.startedAt)}
                  </span>
                  <span className="ks-batch__chev" aria-hidden="true">
                    ▸
                  </span>
                </button>
                <button
                  type="button"
                  className="ks-btn"
                  disabled={!clean || (progress !== null && progress.done < progress.total)}
                  title={clean ? 'Accept every proposal in this batch, one at a time' : 'Every proposal must be open and lint clean'}
                  onClick={() => onAcceptAll(it.proposals, it.key)}
                  data-testid="accept-all-clean"
                >
                  Accept all clean
                </button>
              </div>
              {open ? (
                <ul className="ks-proposals__list ks-batch__items">
                  {it.proposals.map((p) => (
                    <li key={p.id}>
                      <ProposalItem p={p} selected={p.id === selectedId} uriOf={uriOf} onSelect={onSelect} lintErrors={lintErrors.get(p.id)} />
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

interface BatchProgress {
  key: string
  label: string
  total: number
  done: number
  errors: string[]
}

/** Lives above the lists, not in the batch: accepted proposals leave the Open tab, and the batch with them. */
function BatchProgressNote({ progress }: { progress: BatchProgress }) {
  const running = progress.done < progress.total
  return (
    <p className="ks-batch__progress" role="status" data-testid="batch-progress">
      {running ? `Accepting ${progress.label}: ${progress.done + 1} of ${progress.total}…` : `${progress.label}: accepted ${progress.total - progress.errors.length} of ${progress.total}.`}
      {progress.errors.map((e) => (
        <span key={e} className="ks-notice" data-tone="danger">
          {e}
        </span>
      ))}
    </p>
  )
}

export function DiffView({ hunks, added, removed, simplified = false }: { hunks: readonly Hunk[]; added: number; removed: number; simplified?: boolean }) {
  return (
    <div className="ks-diff" data-testid="proposal-diff" data-mode="unified">
      <p className="ks-diff__stats">
        <span className="ks-diff__add-count">+{added}</span> <span className="ks-diff__del-count">−{removed}</span>
        {simplified ? <SimplifiedChip /> : null}
      </p>
      {hunks.length === 0 ? <p className="ks-dim">No changes: the proposal matches the current document.</p> : null}
      {hunks.map((h) => (
        <div key={hunkHeader(h)} className="ks-diff__hunk">
          <div className="ks-diff__header ks-mono">{hunkHeader(h)}</div>
          {h.lines.map((l, i) => (
            <div key={i} className="ks-diff__line ks-mono" data-op={l.op}>
              <span className="ks-diff__no" aria-hidden="true">
                {l.oldNo ?? ''}
              </span>
              <span className="ks-diff__no" aria-hidden="true">
                {l.newNo ?? ''}
              </span>
              <span className="ks-diff__sign" aria-hidden="true">
                {l.op === 'add' ? '+' : l.op === 'del' ? '−' : ' '}
              </span>
              <span className="ks-diff__text">
                {l.op === 'add' ? <span className="ks-visually-hidden">added: </span> : l.op === 'del' ? <span className="ks-visually-hidden">removed: </span> : null}
                {l.text}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function SimplifiedChip() {
  return (
    <span className="ks-chip" data-tone="warning" data-testid="diff-simplified" title="This change is too large for an exact line diff in the browser, so unique lines anchor a simpler one.">
      <span className="ks-chip__value">Simplified diff</span>
    </span>
  )
}

interface SplitRow {
  left: DiffLine | null
  right: DiffLine | null
}

/** Side by side: context on both sides, each run of removed lines paired with the added lines after it. */
export function splitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i] as DiffLine
    if (l.op === 'context') {
      rows.push({ left: l, right: l })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && (lines[i] as DiffLine).op === 'del') dels.push(lines[i++] as DiffLine)
    while (i < lines.length && (lines[i] as DiffLine).op === 'add') adds.push(lines[i++] as DiffLine)
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) rows.push({ left: dels[j] ?? null, right: adds[j] ?? null })
  }
  return rows
}

function SplitCell({ line, side }: { line: DiffLine | null; side: 'old' | 'new' }) {
  if (!line) return <div className="ks-diff__cell ks-mono" data-op="empty" />
  const op = line.op === 'context' ? 'context' : side === 'old' ? 'del' : 'add'
  return (
    <div className="ks-diff__cell ks-mono" data-op={op}>
      <span className="ks-diff__no" aria-hidden="true">
        {side === 'old' ? line.oldNo : line.newNo}
      </span>
      <span className="ks-diff__text">
        {op === 'add' ? <span className="ks-visually-hidden">added: </span> : op === 'del' ? <span className="ks-visually-hidden">removed: </span> : null}
        {line.text}
      </span>
    </div>
  )
}

export function SplitDiffView({ hunks, added, removed, simplified = false }: { hunks: readonly Hunk[]; added: number; removed: number; simplified?: boolean }) {
  return (
    <div className="ks-diff" data-testid="proposal-diff" data-mode="split">
      <p className="ks-diff__stats">
        <span className="ks-diff__add-count">+{added}</span> <span className="ks-diff__del-count">−{removed}</span>
        {simplified ? <SimplifiedChip /> : null}
      </p>
      {hunks.length === 0 ? <p className="ks-dim">No changes: the proposal matches the current document.</p> : null}
      {hunks.map((h) => (
        <div key={hunkHeader(h)} className="ks-diff__hunk">
          <div className="ks-diff__header ks-mono">{hunkHeader(h)}</div>
          <div className="ks-diff__split">
            {splitRows(h.lines).map((r, i) => (
              <div key={i} className="ks-diff__split-row">
                <SplitCell line={r.left} side="old" />
                <SplitCell line={r.right} side="new" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export type DiffMode = 'unified' | 'split' | 'rendered'
const DIFF_MODES: readonly { id: DiffMode; label: string }[] = [
  { id: 'unified', label: 'Unified' },
  { id: 'split', label: 'Split' },
  { id: 'rendered', label: 'Rendered' },
]

export function NewDocumentView({ markdown }: { markdown: string }) {
  const lines = splitLines(markdown)
  return (
    <div className="ks-diff" data-testid="proposal-new-doc">
      <p className="ks-diff__stats">
        <strong>New document</strong> <span className="ks-diff__add-count">+{lines.length}</span>
      </p>
      <div className="ks-diff__hunk">
        {lines.map((text, i) => (
          <div key={i} className="ks-diff__line ks-mono" data-op="add">
            <span className="ks-diff__no" aria-hidden="true" />
            <span className="ks-diff__no" aria-hidden="true">
              {i + 1}
            </span>
            <span className="ks-diff__sign" aria-hidden="true">
              +
            </span>
            <span className="ks-diff__text">{text}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function DecisionPanel({ busy, onDecide }: { busy: boolean; onDecide: (decision: 'accept' | 'decline', code: DeclineCode | '', note: string) => void }) {
  const [code, setCode] = useState<DeclineCode | ''>('')
  const [note, setNote] = useState('')
  return (
    <div className="ks-proposals__decide" data-testid="decision-panel">
      <label className="ks-proposals__field">
        <span>Note (optional)</span>
        <textarea className="ks-input ks-proposals__note" rows={2} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="ks-proposals__decide-row">
        <button type="button" className="ks-btn ks-btn--primary" disabled={busy} onClick={() => onDecide('accept', '', note)} data-testid="accept">
          Accept
        </button>
        <label className="ks-visually-hidden" htmlFor="ks-decline-code">
          Decline code
        </label>
        <select
          id="ks-decline-code"
          className="ks-select"
          value={code}
          onChange={(e) => setCode(e.target.value as DeclineCode | '')}
          onKeyDown={(e) => {
            // 1–5 pick a decline code while the select has focus (press d to get here).
            const n = Number(e.key)
            const pick = Number.isInteger(n) && n >= 1 && n <= DECLINE_CODES.length ? DECLINE_CODES[n - 1] : undefined
            if (!pick || e.metaKey || e.ctrlKey || e.altKey) return
            e.preventDefault()
            setCode(pick)
          }}
          data-testid="decline-code"
        >
          <option value="">Decline code…</option>
          {DECLINE_CODES.map((c, i) => (
            <option key={c} value={c}>
              {i + 1}. {DECLINE_LABEL[c]}
            </option>
          ))}
        </select>
        <button type="button" className="ks-btn" disabled={busy || !code} onClick={() => onDecide('decline', code, note)} data-testid="decline">
          Decline
        </button>
      </div>
    </div>
  )
}

export function ProposalsScreen() {
  const index = useDocIndex()
  const bases = useBases()
  const res = useProposals()
  const actions = useKbActions()
  const navigate = useStudioNavigate()
  const [tab, setTab] = useState<ProposalTab>('open')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [progress, setProgress] = useState<BatchProgress | null>(null)

  const proposals = useMemo(() => (res.status === 'ready' ? res.data.proposals : []), [res])
  const counts = useMemo(() => countByStatus(proposals), [proposals])
  const shown = useMemo(() => filterByStatus(proposals, tab), [proposals, tab])
  const byId = index.status === 'ready' ? index.data.byId : null
  const uriOf = useCallback((id: string) => byId?.get(id)?.uri, [byId])
  const podKinds = useMemo(() => (bases.status === 'ready' ? podKindsOf(bases.data.bases) : undefined), [bases])

  // Client-side lint of every open proposal, once per proposal text and index version.
  const lintErrors = useMemo(() => {
    const out = new Map<string, number | null>()
    if (index.status !== 'ready') return out
    for (const p of proposals) if (p.status === 'open') out.set(p.id, proposalLintErrors(p, { uriOf, knownUris: index.data.knownUris, podKinds }))
    return out
  }, [proposals, index, uriOf, podKinds])

  const inbox = useMemo(() => {
    const open = proposals.filter((p) => p.status === 'open')
    const laneOf = (id: string) => byId?.get(id)?.document.lane
    return {
      requests: groupInbox(open.filter((p) => inboxLane(p, laneOf) === 'requests')),
      suggestions: groupInbox(open.filter((p) => inboxLane(p, laneOf) === 'suggestions')),
    }
  }, [proposals, byId])

  // The order j/k walks: what is on screen, top to bottom, collapsed batches skipped.
  const order = useMemo(() => {
    if (tab !== 'open') return shown.map((p) => p.id)
    return [...inbox.requests, ...inbox.suggestions].flatMap((it) => (it.kind === 'single' ? [it.proposal.id] : collapsed.has(it.key) ? [] : it.proposals.map((p) => p.id)))
  }, [tab, shown, inbox, collapsed])

  const selected = proposals.find((p) => p.id === selectedId) ?? proposals.find((p) => p.id === order[0])
  const targetUri = selected?.target_document_id ? uriOf(selected.target_document_id) : undefined

  // Embedded in a host (Console) that owns its keys, Studio registers no triage keys at all.
  const { shortcuts } = useKb()
  useEffect(() => {
    const detail = () => document.querySelector('[data-testid="proposal-detail"]')
    const focus = (selector: string) => {
      const el = detail()?.querySelector<HTMLElement>(selector)
      el?.focus()
      return !!el
    }
    return bindTriageKeys(window, shortcuts, {
      move: (step) => {
        if (order.length === 0) return false
        const at = selected ? order.indexOf(selected.id) : -1
        const next = order[Math.max(0, Math.min(order.length - 1, at + step))] as string
        setSelectedId(next)
        document.querySelector<HTMLElement>(`[data-proposal-id="${next}"]`)?.scrollIntoView({ block: 'nearest' })
        return true
      },
      // Arms Accept by focusing it; a second key (Enter or Space) decides. One key never accepts.
      focusAccept: () => focus('[data-testid="accept"]'),
      focusDecline: () => focus('[data-testid="decline-code"]'),
      open: (where) => {
        if (!targetUri) return false
        navigate(`/${where}/${uriSegments(targetUri).join('/')}`)
        return true
      },
    })
  }, [shortcuts, order, selected, targetUri, navigate])

  if (res.status === 'loading') return <Loading label="Loading proposals…" />
  if (res.status === 'error') return <ErrorState error={res.error} onRetry={res.reload} />

  const more = res.data.nextCursor !== null
  const loadMore = async () => {
    setLoadingMore(true)
    setMoreError(null)
    try {
      await actions.loadMoreProposals()
    } catch (e) {
      setMoreError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoadingMore(false)
    }
  }

  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  // One decision at a time, in batch order, so a refusal stops nothing else and every result is reported.
  const acceptAll = async (batch: Proposal[], key: string) => {
    const label = `${classifyActor(batch[0]?.proposed_by ?? '').name}'s batch`
    setProgress({ key, label, total: batch.length, done: 0, errors: [] })
    const errors: string[] = []
    for (let i = 0; i < batch.length; i++) {
      const p = batch[i] as Proposal
      const out = await submitDecision({ decideProposal: actions.decideProposal }, p.id, { decision: 'accept' })
      if (!out.ok) errors.push(`${proposalHeading(p, uriOf)}: ${out.message}`)
      setProgress({ key, label, total: batch.length, done: i + 1, errors: [...errors] })
    }
  }

  const sectionProps = { selectedId: selected?.id ?? null, uriOf, onSelect: setSelectedId, lintErrors, collapsed, onToggle: toggle, onAcceptAll: acceptAll, progress }

  return (
    <div className="ks-page ks-proposals">
      <h1 className="ks-page__title">Proposals</h1>
      <p className="ks-page__dek">Changes agents and editors have filed. Nothing is written until a person accepts it; a decline always carries one of the five decline codes.</p>

      <UnderlineTabs
        label="Proposal status"
        value={tab}
        onChange={setTab}
        tabs={PROPOSAL_TABS.map((t) => ({ id: t, label: TAB_LABEL[t], count: counts[t], testId: `tab-${t}` }))}
      />
      {more ? <p className="ks-dim ks-proposals__partial">Counts cover the proposals loaded so far.</p> : null}
      {shortcuts ? (
        <p className="ks-dim ks-proposals__hint" data-testid="triage-hint">
          <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>a</kbd> focus Accept · <kbd>d</kbd> decline, then <kbd>1</kbd>–<kbd>5</kbd> for the code · <kbd>e</kbd> edit · <kbd>o</kbd> open
        </p>
      ) : null}

      <div className="ks-proposals__layout">
        <div className="ks-proposals__col">
          {progress ? <BatchProgressNote progress={progress} /> : null}
          {tab === 'open' ? (
            <>
              <InboxSection title="Requests" dek="Changes to law-lane pages: rules people follow." items={inbox.requests} testId="proposals-requests" {...sectionProps} />
              <InboxSection title="Suggestions" dek="Evidence updates and new-page drafts." items={inbox.suggestions} testId="proposals-suggestions" {...sectionProps} />
            </>
          ) : (
            <ProposalList proposals={shown} selectedId={selected?.id ?? null} uriOf={uriOf} onSelect={setSelectedId} lintErrors={lintErrors} />
          )}
          {more ? (
            <button type="button" className="ks-btn ks-proposals__more" disabled={loadingMore} onClick={loadMore} data-testid="proposals-load-more">
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          ) : null}
          {moreError ? (
            <p className="ks-notice" data-tone="danger" role="alert">
              {moreError}
            </p>
          ) : null}
        </div>
        {selected ? (
          <ProposalDetail
            key={selected.id}
            proposal={selected}
            targetUri={targetUri}
            targetTitle={selected.target_document_id ? byId?.get(selected.target_document_id)?.document.title : undefined}
            knownUris={index.status === 'ready' ? index.data.knownUris : new Set()}
            onDecided={(p) => setSelectedId(p.id)}
          />
        ) : (
          <div className="ks-card ks-dim">Select a proposal to review it.</div>
        )}
      </div>
    </div>
  )
}

function ProposalDetail({
  proposal: p,
  targetUri,
  targetTitle,
  knownUris,
  onDecided,
}: {
  proposal: Proposal
  targetUri?: string
  targetTitle?: string
  knownUris: ReadonlySet<string>
  onDecided: (p: Proposal) => void
}) {
  const actions = useKbActions()
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<DiffMode>('unified')
  const [message, setMessage] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null)
  const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

  const decide = async (decision: 'accept' | 'decline', code: DeclineCode | '', note: string) => {
    const body = buildDecision(decision, code, note)
    if (!body.ok) {
      setMessage({ tone: 'danger', text: body.message })
      return
    }
    setBusy(true)
    const out = await submitDecision({ decideProposal: actions.decideProposal }, p.id, body.decision)
    setBusy(false)
    if (out.ok) {
      setMessage({ tone: 'success', text: out.proposal.status === 'accepted' ? 'Accepted.' : `Declined: ${out.proposal.decline_code ? DECLINE_LABEL[out.proposal.decline_code] : ''}.` })
      onDecided(out.proposal)
    } else setMessage({ tone: 'danger', text: out.message })
  }

  return (
    <article className="ks-card ks-proposals__detail" data-testid="proposal-detail" aria-label="Proposal">
      <header className="ks-proposals__detail-head">
        <h2 className="ks-proposals__detail-title">{p.title ?? targetTitle ?? targetUri ?? 'Untitled new document'}</h2>
        <div className="ks-chips">
          <StatusChip status={p.status} />
          {p.decline_code ? <Chip label="decline code" value={DECLINE_LABEL[p.decline_code]} tone="warning" /> : null}
        </div>
      </header>
      <dl className="ks-proposals__facts">
        <div>
          <dt>Target</dt>
          <dd>{targetUri ? <StudioLink className="ks-mono" href={docHref(targetUri)}>{targetUri}</StudioLink> : p.target_document_id ? <span className="ks-mono">{p.target_document_id}</span> : 'New document'}</dd>
        </div>
        <div>
          <dt>Proposed by</dt>
          <dd>{p.proposed_by}</dd>
        </div>
        <div>
          <dt>Filed</dt>
          <dd>{formatWhen(p.created_at)}</dd>
        </div>
        {p.decided_at ? (
          <div>
            <dt>Decided</dt>
            <dd>
              {formatWhen(p.decided_at)}
              {p.decided_by ? ` by ${p.decided_by}` : ''}
            </dd>
          </div>
        ) : null}
      </dl>

      <section>
        <h3 className="ks-proposals__subhead">Rationale</h3>
        <p className="ks-proposals__rationale">{p.rationale}</p>
      </section>

      <section>
        <h3 className="ks-proposals__subhead">Evidence</h3>
        {p.evidence_refs.length === 0 ? (
          <p className="ks-dim">No evidence cited.</p>
        ) : (
          <ul className="ks-proposals__evidence">
            {p.evidence_refs.map((u) => (
              <li key={u}>
                <StudioLink className="ks-mono" href={docHref(u)}>
                  {u}
                </StudioLink>
              </li>
            ))}
          </ul>
        )}
      </section>

      {p.status === 'open' ? (
        <section>
          <h3 className="ks-proposals__subhead">Decision</h3>
          <DecisionPanel busy={busy} onDecide={decide} />
        </section>
      ) : null}
      {message ? (
        <p className="ks-notice" data-tone={message.tone} role={message.tone === 'danger' ? 'alert' : 'status'} data-testid="decision-message">
          {message.text}
        </p>
      ) : null}

      <section>
        <div className="ks-proposals__diff-head">
          <h3 className="ks-proposals__subhead">{p.target_document_id ? 'Changes' : 'Proposed document'}</h3>
          <Segmented label="Diff view" value={mode} onChange={setMode} options={p.target_document_id ? DIFF_MODES : DIFF_MODES.filter((m) => m.id !== 'split')} testId="diff-mode" />
        </div>
        {mode === 'rendered' ? (
          <MarkdownPreview body={splitFrontmatter(p.proposed_markdown).body} knownUris={knownUris} />
        ) : p.target_document_id ? (
          <TargetDiff id={p.target_document_id} proposed={p.proposed_markdown} mode={mode} />
        ) : (
          <NewDocumentView markdown={p.proposed_markdown} />
        )}
      </section>
    </article>
  )
}

function TargetDiff({ id, proposed, mode }: { id: string; proposed: string; mode: 'unified' | 'split' }) {
  const { client } = useKb()
  const source = useAsync(() => loadEditorSource(client, id), `source:${id}`)
  const diff = useMemo<DiffResult | null>(() => (source.status === 'ready' ? computeDiff(source.data.markdown, proposed) : null), [source, proposed])
  if (source.status === 'loading') return <Loading label="Loading the current document…" />
  if (source.status === 'error') return <ErrorState error={source.error} onRetry={source.reload} />
  if (!diff) return null
  const { added, removed } = diff.summary ? { added: diff.summary.newLines, removed: diff.summary.oldLines } : diffStats(diff.lines)
  const hunks = diff.summary ? [{ oldStart: 1, oldLines: diff.lines.filter((l) => l.op === 'del').length, newStart: 1, newLines: diff.lines.filter((l) => l.op === 'add').length, lines: diff.lines }] : unifiedHunks(diff.lines)
  const View = mode === 'split' ? SplitDiffView : DiffView
  return (
    <>
      {source.data.origin === 'composed' ? <p className="ks-notice">This server has no raw-source route, so the current side is rebuilt from sections and may differ in formatting.</p> : null}
      {diff.summary ? (
        <p className="ks-notice" role="status" data-testid="diff-summary">
          Too large to diff line by line: showing the first {diff.lines.filter((l) => l.op === 'del').length} lines of each side ({diff.summary.omittedOld.toLocaleString()} old and {diff.summary.omittedNew.toLocaleString()} new lines not shown).
        </p>
      ) : null}
      <View hunks={hunks} added={added} removed={removed} simplified={diff.simplified} />
    </>
  )
}
