'use client'

import { useMemo, useState } from 'react'
import type { z } from 'zod'
import { DECLINE_CODES, type DeclineCode, type KbProposal, type ProposalDecision } from '@archwayai/kb-contract'
import { Chip, type ChipTone } from '../components/Chips.tsx'
import { ErrorState, Loading } from '../components/States.tsx'
import { KbHttpError, type KbClient } from '../kb/client.ts'
import { StudioLink, useAsync, useDocIndex, useKb, useKbActions, useProposals } from '../kb/context.tsx'
import { UnderlineTabs } from '../components/UnderlineTabs.tsx'
import { diffLines, diffStats, hunkHeader, splitLines, unifiedHunks, type Hunk } from '../kb/diff.ts'
import { loadEditorSource } from '../kb/markdown.ts'
import { uriSegments } from '../kb/paths.ts'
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

export function ProposalList({
  proposals,
  selectedId,
  uriOf,
  onSelect,
}: {
  proposals: readonly Proposal[]
  selectedId: string | null
  uriOf: (id: string) => string | undefined
  onSelect: (id: string) => void
}) {
  if (proposals.length === 0) return <p className="ks-dim ks-proposals__empty">No proposals here.</p>
  return (
    <ul className="ks-proposals__list" aria-label="Proposals">
      {proposals.map((p) => (
        <li key={p.id}>
          <button type="button" className="ks-proposals__item" aria-current={p.id === selectedId ? 'true' : undefined} onClick={() => onSelect(p.id)} data-testid="proposal-item" data-status={p.status}>
            <span className={p.title ? 'ks-proposals__item-title' : 'ks-proposals__item-title ks-mono'}>{proposalHeading(p, uriOf)}</span>
            <span className="ks-proposals__item-meta">
              <span className="ks-dim">{p.proposed_by}</span>
              <span className="ks-dim">{formatWhen(p.created_at)}</span>
            </span>
            <span className="ks-chips">
              <StatusChip status={p.status} />
              {!p.target_document_id ? <Chip value="new document" /> : null}
              {p.decline_code ? <Chip label="declined" value={DECLINE_LABEL[p.decline_code]} tone="warning" /> : null}
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

export function DiffView({ hunks, added, removed }: { hunks: readonly Hunk[]; added: number; removed: number }) {
  return (
    <div className="ks-diff" data-testid="proposal-diff">
      <p className="ks-diff__stats">
        <span className="ks-diff__add-count">+{added}</span> <span className="ks-diff__del-count">−{removed}</span>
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
        <select id="ks-decline-code" className="ks-select" value={code} onChange={(e) => setCode(e.target.value as DeclineCode | '')} data-testid="decline-code">
          <option value="">Decline code…</option>
          {DECLINE_CODES.map((c) => (
            <option key={c} value={c}>
              {DECLINE_LABEL[c]}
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
  const res = useProposals()
  const actions = useKbActions()
  const [tab, setTab] = useState<ProposalTab>('open')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)

  const proposals = useMemo(() => (res.status === 'ready' ? res.data.proposals : []), [res])
  const counts = useMemo(() => countByStatus(proposals), [proposals])
  const shown = useMemo(() => filterByStatus(proposals, tab), [proposals, tab])
  const uriOf = (id: string) => (index.status === 'ready' ? index.data.byId.get(id)?.uri : undefined)

  if (res.status === 'loading') return <Loading label="Loading proposals…" />
  if (res.status === 'error') return <ErrorState error={res.error} onRetry={res.reload} />

  const selected = proposals.find((p) => p.id === selectedId) ?? shown[0]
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

      <div className="ks-proposals__layout">
        <div className="ks-proposals__col">
          <ProposalList proposals={shown} selectedId={selected?.id ?? null} uriOf={uriOf} onSelect={setSelectedId} />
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
            targetUri={selected.target_document_id ? uriOf(selected.target_document_id) : undefined}
            targetTitle={selected.target_document_id && index.status === 'ready' ? index.data.byId.get(selected.target_document_id)?.document.title : undefined}
            onDecided={(p) => setSelectedId(p.id)}
          />
        ) : (
          <div className="ks-card ks-dim">Select a proposal to review it.</div>
        )}
      </div>
    </div>
  )
}

function ProposalDetail({ proposal: p, targetUri, targetTitle, onDecided }: { proposal: Proposal; targetUri?: string; targetTitle?: string; onDecided: (p: Proposal) => void }) {
  const actions = useKbActions()
  const [busy, setBusy] = useState(false)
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
        <h3 className="ks-proposals__subhead">{p.target_document_id ? 'Changes' : 'Proposed document'}</h3>
        {p.target_document_id ? <TargetDiff id={p.target_document_id} proposed={p.proposed_markdown} /> : <NewDocumentView markdown={p.proposed_markdown} />}
      </section>
    </article>
  )
}

function TargetDiff({ id, proposed }: { id: string; proposed: string }) {
  const { client } = useKb()
  const source = useAsync(() => loadEditorSource(client, id), `source:${id}`)
  if (source.status === 'loading') return <Loading label="Loading the current document…" />
  if (source.status === 'error') return <ErrorState error={source.error} onRetry={source.reload} />
  const lines = diffLines(source.data.markdown, proposed)
  const { added, removed } = diffStats(lines)
  return (
    <>
      {source.data.origin === 'composed' ? <p className="ks-notice">This server has no raw-source route, so the current side is rebuilt from sections and may differ in formatting.</p> : null}
      <DiffView hunks={unifiedHunks(lines)} added={added} removed={removed} />
    </>
  )
}
