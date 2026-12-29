import type { z } from 'zod'
import type { KbProposal, PodKinds } from '@archwayai/kb-contract'
import { lintMarkdown } from './lint.ts'

type Proposal = z.infer<typeof KbProposal>

export type InboxLane = 'requests' | 'suggestions'

/**
 * Requests change law-lane pages (rules people follow); suggestions add evidence or draft a new page.
 * A target the caller cannot see is treated as a request, the more careful of the two.
 */
export function inboxLane(p: Proposal, laneOf: (documentId: string) => 'law' | 'evidence' | undefined): InboxLane {
  if (!p.target_document_id) return 'suggestions'
  return laneOf(p.target_document_id) === 'evidence' ? 'suggestions' : 'requests'
}

export const BATCH_WINDOW_MS = 10 * 60_000

export type InboxItem = { kind: 'single'; proposal: Proposal } | { kind: 'batch'; key: string; proposedBy: string; proposals: Proposal[]; startedAt: string }

/**
 * Newest first, with runs of two or more proposals from the same proposer, each within ten minutes
 * of the previous one, folded into one batch.
 */
export function groupInbox(proposals: readonly Proposal[], windowMs = BATCH_WINDOW_MS): InboxItem[] {
  const sorted = [...proposals].sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
  const runs: Proposal[][] = []
  const open = new Map<string, Proposal[]>()
  for (const p of sorted) {
    const run = open.get(p.proposed_by)
    const last = run?.[run.length - 1]
    if (run && last && Date.parse(last.created_at) - Date.parse(p.created_at) <= windowMs) run.push(p)
    else {
      const fresh = [p]
      runs.push(fresh)
      open.set(p.proposed_by, fresh)
    }
  }
  return runs.map((run) => {
    const first = run[0] as Proposal
    if (run.length < 2) return { kind: 'single', proposal: first }
    const oldest = run[run.length - 1] as Proposal
    return { kind: 'batch', key: `${first.proposed_by}:${oldest.created_at}`, proposedBy: first.proposed_by, proposals: run, startedAt: oldest.created_at }
  })
}

/** Where a new-document proposal says it will live (NewDocument appends "Proposed location: <uri>"). */
export function proposedLocation(p: Proposal): string | null {
  return /Proposed location: (pod:\/\/\S+)/.exec(p.rationale)?.[1] ?? null
}

/** Lint errors in a proposal's Markdown as Studio would see them, or null when there is no URI to lint it at. */
export function proposalLintErrors(p: Proposal, ctx: { uriOf: (id: string) => string | undefined; knownUris: ReadonlySet<string>; podKinds?: PodKinds }): number | null {
  const selfUri = p.target_document_id ? ctx.uriOf(p.target_document_id) : proposedLocation(p)
  if (!selfUri) return null
  return lintMarkdown(p.proposed_markdown, { selfUri, knownUris: ctx.knownUris, podKinds: ctx.podKinds }).filter((d) => d.severity === 'error').length
}

/** "Accept all clean" applies only when every proposal in the batch is open and lints without errors. */
export function batchAcceptable(proposals: readonly Proposal[], errorsOf: (p: Proposal) => number | null): boolean {
  return proposals.length > 0 && proposals.every((p) => p.status === 'open' && errorsOf(p) === 0)
}

export interface TriageKeyActions {
  /** j / k: move the selection down (+1) or up (-1). */
  move: (step: 1 | -1) => boolean
  /** a: focus Accept (a second key decides; one key never accepts). */
  focusAccept: () => boolean
  /** d: focus the decline-code select. */
  focusDecline: () => boolean
  /** e / o: open the target in the editor or the reader. */
  open: (where: 'edit' | 'doc') => boolean
}

const isTyping = (t: EventTarget | null) =>
  typeof HTMLElement !== 'undefined' && t instanceof HTMLElement && !!t.closest('input, textarea, select, [contenteditable="true"], dialog[open], [role="dialog"]')

/**
 * Binds the Proposals triage keys (j k a d e o) on `target`. With `enabled` false (Studio embedded in a
 * host that owns its own keys) nothing is registered at all. Each action returns whether it handled the key.
 */
export function bindTriageKeys(target: EventTarget, enabled: boolean, actions: TriageKeyActions): () => void {
  if (!enabled) return () => {}
  const onKey = (event: Event) => {
    const e = event as KeyboardEvent
    if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return
    const handled =
      e.key === 'j' || e.key === 'k'
        ? actions.move(e.key === 'j' ? 1 : -1)
        : e.key === 'a'
          ? actions.focusAccept()
          : e.key === 'd'
            ? actions.focusDecline()
            : e.key === 'e' || e.key === 'o'
              ? actions.open(e.key === 'e' ? 'edit' : 'doc')
              : false
    if (handled) e.preventDefault()
  }
  target.addEventListener('keydown', onKey)
  return () => target.removeEventListener('keydown', onKey)
}
