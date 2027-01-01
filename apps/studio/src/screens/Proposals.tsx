'use client'

import { ZodError } from 'zod'
import { ChevronRight, Pencil, Search } from 'lucide-react'
import { Badge, Disclosure, EmptyState } from '@archwayai/ui/ui'
import { Button, Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter, SelectField } from '@archwayai/ui/ui'
import { useStudioLocation } from '../kb/navigation.tsx'
import { ChangedLines } from '../components/ChangedLines.tsx'
import { FiledTime, InboxTime } from '../components/FiledTime.tsx'
import { Demo } from '../components/Demo.tsx'
import { ScopeSwitcher } from '../components/StudioShell.tsx'
import { useContext, useId, useRef, useCallback, useEffect, useMemo, useState } from 'react'
import type { z } from 'zod'
import { DECLINE_CODES, type DeclineCode, type KbProposal, type ProposalDecision } from '@archwayai/kb-contract'
import { Chip, type ChipTone } from '../components/Chips.tsx'
import { ErrorState, Loading, SlowRead, failureReason } from '../components/States.tsx'
import { KbHttpError, type KbClient } from '../kb/client.ts'
import { StudioLink, useAsync, useBases, useDocIndex, useKb, useKbActions, usePodScope, usePods, useProposals, useStudioNavigate } from '../kb/context.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { MarkdownPreview } from '../components/DocBody.tsx'
import { Segmented } from '../components/Segmented.tsx'
import { classifyActor } from '../kb/actors.ts'
import { computeDiff, diffStats, hunkHeader, splitLines, unifiedHunks, type DiffLine, type DiffResult, type Hunk } from '../kb/diff.ts'
import { loadProposalPages } from '../kb/proposal-pages.ts'
import { type EditorSource, loadEditorSource, splitFrontmatter } from '../kb/markdown.ts'
import { documentName, readablePath, podOf, uriSegments } from '../kb/paths.ts'
import { podKindsOf } from '../kb/pods.ts'
import { batchAcceptable, bindTriageKeys, groupInbox, inboxLane, proposedLocation, proposalLintErrors, type InboxItem } from '../kb/proposal-triage.ts'
import './proposals.css'

export type { Proposal } from '../kb/proposal-pages.ts'
type Proposal = z.infer<typeof KbProposal>
type Status = Proposal['status']
type Decision = z.input<typeof ProposalDecision>

const liveApproval = 'Approval records the decision. A person must still apply the change.'
function useApproval() {
  return useContext(Demo) ? 'In sample data, approval updates existing documents immediately. A person must apply new documents.' : liveApproval
}

export const PROPOSAL_TABS = ['open', 'accepted', 'declined', 'withdrawn', 'all'] as const
export type ProposalTab = (typeof PROPOSAL_TABS)[number]

const TAB_LABEL: Record<ProposalTab, string> = { open: 'Open', accepted: 'Accepted', declined: 'Declined', withdrawn: 'Withdrawn', all: 'Closed' }
const STATUS_TONE: Record<Status, ChipTone> = { open: 'info', accepted: 'success', declined: 'neutral', withdrawn: 'neutral' }

export const DECLINE_LABEL: Record<DeclineCode, string> = {
  missing_business_rule: 'Missing business rule',
  wrong_judgment: 'Wrong judgment',
  wrong_tone_or_creative: 'Wrong tone or creative',
  bad_or_stale_data: 'Bad or stale data',
  timing_only: 'Timing only',
}

export function countByStatus(proposals: readonly Proposal[]): Record<ProposalTab, number> {
  const counts: Record<ProposalTab, number> = { open: 0, accepted: 0, declined: 0, withdrawn: 0, all: 0 }
  for (const p of proposals) counts[p.status]++
  counts.all = counts.accepted + counts.declined + counts.withdrawn
  return counts
}

export const filterByStatus = (proposals: readonly Proposal[], tab: ProposalTab) => proposals.filter((p) =>
  tab === 'all' ? p.status !== 'open' : p.status === tab
)

/** The request body for a decision. A decline must carry a code; an empty note is left out. */
export function buildDecision(
  decision: 'accept' | 'decline',
  code: DeclineCode | '',
  note: string
): { ok: true; decision: Decision } | { ok: false; message: string } {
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

export async function submitDecision(
  client: Pick<KbClient, 'decideProposal'>,
  id: string,
  decision: Decision,
  onConflict?: () => void
): Promise<{ ok: true; proposal: Proposal } | { ok: false; message: string }> {
  try {
    const { contract: _contract, ...proposal } = await client.decideProposal(id, decision)
    return { ok: true, proposal }
  } catch (e) {
    if (e instanceof KbHttpError && e.status === 409) onConflict?.()
    return { ok: false, message: decisionErrorMessage(e) }
  }
}

export function proposalHeading(p: Proposal, uriOf: (id: string) => string | undefined): string {
  if (p.title) return p.title
  if (p.target_document_id) return uriOf(p.target_document_id) ?? 'Document unavailable'
  return 'Untitled new document'
}

export function StatusChip({ status }: { status: Status }) {
  if (status === 'declined' || status === 'withdrawn') return <Badge tone="idle">{TAB_LABEL[status]}</Badge>
  return <Chip value={TAB_LABEL[status]} tone={STATUS_TONE[status]} />
}

/** Monochrome initials, plus a blue Agent pill when an agent filed it. The original handle is available on hover. */
export function ActorBadge({ proposedBy }: { proposedBy: string }) {
  const a = classifyActor(proposedBy)
  return (
    <span className="ks-actor" data-kind={a.kind} data-testid="actor">
      <span className="ks-actor__avatar" aria-hidden="true">
        {a.initials}
      </span>
      <span className="ks-dim" title={proposedBy}>
        {a.kind === 'agent' ? a.name : proposedBy}
      </span>
      {a.kind === 'agent' ? (
        <span className="ks-actor__pill" data-testid="agent-pill">
          Agent
        </span>
      ) : null}
    </span>
  )
}

function renameRequest(p: Proposal) {
  const match = /^Rename (.+?) -> (.+?)\. Rewrites/.exec(p.rationale)
  return match ? `${classifyActor(p.proposed_by).name} asks to rename ${readablePath(match[1]!)} to ${readablePath(match[2]!)}.` : null
}

function reasonForReview(p: Proposal) {
  return renameRequest(p) ?? p.rationale.replace(/pod:\/\/[^\s]+/g, readablePath)
}

const LINT_UNCHECKED = 'Lint not checked'

function lintErrorLabel(count: number) {
  return `${count} lint error${count === 1 ? '' : 's'}`
}

function ProposalItem({
  p,
  selected,
  uriOf,
  onSelect,
  lintErrors,
}: {
  p: Proposal
  selected: boolean
  uriOf: (id: string) => string | undefined
  onSelect: (id: string) => void
  lintErrors?: number | null
}) {
  const filer = classifyActor(p.proposed_by)
  const summary = p.target_document_id ? reasonForReview(p).trim().replace(/\.$/, '') : null
  return (
    <button
      type="button"
      className="ks-proposals__item" title={[proposalHeading(p, uriOf), reasonForReview(p), classifyActor(p.proposed_by).name].join(' · ')}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(p.id)}
      data-testid="proposal-item"
      data-status={p.status}
      data-proposal-id={p.id}
    >
      <span className="ks-proposals__item-title">{proposalHeading(p, uriOf)}</span>
      {selected && p.status !== 'open' && <span className="ks-proposals__item-meta ks-selected">Selected</span>}
      {p.status === 'open' ? <>
        <span className="ks-proposal-summary">{summary ? summary + ', from ' : 'From '}{filer.name}
          {!p.target_document_id && <> <Chip value="New document" /></>}
          {filer.kind === 'agent' && <span className="ks-actor__pill" data-testid="agent-pill">Agent</span>}
        </span>
        <span className="ks-proposals__item-meta"><InboxTime iso={p.created_at} /></span>
      </> : <span className="ks-proposal-summary">{TAB_LABEL[p.status]} · {classifyActor(p.proposed_by).name} · <FiledTime short iso={p.created_at} /></span>}
      <span className="ks-chips">
        {p.status !== 'open' && !p.target_document_id ? <Chip value="New document" /> : null}
        {p.decline_code && <span className="ks-visually-hidden">{DECLINE_LABEL[p.decline_code]}</span>}
        {p.status === 'open' && lintErrors == null && <Chip tone="warning" value={LINT_UNCHECKED} />}
        {lintErrors ? (
          <span className="ks-chip" data-tone="danger" data-testid="lint-badge">
            <span className="ks-chip__value">
              {lintErrorLabel(lintErrors)}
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

/** The Open tab: one section of grouped inbox items, batches collapsible, with Accept all clean per batch. */
function InboxSection({
  more,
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
  more: boolean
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
        {title}{' '}
        <span className="ks-dim" data-metric>
          {count}
        </span>
      </h2>
      {!!items.length && <p className="ks-dim ks-inbox__dek">{dek}</p>}
      {items.length === 0 ? <p className="ks-dim ks-proposals__empty">{more ? 'None on the pages loaded so far.' : 'No ' + title.toLowerCase() + ' waiting.'}</p> : null}
      <ul className="ks-proposals__list">
        {items.map((it) => {
          if (it.kind === 'single')
            return (
              <li key={it.proposal.id}>
                <ProposalItem
                  p={it.proposal}
                  selected={it.proposal.id === selectedId}
                  uriOf={uriOf}
                  onSelect={onSelect}
                  lintErrors={lintErrors.get(it.proposal.id)}
                />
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
                    {actor.name} filed {it.proposals.length} proposals · <InboxTime iso={it.startedAt} />
                  </span>
                  <span className="ks-batch__chev" aria-hidden="true">
                    <ChevronRight size={16} />
                  </span>
                </button>
                <button
                  type="button"
                  className="ks-btn"
                  disabled={!clean || (progress !== null && progress.done < progress.total)}
                  title={clean ? 'Accept every proposal in this batch, one at a time' : 'Every proposal must be open and lint clean'}
                  onClick={(e) => {
                    e.currentTarget.focus()
                    onAcceptAll(it.proposals, it.key)
                  }}
                  data-testid="accept-all-clean"
                >
                  Review several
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
  approved: string[]
}

/** Lives above the lists, not in the batch: accepted proposals leave the Open tab, and the batch with them. */
function BatchProgressNote({ progress, onRead }: { progress: BatchProgress; onRead: () => void }) {
  const approval = useApproval()
  const demo = useContext(Demo)
  const next = demo || progress.approved.length > 2 ? approval
    : progress.approved.length === 1 ? `Apply the ${progress.approved[0]} change.`
    : `Apply the ${progress.approved.join(' and ')} changes.`
  const running = progress.done < progress.total
  return (
    <>
      <div className="ks-notice ks-batch__progress" data-tone={progress.errors.length ? 'danger' : undefined} role="status" data-testid="batch-progress">
        <strong>{running
          ? `Accepting ${progress.label}: ${progress.done + 1} of ${progress.total}…`
          : `Approved ${progress.total - progress.errors.length} of ${progress.total} proposals`}</strong>
        <span className="ks-muted">
          {progress.errors.map((error, i) => <span key={i} role="alert" data-tone="danger" className="ks-field-error">{error} </span>)}
          {!running && progress.approved.length > 0 && next}
        </span>
        {!running && <Button onClick={onRead}>Read decisions</Button>}
      </div>
    </>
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
                {l.op === 'add' ? (
                  <span className="ks-visually-hidden">added: </span>
                ) : l.op === 'del' ? (
                  <span className="ks-visually-hidden">removed: </span>
                ) : null}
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
    <span
      className="ks-chip"
      data-tone="warning"
      data-testid="diff-simplified"
      title="This change is too large for an exact line diff in the browser, so unique lines anchor a simpler one."
    >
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
  if (!line) return <div className="ks-diff__cell" data-op="empty" />
  const op = line.op === 'context' ? 'context' : side === 'old' ? 'del' : 'add'
  return (
    <div className="ks-diff__cell" data-op={op}>
      <span className="ks-visually-hidden" aria-hidden="true">
        {side === 'old' ? line.oldNo : line.newNo}
      </span>
      <span className="ks-diff__text">
        {op === 'add' ? <span className="ks-visually-hidden">added: </span> : op === 'del' ? <span className="ks-visually-hidden">removed: </span> : null}
        {line.text.replace(/^#{1,6}\s+/, '')}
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
      <div className="ks-diff__cards">
        {(['old', 'new'] as const).map(side => (
          <section className="ks-diff__card" key={side}>
            <h4>{side === 'old' ? 'Current text' : 'Proposed text'}</h4>
            {hunks.map(h => (
              <div key={hunkHeader(h)} className="ks-diff__hunk">
                {splitRows(h.lines).filter(r => r.left?.text.trim() || r.right?.text.trim()).map((r, i) => (
                  <SplitCell key={i} line={side === 'old' ? r.left : r.right} side={side} />
                ))}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  )
}

export type DiffMode = 'unified' | 'split' | 'rendered'
const DIFF_MODES: readonly { id: DiffMode; label: string }[] = [
  { id: 'unified', label: 'Changes' },
  { id: 'split', label: 'Side by side' },
  { id: 'rendered', label: 'Preview' },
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

export function DecisionPanel({
  busy,
  lintErrors,
  title = 'this proposal',
  newDocument = false,
  ready = false,
  readOnly = false,
  hold,
  onDecide,
}: {
  busy: boolean
  lintErrors?: number | null
  title?: string
  newDocument?: boolean
  ready?: boolean
  readOnly?: boolean
  hold?: string | undefined
  onDecide: (decision: 'accept' | 'decline', code: DeclineCode | '', note: string) => void
}) {
  const lintId = useId()
  const lintNotice = lintErrors == null ? LINT_UNCHECKED : lintErrors > 0 ? lintErrorLabel(lintErrors) : null
  const effect = useApproval()
  const approval = useContext(Demo) && !newDocument ? 'In sample data, approval updates this document immediately.' : effect
  const [declining, setDeclining] = useState(false)
  const [code, setCode] = useState<DeclineCode | ''>('')
  const [note, setNote] = useState('')
  const noteField = (
      <label className="ks-proposals__field">
        <span>{declining ? 'Note (optional)' : 'Note, optional'}</span>
        <textarea className="ks-input ks-proposals__note" rows={1} placeholder={declining ? 'Add a note' : undefined} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
        <small>Up to 2,000 characters. Sent with the decision, but not saved in history.</small>
      </label>
  )
  return (
    <div className="ks-proposals__decide" data-testid="decision-panel">
      {!declining && noteField}
      <p className="ks-muted">{approval} {!newDocument && 'Applying can overwrite other edits because the server does not check for overlaps.'}</p>
      {!ready && <p className="ks-muted">Approval is unavailable until the current document loads and you can review the change.</p>}
      {hold && <p className="ks-muted">{hold}</p>}
      {readOnly && <p className="ks-notice" data-tone="danger"><strong>This collection is read only</strong> <span className="ks-muted">You can still decline with decision access.</span></p>}
      {lintNotice && <p id={lintId} className="ks-notice" data-tone="warning" role="status">{lintNotice}</p>}
      <div className="ks-proposals__decide-row">
        <button type="button" className={declining ? 'ks-btn' : 'ks-btn ks-btn--primary'} aria-describedby={lintNotice ? lintId : undefined}
          disabled={busy || !ready || readOnly || !!hold} onClick={() => onDecide('accept', '', note)} data-testid="accept">
          {newDocument ? 'Approve new document' : 'Approve change'}
        </button>
        <Button
          disabled={busy}
          data-testid="start-decline"
          onClick={() => {
            setDeclining(true)
            requestAnimationFrame(() => document.getElementById('ks-decline-code')?.focus())
          }}
        >
          Decline
        </Button>
      </div>
      <Dialog open={declining} onOpenChange={setDeclining}>
        <DialogContent className="ks-decline" onOpenAutoFocus={(event) => {
          event.preventDefault()
          document.getElementById('ks-decline-code')?.focus()
        }}>
          <DialogTitle>Decline {title}?</DialogTitle>
          <DialogDescription>This records your decision on the proposal.</DialogDescription>
          <label htmlFor="ks-decline-code">
            Reason (required)
          </label>
          <div
            onKeyDown={(e) => {
              // 1–5 pick a decline code while the select has focus (press d to get here).
              const n = Number(e.key)
              const pick = Number.isInteger(n) && n >= 1 && n <= DECLINE_CODES.length ? DECLINE_CODES[n - 1] : undefined
              if (!pick || e.metaKey || e.ctrlKey || e.altKey) return
              e.preventDefault()
              setCode(pick)
            }}
            data-testid="decline-code"
            tabIndex={-1}
          >
            <SelectField
              id="ks-decline-code"
              aria-label="Decline reason"
              value={code || '*'}
              onValueChange={(v) => setCode(v === '*' ? '' : (v as DeclineCode))}
              options={[{ value: '*', label: 'Decline reason…' }, ...DECLINE_CODES.map(c => ({ value: c, label: DECLINE_LABEL[c] }))]}
            />
            <div className="ks-decline-options">
              {DECLINE_CODES.map(c => <button type="button" key={c} aria-pressed={code === c} onClick={() => setCode(c)}>{DECLINE_LABEL[c]}{code === c && <small className="ks-selected">Selected</small>}</button>)}
            </div>
          </div>
          {noteField}
          <DialogFooter>
            <Button onClick={() => setDeclining(false)}>Cancel</Button>
            <Button variant="danger" disabled={busy || !code} onClick={() => {
              setDeclining(false)
              onDecide('decline', code, note)
            }} data-testid="decline">
              Confirm decline
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function documentRecovery(error: Error) {
  if (error instanceof ZodError) return failureReason(error)
  if (error instanceof KbHttpError) {
    if (error.status === 401) return 'Open Knowledge from Console to sign in.'
    if (error.status === 403) return 'Ask an administrator for access.'
    return 'Try again later. If this continues, ask an administrator for help.'
  }
  return 'Check your connection and try again.'
}

export function ProposalsScreen() {
  const { search } = useStudioLocation()
  const requested = search.get('id')
  return <Inbox key={requested} requested={requested} />
}

function Inbox({ requested }: { requested: string | null }) {
  const index = useDocIndex()
  const bases = useBases()
  const res = useProposals()
  const actions = useKbActions()
  const navigate = useStudioNavigate()
  const [chosenTab, setTab] = useState<ProposalTab>()
  const status = requested ? res.data?.proposals.find(p => p.id === requested)?.status : undefined
  const tab = chosenTab ?? (status === 'accepted' || status === 'declined' ? 'all' : status ?? 'open')
  const [selectedId, setSelectedId] = useState<string | null>(requested)
  const [verifying, setVerifying] = useState(false)
  const [batchReview, setBatchReview] = useState<{ batch: Proposal[]; key: string } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [grouped, setGrouped] = useState(false)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [conflicts, setConflicts] = useState<ReadonlySet<string>>(new Set())
  const [progress, setProgress] = useState<BatchProgress | null>(null)

  const { podScope } = usePodScope()
  const proposals = useMemo(() => {
    if (res.status !== 'ready') return []
    return res.data.proposals.filter((p) => {
      if (p.status === 'open' && conflicts.has(p.id)) return false
      if (!podScope) return true
      const uri = p.target_document_id ? index.data?.byId.get(p.target_document_id)?.uri : undefined
      return uri && podOf(uri) === podScope
    })
  }, [res, podScope, index.data, conflicts])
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
    if (tab !== 'open' || !grouped) return shown.map((p) => p.id)
    return [...inbox.requests, ...inbox.suggestions].flatMap((it) =>
      it.kind === 'single' ? [it.proposal.id] : collapsed.has(it.key) ? [] : it.proposals.map((p) => p.id)
    )
  }, [tab, shown, inbox, collapsed, grouped])

  const selected = (selectedId === requested && requested ? (res.data?.proposals ?? []) : proposals).find((p) => p.id === (selectedId ?? order[0]))
  const targetUri = selected?.target_document_id ? uriOf(selected.target_document_id) : undefined

  // Embedded in a host (Console) that owns its keys, Studio registers no triage keys at all.
  const { shortcuts, client } = useKb()
  const collection = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const detail = () => document.querySelector('[data-testid="proposal-detail"]')
    const focus = (selector: string) => {
      const el = detail()?.querySelector<HTMLElement>(selector)
      el?.focus()
      return !!el
    }
    return bindTriageKeys(window, shortcuts && !batchReview, {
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
      focusDecline: () => {
        const button = detail()?.querySelector<HTMLButtonElement>('[data-testid=start-decline]')
        button?.click()
        return !!button
      },
      open: (where) => {
        if (!targetUri) return false
        navigate(`/${where}/${uriSegments(targetUri).join('/')}`)
        return true
      },
    })
  }, [batchReview, shortcuts, order, selected, targetUri, navigate])

  if (res.status === 'loading') return <Loading onRetry={res.reload} label="Loading proposals…" />
  if (res.status === 'error') return <ErrorState error={res.error} onRetry={res.reload} />

  const scopePending = !!podScope && index.status !== 'ready'
  const needsDocuments = scopePending || shown.some((p) => p.status === 'open')
  const retryDocuments = () => {
    collection.current?.focus()
    index.reload()
  }
  const more = res.data.nextCursor !== null
  const openCount = !more ? counts.open : counts.open > 0 ? `${counts.open}+` as const : undefined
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
    setProgress({ key, label, total: batch.length, done: 0, errors: [], approved: [] })
    const approved: string[] = []
    const errors: string[] = []
    for (let i = 0; i < batch.length; i++) {
      const p = batch[i] as Proposal
      const out = await submitDecision({ decideProposal: actions.decideProposal }, p.id, { decision: 'accept' }, () => {
        setConflicts(previous => new Set(previous).add(p.id))
      })
      if (out.ok && out.proposal.status === 'accepted') approved.push(proposalHeading(p, displayTarget))
      if (out.ok && out.proposal.status !== 'accepted') errors.push(proposalHeading(p, displayTarget) + ' returned ' + out.proposal.status)
      if (!out.ok) errors.push(out.message.startsWith('Already decided')
        ? `${proposalHeading(p, displayTarget)} was already decided.`
        : `${proposalHeading(p, displayTarget)} · ${out.message}`)
      setProgress({ key, label, total: batch.length, done: i + 1, errors: [...errors], approved: [...approved] })
    }
    setGrouped(false)
  }

  const displayTarget = (id: string) => byId?.get(id)?.document.title ?? uriOf(id)
  let detailPrompt = 'Select a proposal to review it.'
  if (selectedId !== null) {
    detailPrompt = 'This proposal is unavailable in the loaded results.'
  } else if (tab === 'open' && counts.open === 0) {
    detailPrompt = more
      ? 'Load more proposals to check the rest of the inbox.'
      : 'No open proposals Open Accepted or Declined to see past decisions.'
  }
  const sectionProps = {
    more,
    selectedId: selected?.id ?? null,
    uriOf: displayTarget,
    onSelect: setSelectedId,
    lintErrors,
    collapsed,
    onToggle: toggle,
    onAcceptAll: (batch: Proposal[], key: string) => {
      opener.current = document.activeElement as HTMLElement
      setBatchReview({ batch, key })
    },
    progress,
  }

  return (
    <div className="ks-page ks-proposals">
      <h1 className="ks-page__title">Proposals</h1>
      {batchReview && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !verifying) setBatchReview(null)
          }}
        >
          <BatchReview
            batch={batchReview.batch}
            heading={(p) => proposalHeading(p, displayTarget)}
            restore={() => opener.current?.focus()}
            close={() => {
              if (!verifying) setBatchReview(null)
            }}
            approve={async () => {
              setVerifying(true)
              const fresh = await loadProposalPages(client, res.data.pages).finally(() => setVerifying(false))
              if (
                !batchReview.batch.every(
                  (p) =>
                    lintErrors.get(p.id) === 0 && fresh.proposals.some((q) => q.id === p.id && q.status === 'open' && JSON.stringify(q) === JSON.stringify(p))
                )
              ) {
                res.reload()
                throw new Error('These proposals changed or are no longer available. Close this dialog and review the list again.')
              }
              setBatchReview(null)
              await acceptAll(batchReview.batch, batchReview.key)
            }}
          />
        </Dialog>
      )}

      <div className="ks-proposal-filters">
        <UnderlineTabs
          label="Proposal status"
          value={tab}
          onChange={(t) => {
            setTab(t)
            setSelectedId(null)
          }}
          tabs={PROPOSAL_TABS.map((t) => ({
            id: t,
            label: TAB_LABEL[t],
            count: scopePending ? undefined : t === 'open' ? openCount : t === 'all' && !more ? counts.all : undefined,
            title: !scopePending && !more ? TAB_LABEL[t] + ' ' + counts[t] : undefined,
            testId: `tab-${t}`,
          }))}
        />
        {more && !scopePending && !moreError && <p className="ks-muted ks-proposals__partial">Counts cover the proposals loaded so far.</p>}
        <div className="ks-proposal-scope">
          <div className="ks-scope"><ScopeSwitcher triggerRef={collection} /></div>
          {tab === 'open' && shown.length > 0 && <Button aria-pressed={grouped} onClick={() => setGrouped(!grouped)}>
            {grouped ? 'Show one list' : 'Review several'}
          </Button>}
        </div>
      </div>
      {needsDocuments && index.status === 'error' && (
        <div className="ks-notice ks-load-more" data-tone="danger" role="alert">
          <div>
            <strong>Could not load the document list.</strong>
            <p>{scopePending
              ? 'We can’t tell which proposals belong to this collection.'
              : 'Open proposals have not been checked.'} {documentRecovery(index.error)}</p>
          </div>
          <Button onClick={retryDocuments}>Try again</Button>
        </div>
      )}
      {needsDocuments && index.status === 'loading' && (
        <>
          <p role="status" className={scopePending ? undefined : 'sr-only'}>{scopePending ? 'Loading documents for this collection…' : 'Checking open proposals…'}</p>
          <SlowRead onRetry={retryDocuments} />
        </>
      )}
      {podScope && !scopePending && <p>Showing only proposals with a known target in this collection. Choose All collections for new documents and unavailable targets.</p>}
      {tab === 'all' && <p className="ks-muted">Accepted, declined and withdrawn proposals.</p>}
      {progress && <BatchProgressNote progress={progress} onRead={() => {
        setTab('accepted')
        setSelectedId(null)
      }} />}
      <div className="ks-proposals__layout">
        <div className="ks-proposals__col">
          {scopePending ? null : tab === 'open' && !shown.length && !more ? (
            <div className="ks-empty-groups">
              <div><strong>Requests</strong><p>No requests waiting.</p></div>
              <div><strong>Suggestions</strong><p>No suggestions waiting.</p></div>
            </div>
          ) : tab === 'open' && grouped ? (
            <>
              <InboxSection
                title="Requests"
                dek="Changes to rules or unavailable documents."
                items={inbox.requests}
                testId="proposals-requests"
                {...sectionProps}
              />
              <InboxSection
                title="Suggestions"
                dek="Evidence updates and new-page drafts."
                items={inbox.suggestions}
                testId="proposals-suggestions"
                {...sectionProps}
              />
            </>
          ) : (
            <ProposalList proposals={shown} selectedId={selected?.id ?? null} uriOf={displayTarget} onSelect={setSelectedId} lintErrors={lintErrors} />
          )}
          {more && !scopePending && <div className={moreError ? 'ks-notice ks-load-more' : undefined}
            data-tone={moreError ? 'danger' : undefined} role={moreError ? 'alert' : undefined}>
            {moreError && <div>
              <strong>Could not load more{moreError !== 'Request unavailable' && ' · ' + moreError}</strong>
              <p className="ks-muted ks-proposals__partial">Counts cover the proposals loaded so far.</p>
            </div>}
            <button type="button" className="ks-btn" disabled={loadingMore} onClick={loadMore} data-testid="proposals-load-more">
              {loadingMore ? 'Loading…' : moreError ? 'Try again' : 'Load more'}
            </button>
          </div>}
        </div>
        {selected ? (
          <ProposalDetail
            key={selected.id}
            proposal={selected}
            lintErrors={lintErrors.get(selected.id) ?? null}
            targetUri={targetUri}
            targetTitle={selected.target_document_id ? byId?.get(selected.target_document_id)?.document.title : undefined}
            knownUris={index.status === 'ready' ? index.data.knownUris : new Set()}
            onConflict={() => { setSelectedId(selected.id); res.reload() }}
            onDecided={(p) => setSelectedId(p.id)}
          />
        ) : scopePending ? null : (
          <EmptyState className="ks-card" icon={selectedId ? <Search /> : <Pencil />}
            title={selectedId ? 'This proposal is unavailable' : tab === 'open' && !counts.open && !more ? 'No open proposals' : detailPrompt}
            description={selectedId ? 'It may be outside the results you can read.' : tab === 'open' && !counts.open && !more ? 'Open Accepted or Declined to see past decisions.' : null}>
            {requested && selectedId === requested && <StudioLink className="ks-btn" href="/proposals">Close</StudioLink>}
          </EmptyState>
        )}
      </div>
    </div>
  )
}

export function ProposalDetail({
  proposal: p,
  lintErrors = null,
  targetUri,
  targetTitle,
  knownUris,
  onDecided,
  onConflict,
}: {
  proposal: Proposal
  lintErrors?: number | null
  targetUri?: string
  targetTitle?: string
  knownUris: ReadonlySet<string>
  onConflict?: () => void
  onDecided: (p: Proposal) => void
}) {
  const actions = useKbActions()
  const [busy, setBusy] = useState(false)
  const { client } = useKb()
  const index = useDocIndex()
  const pods = usePods()
  const readOnly = !!targetUri && pods.data?.pods.some(pod => pod.slug === podOf(targetUri) && pod.read_only)
  const approval = useApproval()
  const source = useAsync(() => currentSource(client, p), p.id + ':' + index.version)
  const [message, setMessage] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null)
  const [conflict, setConflict] = useState(false)
  const docHref = (uri: string) => `/doc/${uriSegments(uri).join('/')}`

  const decide = async (decision: 'accept' | 'decline', code: DeclineCode | '', note: string) => {
    if (decision === 'accept' && readOnly) return
    const body = buildDecision(decision, code, note)
    if (!body.ok) {
      setMessage({ tone: 'danger', text: body.message })
      return
    }
    setBusy(true)
    const out = await submitDecision({ decideProposal: actions.decideProposal }, p.id, body.decision, () => {
      setConflict(true)
      onConflict?.()
    })
    setBusy(false)
    if (out.ok) {
      setMessage({
        tone: 'success',
        text:
          out.proposal.status === 'accepted'
            ? 'Approved. ' + approval
            : out.proposal.status !== 'declined'
              ? 'Proposal status: ' + out.proposal.status
              : `Declined: ${out.proposal.decline_code ? DECLINE_LABEL[out.proposal.decline_code] : ''}.`,
      })
      onDecided(out.proposal)
    } else {
      setMessage({ tone: 'danger', text: out.message })
    }
  }

  const review = useReview(source.status === 'ready' ? source.data : null, p.proposed_markdown, !p.target_document_id)
  const target = p.target_document_id ? index.data?.byId.get(p.target_document_id) : undefined
  const location = proposedLocation(p)
  const lane = target?.document.lane ?? (location && uriSegments(location)[1])
  const filer = classifyActor(p.proposed_by)
  const facts = <dl className="ks-decision-facts">
    <dt>Status</dt><dd><StatusChip status={p.status} /></dd>
    <dt>Filed by</dt><dd>{filer.name}</dd>
    <dt>Filed</dt><dd><FiledTime iso={p.created_at} /></dd>
    <dt>Decided by</dt><dd>{p.decided_by ? classifyActor(p.decided_by).name : 'Not known'}</dd>
    <dt>Decided</dt><dd>{p.decided_at ? <FiledTime iso={p.decided_at} /> : 'Not known'}</dd>
    <dt>Reason</dt><dd>{p.decline_code ? DECLINE_LABEL[p.decline_code] : 'Not known'}</dd>
  </dl>
  if (p.status !== 'open' && !conflict && !message) return (
    <article className="ks-card ks-proposals__detail" data-testid="proposal-detail">
      <h2 className="ks-proposals__detail-title">{p.title ?? targetTitle ?? 'New document'}</h2>
      {facts}
      <Disclosure summary="For developers">
        {source.status === 'ready' && <ReviewTools review={review} source={source.data} proposed={p.proposed_markdown}
          showModes={!target || Date.parse(target.updated_at) <= Date.parse(p.created_at)} />}
        {targetUri && <StudioLink href={docHref(targetUri)}>Open document</StudioLink>}
        <p>{p.rationale}</p>
        {p.evidence_refs.map(u => <StudioLink key={u} href={docHref(u)}>{documentName(u)}</StudioLink>)}
        {source.status === 'ready' ? <Change review={review} proposal={p} source={source.data} knownUris={knownUris} />
          : source.status === 'error' ? <ErrorState error={source.error} onRetry={source.reload} /> : <Loading label="Loading changes" onRetry={source.reload} />}
      </Disclosure>
    </article>
  )
  const decision =
    p.status === 'open' && !conflict ? (
      <>
        {source.status === 'ready' && review.summary}
        <DecisionPanel lintErrors={lintErrors} hold={review.special === 'Identical text' && !renameRequest(p) ? 'There is no change to approve.'
          : review.special && review.mode === 'unified' ? 'Review both versions side by side or in Preview before approval.' : undefined}
          readOnly={!!readOnly} newDocument={!p.target_document_id} title={p.title ?? targetTitle ?? (targetUri && documentName(targetUri)) ?? 'this proposal'} ready={source.status === 'ready'} busy={busy} onDecide={decide} />
      </>
    ) : null
  const why = reasonForReview(p)
  const marker = why.indexOf('Proposed location:')
  const reason = marker < 0 ? why : why.slice(0, marker)
  const collection = location && pods.data?.pods.find(pod => pod.slug === podOf(location))?.title
  const proposedPath = marker < 0 ? null : location && collection
    ? 'Proposed location: ' + [collection, ...readablePath(location).split(' / ').slice(0, -1)].join(' / ')
    : why.slice(marker)
  return (
    <article className="ks-card ks-proposals__detail" data-testid="proposal-detail" aria-label="Proposal">
      <header className="ks-proposals__detail-head">
        <h2 className="ks-proposals__detail-title">
          {p.title ?? targetTitle ?? (targetUri && documentName(targetUri)) ?? (p.target_document_id ? 'Document unavailable' : 'Untitled new document')}
        </h2>
        <div className="ks-chips">
          {lane ? <Chip value={lane === 'law' ? 'Rule' : 'Evidence'} /> : !p.target_document_id && <Chip value="New document" />}
          {p.decline_code ? <Chip value={DECLINE_LABEL[p.decline_code]} tone="warning" /> : null}
        </div>
      </header>
      <div className="ks-filed">
        {filer.kind === 'agent' && <span className="ks-actor__pill" data-testid="agent-pill">Agent</span>}
        <span title={p.proposed_by}>{filer.name},</span>
        <FiledTime iso={p.created_at} />
      </div>
      <section>
        <h3 className="ks-proposals__subhead">Why</h3>
        <p className="ks-proposals__rationale">
          {reason}
        </p>
        {proposedPath && <p className="ks-muted">{proposedPath}</p>}
      </section>

      {source.status !== 'ready' && <h3 className="ks-proposals__subhead">What changes</h3>}
      {source.status === 'loading' ? (
        <>
          <Segmented label="Diff view" value={review.mode} onChange={review.setMode} options={DIFF_MODES} testId="diff-mode" />
          <Loading rows={3} onRetry={source.reload} label="Loading the current document…" />
        </>
      ) : source.status === 'error' ? (
        <ErrorState error={source.error} onRetry={source.reload} />
      ) : (
        <Change review={review} proposal={p} source={source.data} knownUris={knownUris} />
      )}
      <section>
        <h3 className="ks-proposals__subhead">Based on</h3>
        {p.evidence_refs.length === 0 ? (
          <p className="ks-dim">No evidence cited.</p>
        ) : (
          <ul className="ks-proposals__evidence">
            {p.evidence_refs.map((u) => (
              <li key={u}>
                <StudioLink href={docHref(u)}>
                  {index.data?.byUri.get(u)?.document.title ?? documentName(u)}
                </StudioLink>
              </li>
            ))}
          </ul>
        )}
      </section>

      {p.status !== 'open' && facts}
      {message && (
        <p className="ks-notice" data-tone={message.tone} role={message.tone === 'danger' ? 'alert' : 'status'} data-testid="decision-message">
          {conflict ? <><strong>Already decided</strong> <span className="ks-muted">Your decision was not recorded.</span></> : message.text}
        </p>
      )}
      {decision && <footer className="ks-decision">{decision}</footer>}
      <Disclosure summary="For developers">
        {reasonForReview(p) !== p.rationale && <p>{p.rationale}</p>}
        {source.status === 'ready' && <ReviewTools review={review} source={source.data} proposed={p.proposed_markdown}
          showModes={!target || Date.parse(target.updated_at) <= Date.parse(p.created_at)} />}
        {targetUri && <StudioLink href={docHref(targetUri)}>Open document</StudioLink>}
        <p>Target · {targetUri ?? p.target_document_id ?? 'New document'}</p>
        <p>Proposed by · {p.proposed_by}</p>
        <p>Filed · {p.created_at}</p>
        {p.evidence_refs.map(u => <p key={u}>{u}</p>)}
        {p.decided_at && <p>Decided · {p.decided_at}</p>}
      </Disclosure>
    </article>
  )
}

function currentSource(client: KbClient, p: Proposal) {
  return p.target_document_id ? loadEditorSource(client, p.target_document_id) : Promise.resolve(null)
}

function BatchReview({
  batch,
  heading,
  close,
  restore,
  approve,
}: {
  batch: Proposal[]
  heading: (p: Proposal) => string
  close: () => void
  restore: () => void
  approve: () => Promise<void>
}) {
  const { client } = useKb()
  const index = useDocIndex()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const approval = useApproval()
  const sources = useAsync(() => Promise.allSettled(batch.map((p) => currentSource(client, p))), String(index.version))
  const pods = usePods()
  const readOnly = batch.some(p => {
    const uri = p.target_document_id && index.data?.byId.get(p.target_document_id)?.uri
    return uri && pods.data?.pods.some(pod => pod.slug === podOf(uri) && pod.read_only)
  })
  const ready = !readOnly && sources.status === 'ready' && sources.data.every((s) => s.status === 'fulfilled')
  return (
    <DialogContent
      className="ks-batch-review"
      onCloseAutoFocus={(e) => {
        e.preventDefault()
        restore()
      }}
    >
      <DialogTitle>Review several proposals</DialogTitle>
      <DialogDescription>{approval} Check for overlapping edits. Applying these changes can overwrite someone else’s work.</DialogDescription>
      <div className="ks-batch-scroll">
        {sources.status === 'loading' ? (
          <Loading onRetry={sources.reload} label="Loading current documents…" />
        ) : sources.status === 'error' ? (
          <ErrorState error={sources.error} onRetry={sources.reload} />
        ) : (
          batch.map((p, i) => {
            const result = sources.data[i]
            return (
              <article key={p.id}>
                <header>
                  <strong>{heading(p)}</strong>
                  <div className="ks-muted">{classifyActor(p.proposed_by).name} · <FiledTime short iso={p.created_at} /></div>
                  <p className="ks-muted">{reasonForReview(p)}</p>
                </header>
                {result?.status === 'fulfilled' ? (
                  <BatchChange proposal={p} source={result.value} knownUris={index.data?.knownUris ?? new Set()} />
                ) : (
                  <ErrorState error={result?.reason} onRetry={sources.reload} />
                )}
              </article>
            )
          })
        )}
      </div>
      <div>
        {readOnly ? <p className="ks-notice" data-tone="warning">This batch includes a read-only collection.</p> : !ready && <p>All documents must load before approval.</p>}
        {error && <p role="alert">{error}</p>}
        <DialogFooter>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="ink"
            disabled={busy || !ready || !!error}
            onClick={async () => {
              setBusy(true)
              try {
                await approve()
              } catch (e) {
                setError(decisionErrorMessage(e))
                setBusy(false)
              }
            }}
          >
            Approve {batch.length} changes
          </Button>
        </DialogFooter>
      </div>
    </DialogContent>
  )
}

function useReview(source: EditorSource | null, proposed: string, newDocument = false) {
  const diff = useMemo(() => (source ? computeDiff(source.markdown, proposed) : null), [source, proposed])
  const [mode, setMode] = useState<DiffMode>(newDocument ? 'rendered' : 'unified')
  const section = useRef<HTMLElement>(null)
  const showChanges = () => {
    setMode('unified')
    section.current?.focus()
    section.current?.scrollIntoView({ block: 'start' })
  }
  const special = source && diff && (source.origin === 'composed' ? 'Rebuilt text'
    : diff.simplified ? 'Large change' : !diff.lines.some(l => l.op !== 'context') ? 'Identical text' : null)
  const summary = mode === 'rendered' && diff && (
    <p>
      {describeDiff(diff)}{' '}
      <button type="button" className="ks-btn" onClick={showChanges}>
        Review changes
      </button>
    </p>
  )
  return { mode, setMode, section, diff, summary, special }
}

function describeDiff(diff: DiffResult) {
  if (diff.summary) return `Before: ${diff.summary.oldLines} lines. After: ${diff.summary.newLines} lines.`
  const { added, removed } = diffStats(diff.lines)
  return `Adds ${added} ${added === 1 ? 'line' : 'lines'}, removes ${removed}.`
}

type ChangeProps = { proposal: Proposal; source: EditorSource | null; knownUris: ReadonlySet<string> }

function BatchChange(props: ChangeProps) {
  const review = useReview(props.source, props.proposal.proposed_markdown, !props.proposal.target_document_id)
  return (
    <>
      <Change {...props} review={review} batch />
      {review.summary && <div className="ks-batch-summary">{review.summary}</div>}
      {props.source && review.diff && <Disclosure summary="For developers">
        <TargetDiff full source={props.source} proposed={props.proposal.proposed_markdown} mode={review.mode} preview={null} diff={review.diff} />
      </Disclosure>}
    </>
  )
}

function ReviewTools({ review, source, proposed, showModes = true }: {
  review: ReturnType<typeof useReview>
  source: EditorSource | null
  proposed: string
  showModes?: boolean
}) {
  if (!source || !review.diff) return null
  return <>
    {showModes && !review.special && review.mode === 'unified' &&
      <Segmented label="Diff view" value={review.mode} onChange={review.setMode} options={DIFF_MODES} testId="diff-mode" />}
    <Disclosure summary="Full diff">
      <TargetDiff full source={source} proposed={proposed} mode={review.mode} preview={null} diff={review.diff} />
    </Disclosure>
  </>
}

function Change({ proposal: p, source, knownUris, batch, review: { mode, setMode, section, diff, special } }: ChangeProps & { batch?: boolean; review: ReturnType<typeof useReview> }) {
  const index = useDocIndex()
  const row = p.target_document_id ? index.data?.byId.get(p.target_document_id) : undefined
  const changed = row && Date.parse(row.updated_at) > Date.parse(p.created_at)
  const rename = renameRequest(p)
  const title = p.title ?? row?.document.title ?? 'New document'
  const body = splitFrontmatter(p.proposed_markdown).body
  const heading = body.match(/^\s*# (.+)\r?\n/)
  const preview = <div className={batch ? "ks-batch-preview" : "ks-proposal-preview"}>
    {!batch && <strong>{title}</strong>}
    <MarkdownPreview body={heading?.[1]?.trim() === title ? body.slice(heading[0].length) : body} knownUris={knownUris} />
  </div>
  const modes = <Segmented label="Diff view" value={mode} onChange={setMode} options={DIFF_MODES} testId="diff-mode" />
  const comparison = source && diff && <TargetDiff source={source} proposed={p.proposed_markdown} mode={mode} preview={preview} diff={diff} />
  return (
    <section ref={section} tabIndex={-1}>
      {!batch && <h3 className="ks-proposals__subhead">What changes</h3>}
      {changed && <p className="ks-notice ks-filing-change" data-tone="warning"><strong>The document changed after filing</strong> <span className="ks-muted">Compare both versions.</span></p>}
      {rename && <p>{rename} This request comes from their note. Approval alone does not rename the file.</p>}
      {special && source ? <>
        {modes}
        <strong className="ks-comparison-title">{special}</strong>
        <section className="ks-comparison-card">
          <strong>{title}</strong>
          <small>Changes</small>
          <p>{special === 'Rebuilt text'
            ? 'Text rebuilt from sections. Formatting may differ and empty headings may be missing.'
            : special === 'Large change'
              ? `Approximate comparison · ${splitLines(source.markdown).length.toLocaleString()} current lines, ${splitLines(p.proposed_markdown).length.toLocaleString()} proposed. Review the full document before approval.`
              : 'There is no change to approve.'}</p>
          {row && <StudioLink href={'/doc/' + uriSegments(row.uri).join('/')}><ChevronRight size={14} aria-hidden /> Open document</StudioLink>}
        </section>
        {mode !== 'unified' && comparison}
      </> : source ? <>
        {(batch || changed || mode !== 'unified') && modes}
        {comparison}
      </> : <>
        {modes}
        {mode === 'rendered' ? preview : mode === 'split' ? (
          <div className="ks-new-comparison"><div>Current text<p>No current document.</p></div><div>Proposed text{preview}</div></div>
        ) : (
          <>
            <p>New document · {splitLines(p.proposed_markdown).length} lines</p>
            <pre className="ks-full-proposal">{p.proposed_markdown}</pre>
            <Disclosure summary="Document details"><NewDocumentView markdown={p.proposed_markdown} /></Disclosure>
          </>
        )}
      </>}
    </section>
  )
}

function TargetDiff({
  source,
  proposed,
  mode,
  preview,
  full,
  diff,
}: {
  diff: DiffResult
  source: EditorSource
  proposed: string
  mode: DiffMode
  full?: boolean
  preview: React.ReactNode
}) {
  const { added, removed } = diff.summary ? { added: diff.summary.newLines, removed: diff.summary.oldLines } : diffStats(diff.lines)
  const hunks = diff.summary
    ? [
        {
          oldStart: 1,
          oldLines: diff.lines.filter((l) => l.op === 'del').length,
          newStart: 1,
          newLines: diff.lines.filter((l) => l.op === 'add').length,
          lines: diff.lines,
        },
      ]
    : unifiedHunks(diff.lines)
  const props = { hunks, added, removed, simplified: diff.simplified }
  if (full) return <DiffView {...props} />
  return (
    <>
      {source.origin === 'composed' ? (
        <p className="ks-notice">This server has no raw-source route. Empty headings may be missing.</p>
      ) : null}
      {diff.simplified && !diff.summary && <p className="ks-notice">Large change. This comparison is approximate. Review the full document before approval.</p>}
      {diff.summary ? (
        <p className="ks-notice" role="status" data-testid="diff-summary">
          Too large to diff line by line: showing the first {diff.lines.filter((l) => l.op === 'del').length} lines of each side (
          {diff.summary.omittedOld.toLocaleString()} old and {diff.summary.omittedNew.toLocaleString()} new lines not shown).
        </p>
      ) : null}
      {removed > 0 && !diff.simplified && <p className="ks-muted">Removes {removed} {removed === 1 ? 'line' : 'lines'} from the current document.</p>}
      {mode === 'rendered' ? (
        preview
      ) : mode === 'split' ? (
        <SplitDiffView {...props} />
      ) : (
        <ChangedLines hunks={hunks} />
      )}
      {diff.summary && <pre className="ks-full-proposal">{proposed}</pre>}
    </>
  )
}
